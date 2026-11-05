/** Bind native billing snapshots to explicit Codex turns with commit/PR-creation evidence. */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import crypto from "node:crypto";
import { withStore } from "../src/lib/store";
import { addLinks, recordSessionContexts } from "../src/lib/deliveries/ledger";
import { evidenceTargets } from "./link-pr-session-history";
import type {
  DeliveryLink,
  PullRequestSnapshot,
} from "../src/lib/deliveries/types";
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export interface Turn {
  id: string;
  closed: boolean;
  targets: Set<string>;
  snapshots: { key: string; at: string }[];
}
export class TurnEvidence {
  session: string | null = null;
  active: string | null = null;
  lastTotal = 0;
  turns = new Map<string, Turn>();
  calls = new Map<
    string,
    { command: string; name: string; at: string; turn: string }
  >();
  constructor(
    readonly urls: Map<string, string>,
    readonly shas: Map<string, Set<string>>,
    readonly created: Map<string, number>,
  ) {}
  consume(value: unknown) {
    const r = object(value),
      p = object(r.payload),
      at = typeof r.timestamp === "string" ? r.timestamp : null;
    if (r.type === "session_meta" && typeof p.id === "string")
      this.session = p.id;
    if (
      (r.type === "turn_context" ||
        (r.type === "event_msg" && p.type === "task_started")) &&
      typeof p.turn_id === "string"
    ) {
      this.active = p.turn_id;
      if (!this.turns.has(p.turn_id))
        this.turns.set(p.turn_id, {
          id: p.turn_id,
          closed: false,
          targets: new Set(),
          snapshots: [],
        });
    }
    if (
      r.type === "event_msg" &&
      ["task_complete", "turn_aborted"].includes(String(p.type))
    ) {
      if (!p.turn_id || p.turn_id === this.active) {
        if (this.active) this.turns.get(this.active)!.closed = true;
        this.active = null;
      }
      return;
    }
    if (r.type === "event_msg" && p.type === "token_count") {
      const u = object(object(p.info).total_token_usage),
        n = (v: unknown) =>
          typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0,
        cached = n(u.cached_input_tokens),
        total =
          Math.max(n(u.input_tokens) - cached, 0) +
          cached +
          n(u.output_tokens) +
          n(u.reasoning_output_tokens);
      // A repeated cumulative snapshot belongs to its first occurrence, never a later turn.
      if (total > this.lastTotal) {
        this.lastTotal = total;
        if (this.active && this.session && at)
          this.turns
            .get(this.active)!
            .snapshots.push({ key: `codex:${this.session}:${total}`, at });
      }
    }
    if (r.type !== "response_item") return;
    if (
      ["function_call", "custom_tool_call"].includes(String(p.type)) &&
      this.active &&
      at &&
      typeof p.call_id === "string"
    ) {
      const command = p.arguments ?? p.input;
      if (typeof command === "string")
        this.calls.set(p.call_id, {
          command,
          name: typeof p.name === "string" ? p.name : "",
          at,
          turn: this.active,
        });
    }
    if (
      ["function_call_output", "custom_tool_call_output"].includes(
        String(p.type),
      ) &&
      at &&
      typeof p.call_id === "string"
    ) {
      const call = this.calls.get(p.call_id);
      if (call && this.active === call.turn)
        for (const id of evidenceTargets(
          typeof p.output === "string"
            ? p.output
            : (JSON.stringify(p.output) ?? ""),
          call.command,
          this.urls,
          this.shas,
          call.name,
          { start: call.at, end: at, created: this.created },
        ))
          this.turns.get(call.turn)!.targets.add(id);
    }
  }
}
async function main() {
  const dir = path.join(os.homedir(), ".blackbox/backfills"),
    arg = (k: string) => process.argv[process.argv.indexOf(k) + 1],
    from = process.argv.includes("--from") ? arg("--from") : null,
    through = process.argv.includes("--through") ? arg("--through") : null,
    apply = process.argv.includes("--apply");
  if (
    (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) ||
    (through && !/^\d{4}-\d{2}-\d{2}$/.test(through))
  )
    throw Error("Use ISO dates");
  const prs = withStore(
      (db) =>
        new Map(
          (
            db.prepare("SELECT id,snapshot_json FROM deliveries").all() as {
              id: string;
              snapshot_json: string;
            }[]
          ).map((r) => [
            r.id,
            JSON.parse(r.snapshot_json) as PullRequestSnapshot,
          ]),
        ),
    ),
    urls = new Map<string, string>(),
    shas = new Map<string, Set<string>>(),
    created = new Map<string, number>();
  const add = (sha: string, id: string) => {
    if (!/^[a-f0-9]{7,40}$/.test(sha)) return;
    for (let n = 7; n <= sha.length; n++) {
      const k = sha.slice(0, n),
        set = shas.get(k) ?? new Set();
      set.add(id);
      shas.set(k, set);
    }
  };
  for (const p of prs.values()) {
    urls.set(p.url.toLowerCase(), p.id);
    created.set(p.id, Date.parse(p.created_at));
    for (const s of [p.head_sha, p.merge_sha, ...p.commits])
      if (s) add(s, p.id);
  }
  for (const r of JSON.parse(
    fs.readFileSync(path.join(dir, "pr-commit-history/index.json"), "utf8"),
  ).entries as { sha: string; delivery_ids: string[] }[])
    for (const id of r.delivery_ids) add(r.sha, id);
  const selected = withStore(
    (db) =>
      new Set(
        (
          db
            .prepare(
              "SELECT DISTINCT session_id FROM usage_events WHERE agent='codex' AND session_id IS NOT NULL AND (? IS NULL OR ts>=?) AND (? IS NULL OR ts<?)",
            )
            .all(from, from, through, through) as { session_id: string }[]
        ).map((r) => r.session_id),
      ),
  );
  const usage = withStore(
    (db) =>
      new Map(
        (
          db
            .prepare(
              "SELECT dedup_key,session_id,source,ts FROM usage_events WHERE agent='codex' AND session_id IN (SELECT value FROM json_each(?))",
            )
            .all(JSON.stringify([...selected])) as {
            dedup_key: string;
            session_id: string;
            source: string;
            ts: string;
          }[]
        ).map((r) => [r.dedup_key, r]),
      ),
  );
  const existing = withStore((db) => {
    const m = new Map<string, Set<string>>();
    for (const r of db
      .prepare(
        "SELECT source_key,delivery_id FROM delivery_links WHERE kind='usage-event'",
      )
      .all() as { source_key: string; delivery_id: string }[]) {
      const s = m.get(r.source_key) ?? new Set();
      s.add(r.delivery_id);
      m.set(r.source_key, s);
    }
    return m;
  });
  const priorSessions = withStore(
    (db) =>
      db
        .prepare(
          "SELECT source_key,delivery_id FROM delivery_links WHERE kind='session'",
        )
        .all() as { source_key: string; delivery_id: string }[],
  );
  async function* walk(d: string): AsyncGenerator<string> {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) yield* walk(f);
      else if (
        e.isFile() &&
        selected.has(e.name.slice(-42, -6)) &&
        e.name.endsWith(".jsonl")
      )
        yield f;
    }
  }
  const links: DeliveryLink[] = [],
    evidence: unknown[] = [],
    fileHashes: { file: string; sha256: string }[] = [],
    sessionTargets = new Map<string, Set<string>>();
  let files = 0,
    ambiguous = 0,
    conflicts = 0;
  for await (const file of walk(path.join(os.homedir(), ".codex/sessions"))) {
    const parser = new TurnEvidence(urls, shas, created),
      hash = crypto.createHash("sha256");
    for await (const line of readline.createInterface({
      input: fs.createReadStream(file),
      crlfDelay: Infinity,
    })) {
      hash.update(line + "\n");
      try {
        parser.consume(JSON.parse(line));
      } catch (e) {
        if (e instanceof SyntaxError) continue;
        throw e;
      }
    }
    for (const turn of parser.turns.values()) {
      if (!turn.closed) continue;
      for (const snap of turn.snapshots) {
        const u = usage.get(snap.key);
        if (!u) continue;
        const session = JSON.stringify([u.source, u.session_id]),
          ids = sessionTargets.get(session) ?? new Set();
        for (const id of turn.targets) ids.add(id);
        sessionTargets.set(session, ids);
      }
      if (turn.targets.size !== 1) {
        if (turn.targets.size > 1) ambiguous++;
        continue;
      }
      const id = [...turn.targets][0],
        pr = prs.get(id);
      if (!pr?.closed_at) continue;
      const keys = [];
      for (const snap of turn.snapshots) {
        const u = usage.get(snap.key);
        if (
          !u ||
          u.ts !== snap.at ||
          Date.parse(snap.at) > Date.parse(pr.closed_at)
        )
          continue;
        const prior = existing.get(snap.key);
        if (prior && [...prior].some((other) => other !== id)) {
          conflicts++;
          continue;
        }
        links.push({
          kind: "usage-event",
          source_key: snap.key,
          delivery_id: id,
        });
        keys.push(snap.key);
      }
      if (keys.length)
        evidence.push({
          file,
          session_id: parser.session,
          turn_id: turn.id,
          delivery_id: id,
          request_keys: keys,
        });
    }
    fileHashes.push({ file, sha256: hash.digest("hex") });
    files++;
    if (files % 20 === 0)
      console.log(JSON.stringify({ files, links: links.length }));
  }
  if (apply) {
    for (let n = 0; n < links.length; n += 1000)
      addLinks(links.slice(n, n + 1000));
    for (const p of priorSessions)
      if (sessionTargets.has(p.source_key))
        sessionTargets.get(p.source_key)!.add(p.delivery_id);
    recordSessionContexts(
      [...sessionTargets]
        .filter(([, ids]) => ids.size > 1)
        .map(([source_key, ids]) => ({
          source_key,
          urls: [...ids].flatMap((id) =>
            prs.get(id) ? [prs.get(id)!.url] : [],
          ),
        })),
    );
  }
  const report = {
    created_at: new Date().toISOString(),
    method:
      "Closed explicit turn ID, matched tool-call commit/PR creation result, and exact native cumulative billing snapshot key/timestamp; ambiguous turns and conflicting request contexts excluded",
    applied: apply,
    files,
    links: links.length,
    new_links: links.filter(
      (l) => !existing.get(l.source_key)?.has(l.delivery_id),
    ).length,
    PRs: new Set(links.map((l) => l.delivery_id)).size,
    ambiguous_turns: ambiguous,
    conflicts,
    file_hashes: fileHashes,
    evidence,
  };
  fs.writeFileSync(
    path.join(dir, `codex-turn-history${apply ? "" : "-preview"}.json`),
    JSON.stringify(report),
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify({ ...report, evidence: undefined, file_hashes: undefined }),
  );
}
if (process.argv[1]?.endsWith("link-codex-turn-history.ts"))
  main().catch((e) => {
    console.error(
      e instanceof Error ? e.message : "Turn reconciliation failed",
    );
    process.exitCode = 1;
  });
