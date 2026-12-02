import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { withStore } from "../store";
import { groupSchema, linkSchema, verificationSchema, type DeliveryLink, type PullRequestSnapshot, type Verification } from "./types";

export function canonical(value: unknown): string {
  function sort(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, item]) => [k, sort(item)]));
    return v;
  }
  return JSON.stringify(sort(value));
}
export function hash(value: unknown): string { return crypto.createHash("sha256").update(canonical(value)).digest("hex"); }

function append(db: Database.Database, id: string, kind: string, payload: unknown): boolean {
  const text = canonical(payload);
  const existing = db.prepare("SELECT kind,payload_json FROM delivery_events WHERE id=?").get(id) as { kind: string; payload_json: string } | undefined;
  if (existing) {
    if (existing.kind !== kind || existing.payload_json !== text) throw new Error("immutable event ID collision");
    return false;
  }
  db.prepare("INSERT INTO delivery_events VALUES (?,?,?,?)").run(id, kind, new Date().toISOString(), text);
  return true;
}

function merged(previous: PullRequestSnapshot | undefined, s: PullRequestSnapshot): PullRequestSnapshot {
  if (previous) {
    if (s.merge_sha && s.merge_sha === previous.merge_sha) s = { ...s, regression_refs: [...new Set([...previous.regression_refs, ...s.regression_refs])] };
    // Survival is observed once, by the git pass; a later GitHub sync of the same merge keeps it.
    if (s.merge_sha && s.merge_sha === previous.merge_sha && previous.survival_observed_through && !s.survival_observed_through)
      s = { ...s, audit_complete: true, survival_observed_through: previous.survival_observed_through };
    if(!s.supporting_files&&s.base_sha===previous.base_sha&&s.head_sha===previous.head_sha&&s.merge_sha===previous.merge_sha)s={...s,supporting_files:previous.supporting_files};
  }
  return s;
}
function prior(db: Database.Database, id: string): PullRequestSnapshot | undefined {
  const row = db.prepare("SELECT snapshot_json FROM deliveries WHERE id=?").get(id) as { snapshot_json: string } | undefined;
  return row && JSON.parse(row.snapshot_json) as PullRequestSnapshot;
}
function projectSnapshot(db: Database.Database, s: PullRequestSnapshot, previous = prior(db, s.id)): void {
  s = merged(previous, s);
  db.prepare(`INSERT INTO deliveries VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET repo=excluded.repo, updated_at=excluded.updated_at,
    synced_at=excluded.synced_at, snapshot_json=excluded.snapshot_json
    WHERE excluded.updated_at > deliveries.updated_at OR
      (excluded.updated_at = deliveries.updated_at AND excluded.synced_at > deliveries.synced_at)`)
    .run(s.id, s.repo_id, s.repo, s.number, s.updated_at, s.synced_at, JSON.stringify(s));
}
export function saveSnapshot(snapshot: PullRequestSnapshot, storePath?: string): void {
  withStore(db => db.transaction(() => {
    const previous = prior(db, snapshot.id);
    // A poll that changes nothing but the sync time would otherwise append a full copy of the PR (diffs can be tens of MB).
    if (previous && canonical({ ...merged(previous, snapshot), synced_at: "" }) === canonical({ ...previous, synced_at: "" })) {
      if (snapshot.synced_at > previous.synced_at)
        db.prepare("UPDATE deliveries SET synced_at=?, snapshot_json=? WHERE id=?").run(snapshot.synced_at, JSON.stringify({ ...previous, synced_at: snapshot.synced_at }), snapshot.id);
      return;
    }
    if (append(db, `snapshot:${hash(snapshot)}`, "snapshot", snapshot)) projectSnapshot(db, snapshot, previous);
  }).immediate(), storePath);
}
export function snapshots(db: Database.Database): PullRequestSnapshot[] {
  return (db.prepare("SELECT snapshot_json FROM deliveries ORDER BY id").all() as { snapshot_json: string }[]).map(r => JSON.parse(r.snapshot_json));
}
export function membersOf(db: Database.Database, id: string): PullRequestSnapshot[] | undefined {
  const rows = db.prepare(`SELECT snapshot_json FROM deliveries d WHERE d.id=? AND NOT EXISTS(SELECT 1 FROM delivery_memberships m WHERE m.delivery_id=d.id)
    UNION ALL SELECT d.snapshot_json FROM deliveries d JOIN delivery_memberships m ON m.delivery_id=d.id WHERE m.group_id=?`).all(id,id) as {snapshot_json:string}[];
  return rows.length ? rows.map(r=>JSON.parse(r.snapshot_json) as PullRequestSnapshot) : undefined;
}
export function groupMembers(db: Database.Database): Map<string, PullRequestSnapshot[]> {
  const memberships = new Map((db.prepare("SELECT delivery_id,group_id FROM delivery_memberships").all() as { delivery_id: string; group_id: string }[]).map(r => [r.delivery_id, r.group_id]));
  const groups = new Map<string, PullRequestSnapshot[]>();
  for (const pr of snapshots(db)) {
    const id = memberships.get(pr.id) ?? pr.id;
    groups.set(id, [...(groups.get(id) ?? []), pr]);
  }
  return groups;
}

export function addLinks(raw: unknown[], storePath?: string): DeliveryLink[] {
  const links=raw.map(v=>linkSchema.parse(v));
  withStore(db=>db.transaction(()=>{
    const existsDelivery=db.prepare('SELECT 1 FROM deliveries WHERE id=?'),existsLink=db.prepare('SELECT 1 FROM delivery_links WHERE kind=? AND source_key=? AND delivery_id=?'),insert=db.prepare('INSERT OR IGNORE INTO delivery_links VALUES (?,?,?)');
    const checked=new Set<string>();
    for(const link of links){if(!checked.has(link.delivery_id)){if(!existsDelivery.get(link.delivery_id))throw new Error('unknown delivery');checked.add(link.delivery_id);}
      if(!existsLink.get(link.kind,link.source_key,link.delivery_id)){append(db,`link:${hash(link)}:${crypto.randomUUID()}`,'link',link);insert.run(link.kind,link.source_key,link.delivery_id);}
    }
  }).immediate(),storePath);return links;
}
export function addLink(raw:unknown,storePath?:string):DeliveryLink{return addLinks([raw],storePath)[0];}
/** An audited mirror uses native request counters; the export remains in its immutable ledger. */
export function preferNativeCosts(proof:{task_id:string;episode_id:string;run_count:number;native_input_tokens:number;native_output_tokens:number;covered_export_output_tokens?:number;proof_hash:string},storePath?:string){
 if(!proof.task_id||!proof.episode_id||!proof.proof_hash||!Number.isSafeInteger(proof.run_count)||proof.run_count<1||!Number.isFinite(proof.native_input_tokens)||!Number.isFinite(proof.native_output_tokens)||proof.native_input_tokens<0||proof.native_output_tokens<0)throw new Error('Invalid native cost-source proof');
 if(proof.covered_export_output_tokens!==undefined&&(!Number.isFinite(proof.covered_export_output_tokens)||proof.covered_export_output_tokens<proof.native_output_tokens))throw new Error('Invalid mirrored output bound');
 withStore(db=>append(db,`native-cost-preference:${hash(proof)}`,'native-cost-preference',proof),storePath);
}
/** Native app PR-context metadata prevents an entire multi-task session being charged to one PR. */
export function recordSessionContexts(rows:{source_key:string;urls:string[]}[],storePath?:string){
 withStore(db=>db.transaction(()=>{for(const r of rows){const urls=[...new Set(r.urls)].filter(u=>/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(u)).sort();if(!urls.length)continue;const payload={source_key:r.source_key,urls};append(db,`session-context:${hash(payload)}`,'session-context',payload);}}).immediate(),storePath);
}
export function revokeUsageLinks(keys:string[],storePath?:string){
 return withStore(db=>db.transaction(()=>{let removed=0;for(let i=0;i<keys.length;i+=500){const rows=db.prepare("SELECT kind,source_key,delivery_id FROM delivery_links WHERE kind='usage-event' AND source_key IN (SELECT value FROM json_each(?))").all(JSON.stringify(keys.slice(i,i+500))) as DeliveryLink[];for(const link of rows){append(db,`unlink:${crypto.randomUUID()}`,'unlink',{link,reason:'Conflicting native request PR contexts; retain cost as unallocated'});removed+=db.prepare('DELETE FROM delivery_links WHERE kind=? AND source_key=? AND delivery_id=?').run(link.kind,link.source_key,link.delivery_id).changes;}}return removed;}).immediate(),storePath);
}
/** Replace only this operator backfill's work-ref projection, preserving revocations in the ledger. */
export function reconcileWorkRefs(expected: DeliveryLink[], storePath?: string, sourceKeys?: string[]): number {
  return withStore(db=>db.transaction(()=>{
    const keys=new Set(expected.map(l=>canonical(l)));const scope=new Set(sourceKeys??expected.map(l=>l.source_key));let removed=0;
    for(const row of db.prepare("SELECT kind,source_key,delivery_id FROM delivery_links WHERE kind='work-ref'").all() as DeliveryLink[]) {
      if(!scope.has(row.source_key)||keys.has(canonical(row)))continue;
      append(db,`unlink:${crypto.randomUUID()}`,"unlink",{link:row,reason:"Reconciled against frozen commit-to-GitHub-PR evidence"});
      removed+=db.prepare("DELETE FROM delivery_links WHERE kind=? AND source_key=? AND delivery_id=?").run(row.kind,row.source_key,row.delivery_id).changes;
    }
    return removed;
  }).immediate(),storePath);
}
export function setGroup(raw: unknown, storePath?: string): void {
  const group = groupSchema.parse(raw);
  group.delivery_ids = [...new Set(group.delivery_ids)].sort();
  if (group.delivery_ids.length < 2) throw new Error("a group needs at least two different deliveries");
  withStore(db => db.transaction(() => {
    for (const id of group.delivery_ids) {
      if (!db.prepare("SELECT 1 FROM deliveries WHERE id=?").get(id)) throw new Error(`unknown delivery: ${id}`);
      const member = db.prepare("SELECT group_id FROM delivery_memberships WHERE delivery_id=?").get(id) as { group_id: string } | undefined;
      if (member && member.group_id !== group.group_id) throw new Error("delivery already belongs to another group");
    }
    const oldMembers = (db.prepare("SELECT delivery_id FROM delivery_memberships WHERE group_id=?").all(group.group_id) as { delivery_id: string }[]).map(r => r.delivery_id);
    if (oldMembers.some(id => !group.delivery_ids.includes(id))) throw new Error("groups can be extended, not silently split");
    if (append(db, `group:${hash(group)}`, "group", group)) {
      for (const id of group.delivery_ids) db.prepare("INSERT OR REPLACE INTO delivery_memberships VALUES (?,?)").run(id, group.group_id);
    }
  }).immediate(), storePath);
}
export function recordVerification(raw: unknown, storePath?: string): Verification {
  const v = verificationSchema.parse(raw);
  if (Date.parse(v.occurred_at) > Date.now() + 60000 || (v.survival_observed_through && Date.parse(v.survival_observed_through) > Date.parse(v.occurred_at))) throw new Error("verification cannot attest to the future");
  withStore(db => db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM deliveries WHERE id=?").get(v.delivery_id)) throw new Error("unknown delivery");
    const existing = db.prepare("SELECT payload_json FROM delivery_evidence WHERE id=?").get(v.event_id) as { payload_json: string } | undefined;
    if (existing) {
      if (existing.payload_json !== canonical(v)) throw new Error("immutable evidence ID collision");
      return;
    }
    db.prepare("INSERT INTO delivery_evidence VALUES (?,?,?,?,?)").run(v.event_id, v.delivery_id, v.revision, v.occurred_at, canonical(v));
  }).immediate(), storePath);
  return v;
}

export function receiveWebhook(id: string, event: string, payload: unknown, jobs: { kind: string; payload: unknown }[], storePath?: string): boolean {
  return withStore(db => db.transaction(() => {
    if (!append(db, `webhook:${id}`, "webhook", { event, payload })) return false;
    for (const [index, job] of jobs.entries()) enqueue(db, `webhook:${id}:${index}`, job.kind, job.payload);
    return true;
  }).immediate(), storePath);
}

export function rebuildDeliveries(storePath?: string): number {
  return withStore(db => db.transaction(() => {
    db.exec("DELETE FROM deliveries; DELETE FROM delivery_links; DELETE FROM delivery_memberships;");
    const rows = db.prepare("SELECT kind,payload_json FROM delivery_events ORDER BY rowid").all() as { kind: string; payload_json: string }[];
    for (const row of rows) {
      const p = JSON.parse(row.payload_json);
      if (row.kind === "snapshot") projectSnapshot(db, p);
      if (row.kind === "link") db.prepare("INSERT OR IGNORE INTO delivery_links VALUES (?,?,?)").run(p.kind, p.source_key, p.delivery_id);
      if (row.kind === "unlink") db.prepare("DELETE FROM delivery_links WHERE kind=? AND source_key=? AND delivery_id=?").run(p.link.kind,p.link.source_key,p.link.delivery_id);
      if (row.kind === "group") for (const id of p.delivery_ids) db.prepare("INSERT OR REPLACE INTO delivery_memberships VALUES (?,?)").run(id, p.group_id);
    }
    return snapshots(db).length;
  }).immediate(), storePath);
}

export function enqueue(db: Database.Database, id: string, kind: string, payload: unknown, now = new Date().toISOString()): boolean {
  return db.prepare(`INSERT OR IGNORE INTO delivery_jobs
    (id,kind,payload_json,available_at,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
    .run(id, kind, JSON.stringify(payload), now, now, now).changes > 0;
}
export interface Job { id: string; kind: string; payload_json: string; attempts: number; lease_token: string }
export function claimJob(storePath?: string, now = new Date()): Job | null {
  return withStore(db => db.transaction(() => {
    const iso = now.toISOString();
    const job = db.prepare(`SELECT * FROM delivery_jobs WHERE
      (state='queued' AND available_at<=?) OR (state='running' AND lease_until<?)
      ORDER BY created_at,id LIMIT 1`).get(iso, iso) as Job | undefined;
    if (!job) return null;
    const token = crypto.randomUUID();
    db.prepare("UPDATE delivery_jobs SET state='running',attempts=attempts+1,lease_until=?,lease_token=?,updated_at=? WHERE id=?")
      .run(new Date(now.getTime() + 30 * 60000).toISOString(), token, iso, job.id);
    return { ...job, attempts: job.attempts + 1, lease_token: token };
  }).immediate(), storePath);
}
export function finishJob(job: Job, error: string | null, storePath?: string): void {
  withStore(db => db.prepare(`UPDATE delivery_jobs SET state=?,error=?,available_at=?,lease_until=NULL,updated_at=?
    WHERE id=? AND lease_token=? AND state='running'`).run(error ? (job.attempts < 3 ? "queued" : "failed") : "done", error,
    new Date(Date.now() + Math.min(3600, 60 * 2 ** job.attempts) * 1000).toISOString(), new Date().toISOString(), job.id, job.lease_token), storePath);
}
