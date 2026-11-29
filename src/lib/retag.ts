import { getSessionTags, insertEventTags, withStore } from "./store";
import { resolve as resolveTags } from "./tags";
import { canonicalRepoTag } from "./repo-tags";
import { loadCrewMerges, modeTagFor } from "./ingest/crew-merges";

/**
 * Re-derive the tag tables from immutable raw facts + the current vocabulary
 * (session_tags + rules file). Raw usage_events / work_units are never
 * touched. Per event: a session_tags match wins; else a present cwd
 * re-resolves via rules/defaults; else (NULL cwd, pre-v2 rows) the existing
 * migration-derived tags are KEPT. Work-unit tags re-derive per source: git
 * units get [canonical repo tag, mode tag] (mode via crew-merge commit, or
 * legacy merge proximity);
 * other sources get their source name. Explicit push-API work tags are not
 * re-derivable facts, so a retag resets them (re-post to restore).
 */

export interface RetagResult {
  events_reresolved: number;
  events_kept: number;
  work_units_retagged: number;
}

export function retag(storePath?: string): RetagResult {
  return withStore((db) => {
    const rows = db
      .prepare("SELECT id, source, session_id, cwd, model, project FROM usage_events")
      .all() as {
      id: number;
      source: string | null;
      session_id: string | null;
      cwd: string | null;
      model: string | null;
      project: string | null;
    }[];

    const del = db.prepare("DELETE FROM usage_event_tags WHERE event_id = ?");
    let reresolved = 0;
    let kept = 0;

    for (const r of rows) {
      const sessionTags = getSessionTags(db, r.source, r.session_id);
      if (Array.isArray(sessionTags) && sessionTags.length > 0) {
        del.run(r.id);
        insertEventTags(db, r.id, sessionTags);
        reresolved += 1;
      } else if (r.cwd == null) {
        kept += 1; // no cwd fact to re-derive from → preserve migration tags
      } else {
        const tags = resolveTags({
          source: r.source,
          session_id: r.session_id,
          cwd: r.cwd,
          model: r.model,
          project: r.project,
        });
        del.run(r.id);
        insertEventTags(db, r.id, tags);
        reresolved += 1;
      }
    }

    db.exec("DELETE FROM work_unit_tags");
    const wus = db
      .prepare(
        "SELECT id, source, project, ref, delivered_at AS at FROM work_units WHERE source IS NOT NULL",
      )
      .all() as { id: number; source: string; project: string | null; ref: string | null; at: string | null }[];
    const ins = db.prepare(
      "INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag) VALUES (?,?)",
    );
    const crewMerges = loadCrewMerges();
    for (const w of wus) {
      if (w.source === "git" && w.project) {
        const repoTag = canonicalRepoTag(w.project);
        ins.run(w.id, repoTag);
        // git refs are `${repo}@${sha12}`.
        ins.run(w.id, modeTagFor(crewMerges, repoTag, w.at ?? "", w.ref?.split("@").pop() ?? null));
      } else {
        ins.run(w.id, w.source);
      }
    }

    return { events_reresolved: reresolved, events_kept: kept, work_units_retagged: wus.length };
  }, storePath);
}
