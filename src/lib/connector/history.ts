import { openReadonly } from "../db";
import { storePath, allModelRates, type UsageEventRow } from "../store";
import { hash } from "../deliveries/ledger";
import { costFromRates } from "../rates";
import { exportUsage, gitContext, type Manifest } from "./collect";
import { cleanObservation } from "../team/observations";
import { queueRecord, flushOutbox, teamFetch, collectorStatus } from "./state";
import type { SyncRecord } from "../team/sync";
import type { PullRequestSnapshot } from "../deliveries/types";

/** A read-only, bounded-memory snapshot: the original database is never migrated or modified. */
export function* historyRecords(
  repos: string[],
  manifest: Manifest,
  file = storePath(),
): Generator<SyncRecord> {
  const selected = manifest.repos.filter((r) =>
    repos.some((n) => n.toLowerCase() === r.name.toLowerCase()),
  );
  if (selected.length !== new Set(repos.map((r) => r.toLowerCase())).size)
    throw new Error(
      "Every selected repository must be registered on the team server",
    );
  const db = openReadonly(file);
  db.exec("BEGIN");
  const make = (record: unknown) =>
    ({
      ...(record as object),
      historical: true,
      id: hash(record),
    }) as SyncRecord;
  try {
    const deliveries = new Map<string, PullRequestSnapshot>();
    for (const row of db
      .prepare(
        "SELECT snapshot_json FROM deliveries WHERE lower(repo) IN (SELECT lower(value) FROM json_each(?))",
      )
      .iterate(JSON.stringify(selected.map((r) => r.name))) as Iterable<{
      snapshot_json: string;
    }>) {
      const pr = JSON.parse(row.snapshot_json) as PullRequestSnapshot;
      deliveries.set(pr.id, pr);
      yield make({
        kind: "history",
        repo: pr.repo,
        payload: { table: "deliveries", row: pr },
      });
    }
    const groups = new Map<string, string>();
    for (const row of db
      .prepare("SELECT * FROM delivery_memberships")
      .iterate() as Iterable<{ delivery_id: string; group_id: string }>) {
      const pr = deliveries.get(row.delivery_id);
      if (!pr) continue;
      const members = db
        .prepare(
          "SELECT delivery_id FROM delivery_memberships WHERE group_id=?",
        )
        .all(row.group_id) as { delivery_id: string }[];
      if (members.some((m) => !deliveries.has(m.delivery_id)))
        throw new Error(
          "Select every repository in a grouped delivery before importing it",
        );
      groups.set(row.group_id, pr.repo);
      yield make({
        kind: "history",
        repo: pr.repo,
        payload: { table: "delivery_memberships", row },
      });
    }
    for (const table of [
      "delivery_assessments",
      "delivery_evidence",
    ] as const) {
      for (const row of db
        .prepare(`SELECT * FROM ${table}`)
        .iterate() as Iterable<Record<string, unknown>>) {
        if (table === "delivery_assessments" && row.status !== "complete")
          continue;
        const repo =
          table === "delivery_assessments"
            ? (deliveries.get(String(row.group_id))?.repo ??
              groups.get(String(row.group_id)))
            : deliveries.get(String(row.delivery_id))?.repo;
        if (repo)
          yield make({ kind: "history", repo, payload: { table, row } });
      }
    }
    const links = new Map<string, PullRequestSnapshot[]>();
    for (const row of db
      .prepare("SELECT * FROM delivery_links")
      .iterate() as Iterable<{
      kind: string;
      source_key: string;
      delivery_id: string;
    }>) {
      const pr = deliveries.get(row.delivery_id);
      if (pr) {
        const key = row.kind + ":" + row.source_key;
        links.set(key, [...(links.get(key) ?? []), pr]);
      }
    }
    const models = new Map<string, string>();
    for (const row of db
      .prepare("SELECT * FROM usage_events ORDER BY id")
      .iterate() as Iterable<UsageEventRow>) {
      const prs = links.get("usage-event:" + row.dedup_key) ?? [
        ...(links.get(
          "session:" + JSON.stringify([row.source, row.session_id]),
        ) ?? []),
        ...(links.get("work-ref:" + row.work_ref) ?? []),
      ];
      const names = [...new Set(prs.map((p) => p.repo))];
      if (names.length > 1)
        throw new Error(
          "Usage spans multiple repositories; resolve its attribution before importing",
        );
      const repo =
        selected.find(
          (r) =>
            r.name.toLowerCase() ===
            (names[0] ?? row.project ?? "").toLowerCase(),
        ) ??
        selected.find(
          (r) =>
            r.name.toLowerCase() ===
            gitContext(row.cwd ?? null).repo?.toLowerCase(),
        );
      if (!repo) continue;
      if (row.model) models.set(row.model, repo.name);
      yield make(
        exportUsage(row, repo, [...new Set(prs.map((p) => p.number))], true),
      );
    }
    for (const row of db
      .prepare("SELECT * FROM model_rates ORDER BY model,effective_date")
      .iterate() as Iterable<Record<string, unknown>>) {
      const repo = models.get(String(row.model));
      if (repo)
        yield make({
          kind: "history",
          repo,
          payload: { table: "model_rates", row },
        });
    }
    const workflows = new Map<string, string>();
    const episodes = new Map<
      string,
      { repo: string; repository_id: string; pull_request: number }
    >();
    for (const [key, prs] of links) {
      if (key.startsWith("episode:") && prs.length) {
        const p = prs[0];
        episodes.set(key.slice(8), {
          repo: p.repo,
          repository_id: p.repo_id,
          pull_request: p.number,
        });
      }
    }
    for (const row of db
      .prepare(
        "SELECT envelope_json FROM agent_loop_observations ORDER BY occurred_at",
      )
      .iterate() as Iterable<{ envelope_json: string }>) {
      const raw = JSON.parse(row.envelope_json),
        episode = JSON.stringify([raw.task_id, raw.episode_id]);
      const github =
        raw.payload?.github ?? raw.attributes?.github ?? episodes.get(episode);
      const repo = selected.find((r) => r.id === String(github?.repository_id));
      if (!repo) continue;
      episodes.set(episode, {
        repo: repo.name,
        repository_id: repo.id,
        pull_request: github.pull_request,
      });
      const o = cleanObservation({
        ...raw,
        payload: {
          ...raw.payload,
          github: { repository_id: repo.id, pull_request: github.pull_request },
        },
      });
      if (o.payload.workflow)
        workflows.set(
          o.payload.workflow.id + "@" + o.payload.workflow.version,
          repo.name,
        );
      yield make({ kind: "observation", repo: repo.name, payload: o });
    }
    for (const row of db
      .prepare(
        "SELECT payload_json FROM delivery_events WHERE kind='workflow-definition'",
      )
      .iterate() as Iterable<{ payload_json: string }>) {
      const w = JSON.parse(row.payload_json),
        repo = workflows.get(w.id + "@" + w.version);
      if (repo)
        yield make({
          kind: "history",
          repo,
          payload: {
            table: "workflow",
            row: {
              id: w.id,
              name: w.name,
              version: w.version,
              configuration_hash: w.configuration_hash,
            },
          },
        });
    }
    for (const row of db
      .prepare(
        "SELECT payload_json FROM delivery_events WHERE kind='native-cost-preference'",
      )
      .iterate() as Iterable<{ payload_json: string }>) {
      const proof = JSON.parse(row.payload_json),
        episode = episodes.get(
          JSON.stringify([proof.task_id, proof.episode_id]),
        );
      if (episode)
        yield make({
          kind: "history",
          repo: episode.repo,
          payload: { table: "native_preference", row: proof },
        });
    }
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
}
export async function importHistory(
  repos: string[],
  options: { apply?: boolean; file?: string } = {},
) {
  const manifest = (await teamFetch("manifest")) as Manifest;
  if (manifest.role !== "admin")
    throw new Error("Historical import requires administrator access");
  const totals = {
    records: 0,
    usage_records: 0,
    prs: 0,
    assessments: 0,
    known_cost_usd: 0,
    unpriced_records: 0,
    already_received: 0,
  };
  const source = openReadonly(options.file ?? storePath()),
    rates = allModelRates(source);
  source.close();
  let pending: { id: string }[] = [];
  const check = async () => {
    if (!pending.length) return;
    const result = (await teamFetch("import/preview", {
      method: "POST",
      body: JSON.stringify({ ids: pending.map((r) => r.id) }),
    })) as { already_received: number };
    totals.already_received += result.already_received;
    pending = [];
  };
  for (const record of historyRecords(repos, manifest, options.file)) {
    totals.records++;
    pending.push({ id: record.id });
    if (record.kind === "history" && record.payload.table === "deliveries")
      totals.prs++;
    if (
      record.kind === "history" &&
      record.payload.table === "delivery_assessments"
    )
      totals.assessments++;
    if (record.kind === "usage") {
      totals.usage_records++;
      const u = record.payload,
        rate = rates
          .get(u.model ?? "")
          ?.find(
            (r) => (r.effective_date ?? "1970-01-01") <= u.ts.slice(0, 10),
          );
      if (rate) totals.known_cost_usd += costFromRates(rate, u);
      else totals.unpriced_records++;
    }
    if (options.apply) queueRecord(record);
    if (pending.length >= 100) {
      await check();
      if (options.apply) await flushOutbox();
    }
  }
  await check();
  if (options.apply) {
    while (await flushOutbox()) {}
    const status = collectorStatus();
    if (status.rejected)
      throw new Error(
        `Import has ${status.rejected} rejected records; inspect collector status before reconciling totals`,
      );
  }
  return {
    ...totals,
    applied: !!options.apply,
    repositories: repos,
    source_unchanged: true,
  };
}
