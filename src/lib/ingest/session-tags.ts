import { config } from "../db";
import { upsertSessionTags, withStore } from "../store";
import { parseJson, scanAppendOnly, stampScan, type ScanSummary } from "./util";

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
    const r = scanAppendOnly(db, SOURCE, path, opts.full ?? false, (lines) => {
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
      return count;
    });
    stampScan(db, SOURCE);
    return { source: SOURCE, count: r.count, read_errors: r.failed ? 1 : 0 };
  }, opts.storePath);
}
