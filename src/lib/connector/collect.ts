import { execFileSync } from "node:child_process";
import { openStore, type UsageEventRow } from "../store";
import { runAll } from "../ingest";
import { hash } from "../deliveries/ledger";
import { cleanObservation } from "../team/observations";
import {
  collectorStatus,
  flushOutbox,
  queueRecord,
  readConnection,
  setState,
  state,
  teamFetch,
  withConnector,
} from "./state";
import { usageSchema } from "../team/sync";
export interface Repo {
  id: string;
  name: string;
}
export interface Manifest {
  repos: Repo[];
  role: string;
  device_id?: string;
}
export function parseRemote(remote: string): string | null {
  const m = remote
    .trim()
    .match(
      /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/,
    );
  return m?.[1] ?? null;
}
const gitCache = new Map<
  string,
  { expires: number; repo: string | null; branch: string | null }
>();
export function gitContext(cwd: string | null) {
  if (!cwd) return { repo: null, branch: null };
  const old = gitCache.get(cwd);
  if (old && old.expires > Date.now()) return old;
  let repo = null,
    branch = null;
  try {
    repo = parseRemote(
      execFileSync("git", ["-C", cwd, "config", "--get", "remote.origin.url"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    branch = execFileSync(
      "git",
      ["-C", cwd, "symbolic-ref", "--short", "HEAD"],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {}
  const result = { repo, branch, expires: Date.now() + 30000 };
  gitCache.set(cwd, result);
  return result;
}
export function installJournal(file?: string) {
  const db = openStore(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS connector_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,source_id TEXT NOT NULL,UNIQUE(kind,source_id));
CREATE TRIGGER IF NOT EXISTS connector_usage_insert AFTER INSERT ON usage_events BEGIN DELETE FROM connector_changes WHERE kind='usage' AND source_id=NEW.id; INSERT INTO connector_changes(kind,source_id) VALUES('usage',NEW.id); END;
CREATE TRIGGER IF NOT EXISTS connector_usage_update AFTER UPDATE ON usage_events WHEN NEW.model IS NOT OLD.model OR NEW.input_tokens IS NOT OLD.input_tokens OR NEW.output_tokens IS NOT OLD.output_tokens OR NEW.cache_read_tokens IS NOT OLD.cache_read_tokens OR NEW.cache_write_tokens IS NOT OLD.cache_write_tokens OR NEW.cache_write_1h_tokens IS NOT OLD.cache_write_1h_tokens OR NEW.reasoning_tokens IS NOT OLD.reasoning_tokens OR NEW.requested_effort IS NOT OLD.requested_effort OR NEW.cwd IS NOT OLD.cwd BEGIN DELETE FROM connector_changes WHERE kind='usage' AND source_id=NEW.id; INSERT INTO connector_changes(kind,source_id) VALUES('usage',NEW.id); END;
CREATE TRIGGER IF NOT EXISTS connector_lifecycle_insert AFTER INSERT ON agent_events BEGIN DELETE FROM connector_changes WHERE kind='lifecycle' AND source_id=NEW.id; INSERT INTO connector_changes(kind,source_id) VALUES('lifecycle',NEW.id); END;
CREATE TRIGGER IF NOT EXISTS connector_observation_insert AFTER INSERT ON agent_loop_observations BEGIN DELETE FROM connector_changes WHERE kind='observation' AND source_id=NEW.event_id; INSERT INTO connector_changes(kind,source_id) VALUES('observation',NEW.event_id); END;`);
  } finally {
    db.close();
  }
}
export function exportUsage(
  row: UsageEventRow,
  repo: Repo,
  prs: number[] = [],
  historical = false,
  branch?: string | null,
) {
  const allowed = Object.fromEntries(
    Object.keys(usageSchema.shape)
      .filter((k) => k in row)
      .map((k) => [k, (row as unknown as Record<string, unknown>)[k]]),
  );
  const payload = usageSchema.parse({
    ...allowed,
    dedup_key: hash(row.dedup_key),
    session_id: row.session_id ? hash(row.session_id) : null,
    native_id: hash([row.source, row.dedup_key]),
  });
  return {
    kind: "usage" as const,
    repo: repo.name,
    payload,
    prs,
    historical,
    ...(branch ? { branch } : {}),
  };
}
export async function collectChanges(manifest: Manifest, file?: string) {
  const db = openStore(file);
  let count = 0;
  try {
    const connectedAt = readConnection()?.connected_at;
    if (connectedAt)
      db.transaction(() => {
        for (const [kind, table, key, column] of [
          ["usage", "usage_events", "id", "ts"],
          ["lifecycle", "agent_events", "id", "ts"],
          ["observation", "agent_loop_observations", "event_id", "occurred_at"],
        ]) {
          db.prepare(
            `DELETE FROM connector_changes WHERE kind=? AND EXISTS (SELECT 1 FROM ${table} WHERE ${table}.${key}=connector_changes.source_id AND ${column}<?)`,
          ).run(kind, connectedAt);
        }
      })();
    const cursor = Number(state("cursor") ?? 0);
    const changes = db
      .prepare(
        "SELECT seq,kind,source_id FROM connector_changes WHERE seq>? ORDER BY seq LIMIT 1000",
      )
      .all(cursor) as { seq: number; kind: string; source_id: string }[];
    const unresolved = withConnector(
      (q) =>
        q.prepare("SELECT kind,source_id FROM unresolved LIMIT 1000").all() as {
          kind: string;
          source_id: string;
        }[],
    );
    for (const c of [...changes, ...unresolved]) {
      let record: unknown = null;
      try {
        if (c.kind === "usage") {
          const row = db
            .prepare("SELECT * FROM usage_events WHERE id=?")
            .get(c.source_id) as UsageEventRow | undefined;
          if (row) {
            const binding = withConnector(
                (q) =>
                  q
                    .prepare(
                      "SELECT repo,pr FROM bindings WHERE source=? AND session=?",
                    )
                    .get(row.source, row.session_id) as
                    { repo: string; pr: number | null } | undefined,
              ),
              git = gitContext(row.cwd ?? null);
            const repo = manifest.repos.find(
              (r) =>
                r.name.toLowerCase() ===
                (binding?.repo ?? git.repo ?? row.project)?.toLowerCase(),
            );
            if (repo)
              record = exportUsage(
                row,
                repo,
                binding?.pr ? [binding.pr] : [],
                false,
                git.branch,
              );
          }
        } else if (c.kind === "lifecycle") {
          const row = db
            .prepare("SELECT * FROM agent_events WHERE id=?")
            .get(c.source_id) as
            | {
                provider: string;
                session_id: string;
                cwd: string;
                event: string;
                ts: string;
                tool: string | null;
                state: string | null;
                activity: string | null;
                success: number | null;
              }
            | undefined;
          if (row) {
            const git = gitContext(row.cwd),
              repo = manifest.repos.find(
                (r) => r.name.toLowerCase() === git.repo?.toLowerCase(),
              );
            if (repo)
              record = {
                kind: "lifecycle",
                repo: repo.name,
                payload: {
                  source: row.provider,
                  session: hash(row.session_id),
                  event: row.event,
                  ts: row.ts,
                  tool: row.tool,
                  state: row.state,
                  activity: row.activity,
                  success: row.success === null ? null : !!row.success,
                },
              };
          }
        } else {
          const row = db
            .prepare(
              "SELECT envelope_json FROM agent_loop_observations WHERE event_id=?",
            )
            .get(c.source_id) as { envelope_json: string } | undefined;
          if (row) {
            const raw = JSON.parse(row.envelope_json);
            const task = db
              .prepare(
                "SELECT payload_json,attributes_json FROM agent_loop_tasks WHERE task_id=? AND episode_id=?",
              )
              .get(raw.task_id, raw.episode_id) as
              { payload_json: string; attributes_json: string } | undefined;
            const gh =
              raw.payload?.github ??
              raw.attributes?.github ??
              (task
                ? (JSON.parse(task.payload_json).github ??
                  JSON.parse(task.attributes_json).github)
                : null);
            const obs = cleanObservation({
                ...raw,
                payload: { ...raw.payload, github: gh },
              }),
              repo = manifest.repos.find(
                (r) => r.id === String(obs.payload.github?.repository_id),
              );
            if (repo)
              record = { kind: "observation", repo: repo.name, payload: obs };
          }
        }
      } catch {
        record = null;
      }
      if (record && readConnection()?.connected_at) {
        const r = record as {
          kind: string;
          payload: { ts?: string; occurred_at?: string };
        };
        const at = r.payload.ts ?? r.payload.occurred_at;
        if (at && at < readConnection()!.connected_at) {
          if ("seq" in c) setState("cursor", String(c.seq));
          withConnector((q) =>
            q
              .prepare("DELETE FROM unresolved WHERE kind=? AND source_id=?")
              .run(c.kind, c.source_id),
          );
          continue;
        }
      }
      if (record) {
        queueRecord(record);
        count++;
        withConnector((q) =>
          q
            .prepare("DELETE FROM unresolved WHERE kind=? AND source_id=?")
            .run(c.kind, c.source_id),
        );
      } else
        withConnector((q) =>
          q
            .prepare("INSERT OR IGNORE INTO unresolved VALUES(?,?)")
            .run(c.kind, c.source_id),
        );
      if ("seq" in c) setState("cursor", String(c.seq));
    }
  } finally {
    db.close();
  }
  return count;
}
export async function collectorTick(
  options: { scan?: boolean; file?: string } = {},
) {
  if (!readConnection()) throw new Error("Run blackbox connect first");
  installJournal(options.file);
  if (options.scan !== false) runAll({ storePath: options.file });
  const manifest = (await teamFetch("manifest")) as Manifest;
  setState("manifest", JSON.stringify(manifest));
  await collectChanges(manifest, options.file);
  setState("last_scan", new Date().toISOString());
  for (let i = 0; i < 20; i++) if (!(await flushOutbox())) break;
  setState("error", "");
  const { pending, rejected, last_scan, error } = collectorStatus();
  await teamFetch("heartbeat", {
    method: "POST",
    body: JSON.stringify({
      pending,
      rejected,
      last_scan,
      error: error || null,
    }),
  });
  return collectorStatus();
}
export function linkContext(input: {
  source: string;
  session: string;
  repo: string;
  task?: string;
  workflow?: string;
  pr?: number;
}) {
  const manifest = JSON.parse(state("manifest") ?? '{"repos":[]}') as Manifest;
  if (
    !manifest.repos.some(
      (r) => r.name.toLowerCase() === input.repo.toLowerCase(),
    )
  )
    throw new Error("Repository is not registered with the team");
  return withConnector((db) =>
    db.transaction(() => {
      const previous = db
        .prepare(
          "SELECT pr,revision FROM bindings WHERE source=? AND session=?",
        )
        .get(input.source, input.session) as
        { pr: number | null; revision: number } | undefined;
      if (previous?.pr && input.pr && previous.pr !== input.pr)
        throw new Error("Session already linked to a different PR");
      const revision = (previous?.revision ?? 0) + 1;
      db.prepare(
        "INSERT INTO bindings VALUES(?,?,?,?,?,?,?) ON CONFLICT(source,session) DO UPDATE SET repo=excluded.repo,task=COALESCE(excluded.task,task),workflow=COALESCE(excluded.workflow,workflow),pr=COALESCE(excluded.pr,pr),revision=excluded.revision",
      ).run(
        input.source,
        input.session,
        input.repo,
        input.task ?? null,
        input.workflow ?? null,
        input.pr ?? null,
        revision,
      );
      const record = {
        kind: "context",
        repo: input.repo,
        payload: {
          source: input.source,
          session: hash(input.session),
          task: input.task,
          workflow: input.workflow,
          pr: input.pr,
          revision,
        },
      };
      // Same transaction as the binding; never acknowledge a link without its outbox record.
      const id = hash(record);
      db.prepare("INSERT INTO outbox(id,payload,created_at) VALUES(?,?,?)").run(
        id,
        JSON.stringify({ ...record, id, historical: false }),
        new Date().toISOString(),
      );
      return { queued: true, revision };
    })(),
  );
}
