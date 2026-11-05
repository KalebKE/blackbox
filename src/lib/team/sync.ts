import { rebuildAgentLoopProjections } from "../agent-loop/projections";
import { z } from "zod";
import type Database from "better-sqlite3";
import { insertUsageEvents, insertAgentEvents } from "../store";
import { saveSnapshot, hash, enqueue } from "../deliveries/ledger";
import {
  assessmentSchema,
  type PullRequestSnapshot,
} from "../deliveries/types";
import { ingestAgentLoopObservations } from "../agent-loop/ingest";
import { cleanObservation } from "./observation-contract";
import { withTeam } from "./db";
import { authorizedRepo, type Principal } from "./auth";

const text = z.string().max(500),
  count = z.number().int().nonnegative();
export const usageSchema = z
  .object({
    ts: z.string().datetime({ offset: true }),
    source: text,
    agent: text.nullable().optional(),
    model: text.nullable(),
    session_id: text.nullable(),
    dedup_key: text,
    native_id: text.optional(),
    requested_effort: text.nullable().optional(),
    input_tokens: count.default(0),
    output_tokens: count.default(0),
    cache_read_tokens: count.default(0),
    cache_write_tokens: count.default(0),
    cache_write_1h_tokens: count.default(0),
    reasoning_tokens: count.default(0),
    cost_usd_reported: z.number().nonnegative().nullable().optional(),
  })
  .strict();
const base = {
  id: z.string().min(1).max(200),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  historical: z.boolean().default(false),
};
export const syncRecord = z.discriminatedUnion("kind", [
  z
    .object({
      ...base,
      kind: z.literal("usage"),
      payload: usageSchema,
      branch: z.string().max(250).optional(),
      prs: z.array(z.number().int().positive()).max(30).default([]),
    })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal("lifecycle"),
      payload: z
        .object({
          source: text,
          session: text,
          event: text,
          ts: z.string().datetime({ offset: true }),
          tool: text.nullable().optional(),
          state: text.nullable().optional(),
          activity: text.nullable().optional(),
          success: z.boolean().nullable().optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal("context"),
      payload: z
        .object({
          source: text,
          session: text,
          task: text.optional(),
          workflow: text.optional(),
          pr: z.number().int().positive().optional(),
          revision: count,
        })
        .strict(),
    })
    .strict(),
  z
    .object({ ...base, kind: z.literal("observation"), payload: z.unknown() })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal("history"),
      payload: z
        .object({
          table: z.enum([
            "deliveries",
            "delivery_assessments",
            "delivery_evidence",
            "delivery_memberships",
            "model_rates",
            "native_preference",
            "workflow",
          ]),
          row: z.record(z.string(), z.unknown()),
        })
        .strict(),
    })
    .strict(),
]);
export type SyncRecord = z.infer<typeof syncRecord>;
export const syncBatch = z
  .object({
    schema_version: z.literal("1.0"),
    records: z.array(z.unknown()).max(500),
  })
  .strict();
export const scoped = (device: string, value: string) =>
  `team:${device}:${hash(value)}`;
function link(db: Database.Database, key: string, repoId: string, pr: number) {
  db.prepare(
    "INSERT OR IGNORE INTO delivery_links(kind,source_key,delivery_id) VALUES('usage-event',?,?)",
  ).run(key, `github:${repoId}:${pr}`);
}
export function applyContext(
  db: Database.Database,
  device: string,
  repo: string,
  repoId: string,
  source: string,
  session: string,
  pr: number,
) {
  const rows = db
    .prepare(
      "SELECT dedup_key FROM usage_events WHERE source=? AND session_id=? AND project=?",
    )
    .all(source, scoped(device, session), repo) as { dedup_key: string }[];
  for (const row of rows) link(db, row.dedup_key, repoId, pr);
}
function projectHistory(
  db: Database.Database,
  record: Extract<SyncRecord, { kind: "history" }>,
  repoId: string,
) {
  const { table, row } = record.payload;
  if (table === "workflow") {
    const r = z
      .object({
        id: text,
        name: text,
        version: text,
        configuration_hash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .parse(row);
    const id = `workflow-definition:${r.id}:${r.version}`;
    const prior = db
      .prepare("SELECT payload_json FROM delivery_events WHERE id=?")
      .get(id) as { payload_json: string } | undefined;
    if (
      prior &&
      JSON.parse(prior.payload_json).configuration_hash !== r.configuration_hash
    )
      throw new Error("Workflow version has conflicting configuration");
    db.prepare("INSERT OR IGNORE INTO delivery_events VALUES(?,?,?,?)").run(
      id,
      "workflow-definition",
      new Date().toISOString(),
      JSON.stringify(r),
    );
    return;
  }
  if (table === "native_preference") {
    const r = z
      .object({
        task_id: text,
        episode_id: text,
        run_count: count,
        native_input_tokens: count,
        native_output_tokens: count,
        covered_export_output_tokens: count.optional(),
        proof_hash: text,
      })
      .parse(row);
    db.prepare("INSERT OR IGNORE INTO delivery_events VALUES(?,?,?,?)").run(
      "native-cost-preference:" + hash(r),
      "native-cost-preference",
      new Date().toISOString(),
      JSON.stringify(r),
    );
    return;
  }
  if (table === "deliveries") {
    const s = row as unknown as PullRequestSnapshot;
    if (
      s.repo !== record.repo ||
      String(s.repo_id) !== repoId ||
      s.id !== `github:${repoId}:${s.number}` ||
      !Number.isSafeInteger(s.number) ||
      !Array.isArray(s.files) ||
      !s.updated_at ||
      !s.synced_at
    )
      throw new Error("Invalid historical PR");
    saveSnapshot(s);
    return;
  }
  if (table === "model_rates") {
    const rate = z
      .object({
        model: text,
        input_per_m: z.number().nonnegative(),
        output_per_m: z.number().nonnegative(),
        cache_read_per_m: z.number().nonnegative(),
        cache_write_per_m: z.number().nonnegative(),
        cache_write_1h_per_m: z.number().nonnegative().nullable(),
        effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        source: text.nullable(),
      })
      .parse(row);
    const old = db
      .prepare("SELECT * FROM model_rates WHERE model=? AND effective_date=?")
      .get(rate.model, rate.effective_date);
    if (old && hash(old) !== hash(rate))
      throw new Error("Dated rate conflict; reconcile prices before import");
    db.prepare(
      "INSERT OR IGNORE INTO model_rates(model,input_per_m,output_per_m,cache_read_per_m,cache_write_per_m,cache_write_1h_per_m,effective_date,source) VALUES(@model,@input_per_m,@output_per_m,@cache_read_per_m,@cache_write_per_m,@cache_write_1h_per_m,@effective_date,@source)",
    ).run(rate);
    return;
  }
  if (table === "delivery_memberships") {
    const r = z.object({ delivery_id: text, group_id: text }).parse(row);
    if (
      !r.delivery_id.startsWith(`github:${repoId}:`) ||
      !r.group_id.startsWith("group:")
    )
      throw new Error("Invalid membership");
    const prior = db
      .prepare("SELECT group_id FROM delivery_memberships WHERE delivery_id=?")
      .get(r.delivery_id) as { group_id: string } | undefined;
    if (prior && prior.group_id !== r.group_id)
      throw new Error("Historical group conflict");
    db.prepare("INSERT OR IGNORE INTO delivery_memberships VALUES(?,?)").run(
      r.delivery_id,
      r.group_id,
    );
    return;
  }
  if (table === "delivery_assessments") {
    const r = z
      .object({
        id: text,
        group_id: text,
        input_hash: text,
        configuration: z.string().max(4000),
        created_at: text,
        status: z.literal("complete"),
        result_json: z.string(),
        cost_usd: z.number().nullable(),
        usage_json: z.string(),
        error: z.string().nullable(),
      })
      .parse(row);
    if (
      !db
        .prepare(
          "SELECT 1 FROM deliveries d LEFT JOIN delivery_memberships m ON m.delivery_id=d.id WHERE d.repo_id=? AND (d.id=? OR m.group_id=?)",
        )
        .get(repoId, r.group_id, r.group_id)
    )
      throw new Error("Import PRs and groups before assessments");
    assessmentSchema.parse(JSON.parse(r.result_json));
    const existing = db
      .prepare("SELECT * FROM delivery_assessments WHERE id=?")
      .get(r.id);
    if (existing && hash(existing) !== hash(r))
      throw new Error("Assessment ID conflict");
    db.prepare(
      "INSERT OR IGNORE INTO delivery_assessments(id,group_id,input_hash,configuration,created_at,status,result_json,cost_usd,usage_json,error) VALUES(@id,@group_id,@input_hash,@configuration,@created_at,@status,@result_json,@cost_usd,@usage_json,@error)",
    ).run(r);
    return;
  }
  const r = z
    .object({
      id: text,
      delivery_id: text,
      revision: text,
      occurred_at: text,
      payload_json: z.string(),
    })
    .parse(row);
  if (!r.delivery_id.startsWith(`github:${repoId}:`))
    throw new Error("Evidence repository mismatch");
  const existing = db
    .prepare("SELECT * FROM delivery_evidence WHERE id=?")
    .get(r.id);
  if (existing && hash(existing) !== hash(r))
    throw new Error("Evidence ID conflict");
  db.prepare(
    "INSERT OR IGNORE INTO delivery_evidence VALUES(@id,@delivery_id,@revision,@occurred_at,@payload_json)",
  ).run(r);
}
export function ingestSync(input: unknown, p: Principal) {
  if (!p.deviceId || p.verifier)
    throw new Error("A telemetry device is required");
  const batch = syncBatch.parse(input),
    device = p.deviceId;
  return withTeam((db) =>
    db
      .transaction(() => {
        const results: {
          id: string | null;
          status: "accepted" | "duplicate" | "rejected";
          error?: string;
        }[] = [];
        let observationChanged = false;
        for (const raw of batch.records) {
          const parsed = syncRecord.safeParse(raw);
          if (!parsed.success) {
            results.push({
              id:
                typeof raw === "object" &&
                raw !== null &&
                "id" in raw &&
                typeof raw.id === "string"
                  ? raw.id
                  : null,
              status: "rejected",
              error: "Invalid sync record",
            });
            continue;
          }
          const r = parsed.data;
          try {
            db.transaction(() => {
              const repo = authorizedRepo(p, r.repo);
              if (!repo) throw new Error("Repository is not permitted");
              if ((r.historical || r.kind === "history") && p.role !== "admin")
                throw new Error(
                  "Historical imports require administrator access",
                );
              if (r.kind === "observation")
                r.payload = cleanObservation(r.payload);
              const fingerprint = hash(r),
                old = db
                  .prepare(
                    "SELECT hash FROM team_receipts WHERE device_id=? AND id=?",
                  )
                  .get(device, r.id) as { hash: string } | undefined;
              if (old) {
                if (old.hash !== fingerprint)
                  throw new Error("Record ID collision");
                results.push({ id: r.id, status: "duplicate" });
                return;
              }
              if (r.kind === "usage") {
                const u = r.payload;
                let key = scoped(device, u.dedup_key);
                if (u.native_id) {
                  const native = hash([u.source, u.native_id]);
                  const existing = db
                    .prepare(
                      "SELECT source_key FROM team_native_ids WHERE native_id=?",
                    )
                    .get(native) as { source_key: string } | undefined;
                  key = existing?.source_key ?? key;
                  db.prepare(
                    "INSERT OR IGNORE INTO team_native_ids VALUES(?,?)",
                  ).run(native, key);
                }
                const { native_id: _native, ...usage } = u;
                void _native;
                insertUsageEvents(db, [
                  {
                    ...usage,
                    project: repo.name,
                    session_id: u.session_id
                      ? scoped(device, u.session_id)
                      : null,
                    dedup_key: key,
                  },
                ]);
                db.prepare(
                  "INSERT OR IGNORE INTO team_origins VALUES(?,?,?,?,?)",
                ).run(
                  "usage",
                  key,
                  device,
                  r.historical ? null : p.memberId,
                  Number(r.historical),
                );
                for (const n of r.prs) link(db, key, repo.id, n);
                if (r.branch && !r.prs.length)
                  db.prepare(
                    "INSERT INTO team_usage_context VALUES(?,?,?) ON CONFLICT(source_key) DO UPDATE SET branch=excluded.branch",
                  ).run(key, repo.name, r.branch);
                const c = db
                  .prepare(
                    "SELECT pr FROM team_context WHERE device_id=? AND source=? AND session=? AND repo=?",
                  )
                  .get(device, u.source, u.session_id, repo.name) as
                  { pr: number | null } | undefined;
                if (c?.pr && !r.prs.length) link(db, key, repo.id, c.pr);
              } else if (r.kind === "lifecycle") {
                const e = r.payload;
                insertAgentEvents(db, [
                  {
                    ...e,
                    provider: e.source,
                    session_id: scoped(device, e.session),
                    agent_id: "main",
                    dedup_key: scoped(device, r.id),
                  },
                ]);
              } else if (r.kind === "context") {
                const c = r.payload;
                const previous = db
                  .prepare(
                    "SELECT pr,revision,workflow FROM team_context WHERE device_id=? AND source=? AND session=?",
                  )
                  .get(device, c.source, c.session) as
                  | {
                      pr: number | null;
                      revision: number;
                      workflow: string | null;
                    }
                  | undefined;
                if (previous && previous.revision === c.revision)
                  throw new Error("Context revision collision");
                if (!previous || previous.revision < c.revision) {
                  // A session spanning PRs must use per-usage links, never silently move all its cost.
                  if (
                    previous?.workflow &&
                    c.workflow &&
                    previous.workflow !== c.workflow
                  )
                    throw new Error("Session already has a different workflow");
                  if (previous?.pr && c.pr && previous.pr !== c.pr)
                    throw new Error(
                      "Session already linked to another PR; use usage-level links",
                    );
                  db.prepare(
                    "INSERT INTO team_context VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(device_id,source,session) DO UPDATE SET repo=excluded.repo,task=COALESCE(excluded.task,task),workflow=COALESCE(excluded.workflow,workflow),pr=COALESCE(excluded.pr,pr),revision=excluded.revision",
                  ).run(
                    device,
                    c.source,
                    c.session,
                    repo.name,
                    c.task ?? null,
                    c.workflow ?? null,
                    c.pr ?? null,
                    c.revision,
                  );
                  if (c.workflow) {
                    const defs = (
                      db
                        .prepare(
                          "SELECT payload_json FROM delivery_events WHERE kind='workflow-definition'",
                        )
                        .all() as { payload_json: string }[]
                    )
                      .map((r) => JSON.parse(r.payload_json))
                      .filter(
                        (w) =>
                          w.id === c.workflow ||
                          w.id + "@" + w.version === c.workflow,
                      );
                    if (defs.length > 1)
                      throw new Error(
                        "Specify the workflow version as id@version",
                      );
                    const w = defs[0];
                    db.prepare(
                      "INSERT INTO team_session_workflows VALUES(?,?) ON CONFLICT(source_key) DO UPDATE SET workflow_json=excluded.workflow_json",
                    ).run(
                      JSON.stringify([c.source, scoped(device, c.session)]),
                      JSON.stringify({
                        observed_loop: c.workflow,
                        workflow: w
                          ? {
                              id: w.id,
                              version: w.version,
                              configuration_hash: w.configuration_hash,
                            }
                          : undefined,
                      }),
                    );
                  }
                  if (c.pr) {
                    applyContext(
                      db,
                      device,
                      repo.name,
                      repo.id,
                      c.source,
                      c.session,
                      c.pr,
                    );
                    enqueue(db, `team-pr:${repo.id}:${c.pr}`, "github-pr", {
                      repo: repo.name,
                      number: c.pr,
                    });
                  }
                }
              } else if (r.kind === "observation") {
                const obs = cleanObservation(r.payload);
                if (String(obs.payload.github?.repository_id) !== repo.id)
                  throw new Error("Observation repository mismatch");
                const scopedObservation = {
                  ...obs,
                  payload: {
                    ...obs.payload,
                    replaces_local_sessions:
                      obs.payload.replaces_local_sessions?.map((s) => ({
                        source: s.source,
                        session_id: scoped(device, hash(s.session_id)),
                      })),
                  },
                  event_id: scoped(device, obs.event_id),
                  task_id: scoped(device, obs.task_id),
                  episode_id: scoped(device, obs.episode_id),
                  run_id: obs.run_id ? scoped(device, obs.run_id) : undefined,
                  attempt_id: obs.attempt_id
                    ? scoped(device, obs.attempt_id)
                    : undefined,
                };
                const result = ingestAgentLoopObservations(
                  db,
                  [scopedObservation],
                  { deferProjection: true },
                );
                if (result.rejected.length)
                  throw new Error("Observation rejected");
                observationChanged ||= result.accepted > 0;
              } else {
                const imported =
                  r.payload.table === "native_preference"
                    ? {
                        ...r,
                        payload: {
                          ...r.payload,
                          row: {
                            ...r.payload.row,
                            task_id: scoped(
                              device,
                              String(r.payload.row.task_id),
                            ),
                            episode_id: scoped(
                              device,
                              String(r.payload.row.episode_id),
                            ),
                          },
                        },
                      }
                    : r;
                projectHistory(db, imported, repo.id);
              }
              db.prepare("INSERT INTO team_receipts VALUES(?,?,?,?)").run(
                device,
                r.id,
                fingerprint,
                new Date().toISOString(),
              );
              results.push({ id: r.id, status: "accepted" });
            }).immediate();
          } catch (error) {
            results.push({
              id: r.id,
              status: "rejected",
              error: error instanceof Error ? error.message : "Rejected record",
            });
          }
        }
        if (observationChanged)
          db.transaction(() => rebuildAgentLoopProjections(db)).immediate();
        db.prepare("UPDATE team_devices SET last_seen=? WHERE id=?").run(
          new Date().toISOString(),
          device,
        );
        return { schema_version: "1.0", results };
      })
      .immediate(),
  );
}
