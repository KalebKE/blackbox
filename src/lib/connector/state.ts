import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { configPath } from "../config";
import { syncRecord, type SyncRecord } from "../team/sync";
import { hash } from "../deliveries/ledger";
export interface Connection {
  server: string;
  token: string;
  device_id: string;
  connected_at: string;
}
export function connectorDir() {
  return (
    process.env.BLACKBOX_CONNECTOR_DIR ??
    path.join(path.dirname(configPath()), "connector")
  );
}
export function readConnection(): Connection | null {
  if (process.env.BLACKBOX_TEAM_SERVER && process.env.BLACKBOX_TEAM_TOKEN)
    return {
      server: process.env.BLACKBOX_TEAM_SERVER.replace(/\/$/, ""),
      token: process.env.BLACKBOX_TEAM_TOKEN,
      device_id: process.env.BLACKBOX_DEVICE_ID ?? "ci",
      connected_at:
        process.env.BLACKBOX_CONNECTED_AT ?? new Date(0).toISOString(),
    };
  try {
    return JSON.parse(
      fs.readFileSync(path.join(connectorDir(), "connection.json"), "utf8"),
    );
  } catch {
    return null;
  }
}
export function writeConnection(value: Connection) {
  fs.mkdirSync(connectorDir(), { recursive: true, mode: 0o700 });
  const ownerFile = path.join(connectorDir(), "owner.json");
  const identity = hash([value.server, value.device_id]);
  if (
    fs.existsSync(ownerFile) &&
    fs.readFileSync(ownerFile, "utf8") !== identity
  ) {
    const dbFile = path.join(connectorDir(), "outbox.db");
    if (fs.existsSync(dbFile)) {
      const db = new Database(dbFile);
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.close();
      fs.renameSync(
        dbFile,
        path.join(connectorDir(), "outbox-retired-" + Date.now() + ".db"),
      );
    }
  }
  fs.writeFileSync(ownerFile, identity, { mode: 0o600 });
  const file = path.join(connectorDir(), "connection.json"),
    tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export function clearConnection() {
  fs.rmSync(path.join(connectorDir(), "connection.json"), { force: true });
}
export function withConnector<T>(fn: (db: Database.Database) => T): T {
  fs.mkdirSync(connectorDir(), { recursive: true, mode: 0o700 });
  const file = path.join(connectorDir(), "outbox.db"),
    db = new Database(file);
  fs.chmodSync(file, 0o600);
  db.pragma("journal_mode=WAL");
  db.pragma("busy_timeout=5000");
  db.exec(
    `CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',error TEXT,created_at TEXT NOT NULL);CREATE INDEX IF NOT EXISTS outbox_state ON outbox(state);CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE IF NOT EXISTS unresolved(kind TEXT NOT NULL,source_id TEXT NOT NULL,PRIMARY KEY(kind,source_id));CREATE TABLE IF NOT EXISTS bindings(source TEXT NOT NULL,session TEXT NOT NULL,repo TEXT NOT NULL,task TEXT,workflow TEXT,pr INTEGER,revision INTEGER NOT NULL,PRIMARY KEY(source,session));`,
  );
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
export function state(key: string): string | null {
  return withConnector(
    (db) =>
      (
        db.prepare("SELECT value FROM state WHERE key=?").get(key) as
          { value: string } | undefined
      )?.value ?? null,
  );
}
export function setState(key: string, value: string) {
  withConnector((db) =>
    db
      .prepare(
        "INSERT INTO state VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, value),
  );
}
export function queueRecord(input: Omit<SyncRecord, "id"> | unknown) {
  const obj = input as Record<string, unknown>;
  const record = syncRecord.parse({ ...obj, id: obj.id ?? hash(obj) });
  const payload = JSON.stringify(record);
  withConnector((db) => {
    const prior = db
      .prepare("SELECT payload FROM outbox WHERE id=?")
      .get(record.id) as { payload: string } | undefined;
    if (prior && prior.payload !== payload)
      throw new Error("Outbox record ID collision");
    if (
      !prior &&
      (
        db
          .prepare(
            "SELECT sum(length(payload)) AS n FROM outbox WHERE state!='sent'",
          )
          .get() as { n: number | null }
      ).n! >
        512 * 1024 * 1024
    )
      throw new Error(
        "Upload queue reached 512 MiB; collection remains local until space is available",
      );
    db.prepare(
      "INSERT OR IGNORE INTO outbox(id,payload,created_at) VALUES(?,?,?)",
    ).run(record.id, payload, new Date().toISOString());
  });
  return record.id;
}
export function collectorStatus() {
  return withConnector((db) => ({
    connected: !!readConnection(),
    pending: (
      db
        .prepare("SELECT count(*) AS n FROM outbox WHERE state='pending'")
        .get() as { n: number }
    ).n,
    rejected: (
      db
        .prepare("SELECT count(*) AS n FROM outbox WHERE state='rejected'")
        .get() as { n: number }
    ).n,
    unresolved: (
      db.prepare("SELECT count(*) AS n FROM unresolved").get() as { n: number }
    ).n,
    last_scan:
      (
        db.prepare("SELECT value FROM state WHERE key='last_scan'").get() as
          { value: string } | undefined
      )?.value ?? null,
    error:
      (
        db.prepare("SELECT value FROM state WHERE key='error'").get() as
          { value: string } | undefined
      )?.value ?? null,
  }));
}
export async function teamFetch(
  endpoint: string,
  init: RequestInit = {},
  connection = readConnection(),
): Promise<unknown> {
  if (!connection) throw new Error("Run blackbox connect first");
  const server = new URL(connection.server);
  if (
    server.protocol !== "https:" &&
    !(
      server.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname)
    )
  )
    throw new Error("Team connections require HTTPS");
  const r = await fetch(connection.server + "/api/v1/team/" + endpoint, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${connection.token}`,
      ...init.headers,
    },
  });
  if (!r.ok)
    throw new Error(`Blackbox ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
export async function flushOutbox(
  send: (v: unknown) => Promise<unknown> = (v) =>
    teamFetch("sync", { method: "POST", body: JSON.stringify(v) }),
) {
  const candidates = withConnector(
    (db) =>
      db
        .prepare(
          "SELECT id,payload FROM outbox WHERE state='pending' ORDER BY rowid LIMIT 100",
        )
        .all() as { id: string; payload: string }[],
  );
  const records: typeof candidates = [];
  let bytes = 128;
  for (const r of candidates) {
    const size = Buffer.byteLength(r.payload);
    if (size > 7 * 1024 * 1024) {
      withConnector((db) =>
        db
          .prepare(
            "UPDATE outbox SET state='rejected',error='Record exceeds the 7 MiB upload limit' WHERE id=?",
          )
          .run(r.id),
      );
      continue;
    }
    if (bytes + size > 7 * 1024 * 1024) break;
    records.push(r);
    bytes += size;
  }
  if (!records.length) return 0;
  const result = (await send({
    schema_version: "1.0",
    records: records.map((r) => JSON.parse(r.payload)),
  })) as { results: { id: string; status: string; error?: string }[] };
  if (!Array.isArray(result.results))
    throw new Error("Invalid sync acknowledgment");
  withConnector((db) =>
    db.transaction(() => {
      for (const r of result.results) {
        if (!records.some((x) => x.id === r.id)) continue;
        if (["accepted", "duplicate"].includes(r.status))
          db.prepare(
            "UPDATE outbox SET state='sent',error=NULL WHERE id=?",
          ).run(r.id);
        else if (r.status === "rejected")
          db.prepare(
            "UPDATE outbox SET state='rejected',error=? WHERE id=?",
          ).run(r.error ?? "Rejected", r.id);
      }
    })(),
  );
  return records.length;
}
