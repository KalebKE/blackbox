import fs from "node:fs";
import type Database from "better-sqlite3";
import { config } from "../db";
import { putOffset, upsertSessionTags, withStore } from "../store";
import { completeLines, parseJson, readFrom, savedOffset, stampScan, type ScanSummary } from "./util";

/**
 * Ingest operator/hook tag registrations from session-tags.jsonl into the
 * session_tags table. The blackbox-tag hook appends
 * `{"source", "session_id", "tags", "ts"}` lines — a file drop that works
 * even when the server is down. Byte-offset incremental; runs FIRST in a pass
 * so events ingested later pick up new registrations.
 */

export const SOURCE = "session-tags";

export interface SessionTagsOpts {
  path?: string;
  storePath?: string;
  full?: boolean;
}

export function scan(opts: SessionTagsOpts = {}): ScanSummary {
  const path = opts.path ?? config.sessionTagsPath();
  return withStore((db) => {
    const count = scanFile(db, path, opts.full ?? false);
    stampScan(db, SOURCE);
    return { source: SOURCE, count };
  }, opts.storePath);
}

function scanFile(db: Database.Database, path: string, full: boolean): number {
  let size: number;
  try {
    size = fs.statSync(path).size;
  } catch {
    return 0;
  }
  const offset = full ? 0 : savedOffset(db, SOURCE, path);
  if (offset >= size) return 0;

  const chunk = readFrom(path, offset, size - offset);
  if (chunk === null) return 0;
  const { consumed, lines } = completeLines(chunk);

  let count = 0;
  for (const line of lines) {
    const obj = parseJson(line);
    if (
      obj &&
      typeof obj.source === "string" &&
      typeof obj.session_id === "string" &&
      Array.isArray(obj.tags)
    ) {
      upsertSessionTags(
        db,
        obj.source,
        obj.session_id,
        obj.tags.map((t) => String(t)),
        typeof obj.ts === "string" ? obj.ts : undefined,
      );
      count += 1;
    }
  }
  putOffset(db, SOURCE, path, offset + consumed);
  return count;
}
