import { z } from "zod";
import {
  getSessionTags,
  insertUsageEvents,
  upsertSessionTags,
  upsertWorkUnit,
  withStore,
} from "./store";
import { resolve as resolveTags } from "./tags";
import { resolve as resolvePoints, type PointsMethod } from "./points";
import { nowIso } from "./ingest/util";

/**
 * Server-side handlers for the localhost push API
 * (POST /api/v1/{usage,work,tags}) — the universal integration path: lmstudio
 * / gastown / any future pipeline posts usage events, work units, and
 * session-tag registrations without blackbox knowing its internals. Inline
 * request tags win, else session_tags, else rules/defaults — the same
 * precedence as ingest.
 */

export type PushResult =
  | { ok: "inserted" | "duplicate" | "upserted" | "registered" }
  | { errors: Record<string, string> };

const tokenField = z.number().int().min(0).optional();

const usageSchema = z.object({
  dedup_key: z.string().min(1),
  source: z.string().min(1),
  ts: z.string().optional(),
  agent: z.string().optional(),
  model: z.string().optional(),
  session_id: z.string().optional(),
  project: z.string().optional(),
  cwd: z.string().optional(),
  raw_ref: z.string().optional(),
  work_ref: z.string().optional(),
  input_tokens: tokenField,
  output_tokens: tokenField,
  cache_read_tokens: tokenField,
  cache_write_tokens: tokenField,
  reasoning_tokens: tokenField,
  thinking_chars: tokenField,
  thinking_turns: tokenField,
  requested_effort: z.string().optional(),
  cost_usd_reported: z.number().optional(),
  tags: z.array(z.string()).optional(),
});

const diffSchema = z.object({
  files_changed: z.number().int().min(0).optional(),
  insertions: z.number().int().min(0).optional(),
  deletions: z.number().int().min(0).optional(),
});

const workSchema = z.object({
  source: z.string().min(1),
  ref: z.string().min(1),
  project: z.string().optional(),
  title: z.string().optional(),
  points: z.number().optional(),
  points_method: z.enum(["explicit", "label", "estimated", "constant", "none"]).optional(),
  body: z.string().optional(),
  label: z.string().optional(),
  started_at: z.string().optional(),
  delivered_at: z.string().optional(),
  diff_stats: diffSchema.optional(),
  diff: diffSchema.optional(),
  files_changed: z.number().int().min(0).optional(),
  insertions: z.number().int().min(0).optional(),
  deletions: z.number().int().min(0).optional(),
  tags: z.array(z.string()).optional(),
});

const tagsSchema = z.object({
  source: z.string().min(1),
  session_id: z.string().min(1),
  tags: z.array(z.string()).min(1),
  ts: z.string().optional(),
});

function zodErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".") || "_";
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}

export function pushUsage(params: unknown): PushResult {
  const parsed = usageSchema.safeParse(params);
  if (!parsed.success) return { errors: zodErrors(parsed.error) };
  const p = parsed.data;

  return withStore((db) => {
    const tags =
      p.tags && p.tags.length > 0
        ? p.tags
        : resolveTags(
            {
              source: p.source,
              session_id: p.session_id ?? null,
              cwd: p.cwd ?? null,
              model: p.model ?? null,
              project: p.project ?? null,
            },
            getSessionTags(db, p.source, p.session_id ?? null),
          );

    const n = insertUsageEvents(db, [
      {
        ts: p.ts ?? nowIso(),
        source: p.source,
        lane: null,
        agent: p.agent ?? null,
        model: p.model ?? null,
        session_id: p.session_id ?? null,
        project: p.project ?? null,
        input_tokens: p.input_tokens ?? 0,
        output_tokens: p.output_tokens ?? 0,
        cache_read_tokens: p.cache_read_tokens ?? 0,
        cache_write_tokens: p.cache_write_tokens ?? 0,
        reasoning_tokens: p.reasoning_tokens ?? 0,
        thinking_chars: p.thinking_chars ?? null,
        thinking_turns: p.thinking_turns ?? null,
        requested_effort: p.requested_effort ?? null,
        cost_usd_reported: p.cost_usd_reported ?? null,
        work_ref: p.work_ref ?? null,
        raw_ref: p.raw_ref ?? p.cwd ?? null,
        cwd: p.cwd ?? null,
        dedup_key: p.dedup_key,
        tags,
      },
    ]);
    return { ok: n === 1 ? "inserted" : "duplicate" } as const;
  });
}

export function pushWork(params: unknown): PushResult {
  const parsed = workSchema.safeParse(params);
  if (!parsed.success) return { errors: zodErrors(parsed.error) };
  const p = parsed.data;

  const diff =
    p.diff_stats ??
    p.diff ??
    (p.files_changed !== undefined || p.insertions !== undefined || p.deletions !== undefined
      ? { files_changed: p.files_changed, insertions: p.insertions, deletions: p.deletions }
      : null);

  // Explicit points win; else the resolver over body/label/diff; nothing
  // resolvable → a 0-SP deliverable record (points null).
  let points: number | null = null;
  let method: PointsMethod | null = null;
  if (typeof p.points === "number") {
    points = p.points;
    method = p.points_method ?? "explicit";
  } else {
    const resolved = resolvePoints({ body: p.body, label: p.label, diff });
    if (resolved) {
      points = resolved.points;
      method = resolved.method;
    }
  }

  const tags = p.tags && p.tags.length > 0 ? p.tags : [p.source];

  withStore((db) => {
    upsertWorkUnit(db, {
      source: p.source,
      project: p.project ?? null,
      ref: p.ref,
      title: p.title ?? null,
      points,
      points_method: method,
      started_at: p.started_at ?? null,
      delivered_at: p.delivered_at ?? nowIso(),
      diff_stats_json: diff ? JSON.stringify(diff) : null,
      tags,
    });
  });

  return { ok: "upserted" };
}

export function pushTags(params: unknown): PushResult {
  const parsed = tagsSchema.safeParse(params);
  if (!parsed.success) return { errors: zodErrors(parsed.error) };
  const p = parsed.data;

  withStore((db) => {
    upsertSessionTags(db, p.source, p.session_id, p.tags, p.ts);
  });
  return { ok: "registered" };
}
