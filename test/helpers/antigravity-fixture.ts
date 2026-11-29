import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import fixture from "../fixtures/antigravity/conversations.json";

/**
 * Materialize the scrubbed Antigravity fixture (test/fixtures/antigravity/
 * conversations.json) as an agy state directory: `<root>/conversations/<id>.db`
 * with agy's own DDL, plus `<root>/conversation_summaries.db`.
 */

export interface FixtureConversation {
  id: string;
  trajectory_meta: { trajectory_id: string; cascade_id: string; trajectory_type: number; source: number };
  workspace: string;
  summary: Record<string, string | number>;
  steps: { idx: number; step_type: number; status: number; metadata: string | null }[];
  gen_metadata: { idx: number; data: string }[];
  stream_result_usage?: Record<string, number>;
}

export const conversations = fixture.conversations as FixtureConversation[];

export function conversation(id: string): FixtureConversation {
  const c = conversations.find((x) => x.id === id);
  if (!c) throw new Error(`no fixture conversation ${id}`);
  return c;
}

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

/** Length-delimited protobuf field. */
export function lenField(field: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(varint((field << 3) | 2)), Buffer.from(varint(body.length)), body]);
}

/** Varint protobuf field. */
export function varintField(field: number, value: number): Buffer {
  return Buffer.from([...varint(field << 3), ...varint(value)]);
}

function trajectoryBlob(uri: string): Buffer {
  return lenField(1, Buffer.concat([lenField(1, Buffer.from(uri)), lenField(2, Buffer.from(uri))]));
}

export interface MaterializeOpts {
  /** Conversation ids to write (default: all). */
  only?: string[];
  /** Replaces `{DESKTOP}` in workspaces (a Skeleton Crew profile root). */
  desktop?: string;
  /** Write conversation_summaries.db (default true). */
  summaries?: boolean;
}

export function conversationPath(root: string, id: string): string {
  return path.join(root, "conversations", `${id}.db`);
}

export function materialize(root: string, opts: MaterializeOpts = {}): string {
  fs.mkdirSync(path.join(root, "conversations"), { recursive: true });
  const chosen = conversations.filter((c) => !opts.only || opts.only.includes(c.id));
  const workspaceOf = (c: FixtureConversation) => c.workspace.replace("{DESKTOP}", opts.desktop ?? "/nonexistent/desktop");

  for (const c of chosen) {
    const db = new Database(conversationPath(root, c.id));
    db.pragma("journal_mode = WAL");
    for (const ddl of fixture.conversation_ddl) db.exec(ddl);
    db.prepare("INSERT INTO trajectory_meta VALUES (?,?,?,?)").run(
      c.trajectory_meta.trajectory_id,
      c.trajectory_meta.cascade_id,
      c.trajectory_meta.trajectory_type,
      c.trajectory_meta.source,
    );
    db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(trajectoryBlob(workspaceOf(c)));
    const step = db.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?,?,?,?)");
    for (const s of c.steps) step.run(s.idx, s.step_type, s.status, s.metadata ? Buffer.from(s.metadata, "base64") : null);
    const gen = db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?,?,?)");
    for (const g of c.gen_metadata) {
      const data = Buffer.from(g.data, "base64");
      gen.run(g.idx, data, data.length);
    }
    db.close();
  }

  if (opts.summaries !== false) {
    const db = new Database(path.join(root, "conversation_summaries.db"));
    db.pragma("journal_mode = WAL");
    for (const ddl of fixture.summaries_ddl) db.exec(ddl);
    const row = db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id, agent_name,
         nesting_depth, last_modified_time, last_user_input_time, app_data_dir)
       VALUES (?,?,?,?,?,?,?, 'antigravity-cli')`,
    );
    for (const c of chosen) {
      row.run(
        c.id,
        JSON.stringify([workspaceOf(c)]),
        c.summary.parent_conversation_id,
        c.summary.agent_name,
        c.summary.nesting_depth,
        c.summary.last_modified_time,
        c.summary.last_modified_time,
      );
    }
    db.close();
  }
  return root;
}
