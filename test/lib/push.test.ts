import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { pushTags, pushUsage, pushWork } from "@/lib/push";
import { getSessionTags, withStore } from "@/lib/store";
import { clearCache } from "@/lib/tags";

let tmp: { dir: string; cleanup: () => void };

beforeEach(() => {
  tmp = tmpDir("push");
  process.env.BLACKBOX_STORE_DB = path.join(tmp.dir, "store.db");
  clearCache();
});

afterEach(() => {
  delete process.env.BLACKBOX_STORE_DB;
  tmp.cleanup();
  clearCache();
});

describe("pushUsage", () => {
  it("inserts with inline tags; duplicate dedup_key reports duplicate", () => {
    const params = {
      dedup_key: "lmstudio:1",
      source: "lmstudio",
      model: "qwen3",
      input_tokens: 1200,
      output_tokens: 800,
      cost_usd_reported: 0,
      tags: ["lmstudio", "spike"],
    };
    expect(pushUsage(params)).toEqual({ ok: "inserted" });
    expect(pushUsage(params)).toEqual({ ok: "duplicate" });

    withStore((db) => {
      const tags = (
        db.prepare("SELECT tag FROM usage_event_tags ORDER BY tag").all() as { tag: string }[]
      ).map((t) => t.tag);
      expect(tags).toEqual(["lmstudio", "spike"]);
    });
  });

  it("without inline tags resolves via defaults (source name for no-cwd)", () => {
    pushUsage({ dedup_key: "g:1", source: "gastown", input_tokens: 10 });
    withStore((db) => {
      const tags = (db.prepare("SELECT tag FROM usage_event_tags").all() as { tag: string }[]).map(
        (t) => t.tag,
      );
      expect(tags).toEqual(["gastown"]);
    });
  });

  it("missing required fields → per-field errors", () => {
    const result = pushUsage({ source: "x" });
    expect("errors" in result && result.errors.dedup_key).toBeTruthy();
    const result2 = pushUsage({ dedup_key: "d", source: "x", input_tokens: -5 });
    expect("errors" in result2 && result2.errors.input_tokens).toBeTruthy();
  });

  it("accepts v3 telemetry fields", () => {
    pushUsage({
      dedup_key: "v3:1",
      source: "custom",
      output_tokens: 100,
      reasoning_tokens: 40,
      requested_effort: "high",
    });
    withStore((db) => {
      const row = db
        .prepare("SELECT reasoning_tokens AS r, requested_effort AS e FROM usage_events")
        .get() as { r: number; e: string };
      expect(row).toEqual({ r: 40, e: "high" });
    });
  });
});

describe("pushWork", () => {
  it("upserts on (source, ref); explicit points win; resolver fallback", () => {
    expect(pushWork({ source: "gastown", ref: "gt-42", points: 5 })).toEqual({ ok: "upserted" });
    expect(
      pushWork({ source: "gastown", ref: "gt-43", label: "medium", tags: ["gastown"] }),
    ).toEqual({ ok: "upserted" });
    expect(
      pushWork({ source: "gastown", ref: "gt-44", files_changed: 3, insertions: 120, deletions: 20 }),
    ).toEqual({ ok: "upserted" });

    withStore((db) => {
      const rows = db
        .prepare("SELECT ref, points, points_method AS m FROM work_units ORDER BY ref")
        .all() as { ref: string; points: number; m: string }[];
      expect(rows).toEqual([
        { ref: "gt-42", points: 5, m: "explicit" },
        { ref: "gt-43", points: 3, m: "label" },
        { ref: "gt-44", points: 2, m: "estimated" },
      ]);
    });
  });

  it("validates required fields", () => {
    const r = pushWork({ source: "gastown" });
    expect("errors" in r && r.errors.ref).toBeTruthy();
  });
});

describe("pushTags", () => {
  it("registers session tags; validates non-empty list", () => {
    expect(pushTags({ source: "claude", session_id: "s9", tags: ["oncall"] })).toEqual({
      ok: "registered",
    });
    withStore((db) => {
      expect(getSessionTags(db, "claude", "s9")).toEqual(["oncall"]);
    });

    const bad = pushTags({ source: "claude", session_id: "s9", tags: [] });
    expect("errors" in bad && bad.errors.tags).toBeTruthy();
  });
});
