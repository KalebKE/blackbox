import { byModel, bySource, byTag, fleetSummary } from "@/lib/metrics";
import {
  insertEventTags,
  insertUsageEvents,
  upsertModelRate,
  upsertWorkUnit,
  withStore,
} from "@/lib/store";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../helpers/tmp";

let tmp: { dir: string; cleanup: () => void };
let dbPath: string;

beforeEach(() => {
  tmp = tmpDir("metrics");
  dbPath = path.join(tmp.dir, "store.db");
  seed();
});

afterEach(() => tmp.cleanup());

function seed(): void {
  withStore((db) => {
    upsertModelRate(db, {
      model: "opus",
      input_per_m: 5,
      output_per_m: 25,
      cache_read_per_m: 0.5,
      cache_write_per_m: 6.25,
      effective_date: "2026-06-09",
      source: "pricing.yaml",
    });

    insertUsageEvents(db, [
      {
        ts: "2026-07-01T00:00:00Z",
        source: "skeleton-crew",
        lane: "pipeline",
        agent: "claude-code",
        model: "claude-opus-4-8",
        session_id: "s1",
        project: "billfold",
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cache_read_tokens: 1_000_000,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        cost_usd_reported: null,
        work_ref: "bf1-auto",
        raw_ref: "/x",
        dedup_key: "u1",
      },
      {
        ts: "2026-07-01T01:00:00Z",
        source: "litellm",
        lane: "interactive",
        agent: "gemini",
        model: "gemini-x",
        session_id: "s2",
        project: "web",
        input_tokens: 500_000,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        cost_usd_reported: 2.0,
        work_ref: null,
        raw_ref: null,
        dedup_key: "u2",
      },
    ]);

    upsertWorkUnit(db, {
      source: "skeleton-crew",
      project: "billfold",
      ref: "bf1-auto",
      title: "t",
      points: 5,
      points_method: "label",
      delivered_at: "2026-07-01T02:00:00Z",
    });
  }, dbPath);
}

function tagFixtures(): void {
  withStore((db) => {
    const id = (dedup: string) =>
      (
        db
          .prepare("SELECT id FROM usage_events WHERE dedup_key = ?")
          .get(dedup) as { id: number }
      ).id;
    insertEventTags(db, id("u1"), ["skeleton-crew", "billfold"]);
    insertEventTags(db, id("u2"), ["interactive"]);

    const w1 = (
      db.prepare("SELECT id FROM work_units WHERE ref = 'bf1-auto'").get() as {
        id: number;
      }
    ).id;
    const stmt = db.prepare(
      "INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag) VALUES (?,?)",
    );
    stmt.run(w1, "skeleton-crew");
    stmt.run(w1, "billfold");
  }, dbPath);
}

describe("fleetSummary", () => {
  it("is waste-inclusive and honors reported-cost precedence", () => {
    const s = fleetSummary("all", null, dbPath);
    expect(s.tokens_total).toBe(3_500_000);
    expect(s.sp_delivered).toBe(5);
    // pipeline priced: 5 + 25 + 0.5 = 30.5; interactive reported 2.0 ⇒ 32.5
    expect(s.cost_usd).toBeCloseTo(32.5, 3);
    expect(s.cost_per_sp).toBeCloseTo(6.5, 3);
    expect(s.tokens_per_sp).toBe(700_000);
  });

  it("computes cache hit from input + cache_read", () => {
    expect(fleetSummary("all", null, dbPath).cache_hit_ratio).toBeCloseTo(
      0.4,
      3,
    );
  });

  it("windowing excludes out-of-window usage", () => {
    expect(
      fleetSummary(3650, null, dbPath).tokens_total,
    ).toBeGreaterThanOrEqual(3_500_000);
    expect(fleetSummary(1, null, dbPath).tokens_total).toBe(0);
  });

  it("tag-scoped summary scopes tokens and SP", () => {
    tagFixtures();
    const s = fleetSummary("all", "skeleton-crew", dbPath);
    expect(s.tokens_total).toBe(3_000_000);
    expect(s.sp_delivered).toBe(5);
    expect(s.tokens_per_sp).toBe(600_000);

    const interactive = fleetSummary("all", "interactive", dbPath);
    expect(interactive.tokens_total).toBe(500_000);
    expect(interactive.sp_delivered).toBe(0);
  });
});

describe("breakdowns", () => {
  it("byTag: multi-tagged events count under each tag, with SP", () => {
    tagFixtures();
    const tags = new Map(byTag("all", dbPath).map((r) => [r.key, r]));
    expect(tags.get("skeleton-crew")?.tokens).toBe(3_000_000);
    expect(tags.get("billfold")?.tokens).toBe(3_000_000);
    expect(tags.get("interactive")?.tokens).toBe(500_000);
    expect(tags.get("skeleton-crew")?.sp).toBe(5);
    expect(tags.get("billfold")?.sp).toBe(5);
    expect(tags.get("interactive")?.sp).toBe(0);

    const total = [...tags.values()].reduce((s, r) => s + r.tokens, 0);
    expect(total).toBe(6_500_000);
  });

  it("bySource: SP by work-unit source, not harness", () => {
    const sources = new Map(bySource("all", dbPath).map((r) => [r.key, r]));
    expect(sources.get("skeleton-crew")?.sp).toBe(5);
    expect(sources.get("litellm")?.sp).toBe(0);
  });

  it("SP-only groups get zero-token rows (git delivers without burning under its name)", () => {
    withStore((db) => {
      upsertWorkUnit(db, {
        source: "git",
        project: "blackbox",
        ref: "blackbox@abc123",
        points: 3,
        points_method: "estimated",
        delivered_at: "2026-07-01T03:00:00Z",
        tags: ["blackbox"],
      });
    }, dbPath);

    const git = bySource("all", dbPath).find((r) => r.key === "git");
    expect(git).toMatchObject({ tokens: 0, cost_usd: 0, sp: 3 });

    const tag = byTag("all", dbPath).find((r) => r.key === "blackbox");
    expect(tag).toMatchObject({ tokens: 0, sp: 3 });
  });

  it("byModel: SP splits across models by token share within delivery segments", () => {
    // Tag both events with the repo tag 'billfold' and add a second model's
    // usage in the same segment: opus 3M tokens vs gemini 500k → 5 SP splits
    // 6:1.
    tagFixtures();
    withStore((db) => {
      const u2 = (
        db
          .prepare("SELECT id FROM usage_events WHERE dedup_key='u2'")
          .get() as {
          id: number;
        }
      ).id;
      insertEventTags(db, u2, ["billfold"]);
      upsertWorkUnit(db, {
        source: "git",
        project: "billfold",
        ref: "billfold@abc",
        points: 5,
        points_method: "estimated",
        delivered_at: "2026-07-01T02:00:00Z", // after both events
        tags: ["billfold"],
      });
      db.exec("DELETE FROM work_units WHERE ref = 'bf1-auto'"); // keep one unit
    }, dbPath);

    const models = new Map(byModel("all", dbPath).map((r) => [r.key, r]));
    // opus: 3M of 3.5M tagged tokens → 5 * 6/7; gemini: 5 * 1/7.
    expect(models.get("claude-opus-4-8")?.sp).toBeCloseTo((5 * 6) / 7, 3);
    expect(models.get("gemini-x")?.sp).toBeCloseTo(5 / 7, 3);
    expect(models.get("claude-opus-4-8")?.cost_per_sp).toBeCloseTo(
      30.5 / ((5 * 6) / 7),
      2,
    );
  });

  it("byModel: segments without tagged usage leave SP unattributed", () => {
    withStore((db) => {
      upsertWorkUnit(db, {
        source: "git",
        project: "lonely-repo",
        ref: "lonely-repo@abc",
        points: 3,
        points_method: "estimated",
        delivered_at: "2026-07-01T05:00:00Z",
        tags: ["lonely-repo"],
      });
    }, dbPath);

    const spSum = byModel("all", dbPath).reduce((s, m) => s + m.sp, 0);
    expect(spSum).toBe(0); // no events carry the lonely-repo tag
  });
});

describe("shadow pricing (local would-cost)", () => {
  it("prices local-agent usage at market rates but excludes it from real spend", () => {
    withStore((db) => {
      upsertModelRate(db, {
        model: "gemma-4",
        input_per_m: 0.12,
        output_per_m: 0.36,
        cache_read_per_m: 0.12,
        cache_write_per_m: 0.12,
      });
      insertUsageEvents(db, [
        {
          ts: "2026-07-01T03:00:00Z",
          source: "lmstudio",
          agent: "lmstudio",
          model: "gemma-4-31b-it",
          input_tokens: 10_000_000,
          output_tokens: 1_000_000,
          dedup_key: "lm1",
          tags: ["lmstudio"],
        },
      ]);
    }, dbPath);

    const s = fleetSummary("all", null, dbPath);
    // Real spend unchanged (32.5); shadow = 10M*0.12/M + 1M*0.36/M = 1.56
    expect(s.cost_usd).toBeCloseTo(32.5, 2);
    expect(s.shadow_cost_usd).toBeCloseTo(1.56, 2);
    expect(s.cost_per_sp).toBeCloseTo(6.5, 2); // real only

    // Per-tag row carries the would-cost in its OWN column — `cost_usd` is
    // real spend on every row, so the column reconciles with the KPI instead
    // of showing dollars nobody paid.
    const lm = byTag("all", dbPath).find((t) => t.key === "lmstudio");
    expect(lm?.cost_usd).toBeCloseTo(0, 2);
    expect(lm?.shadow_usd).toBeCloseTo(1.56, 2);

    // Same basis per model, and the column sums back to the KPI.
    const models = byModel("all", dbPath);
    const gemma = models.find((m) => m.key === "gemma-4-31b-it");
    expect(gemma?.cost_usd).toBeCloseTo(0, 2);
    expect(gemma?.shadow_usd).toBeCloseTo(1.56, 2);
    expect(models.reduce((t, m) => t + m.cost_usd, 0)).toBeCloseTo(
      s.cost_usd,
      2,
    );
  });
});

describe("denominators", () => {
  it("all-time SP counts only DELIVERED work units", () => {
    withStore((db) => {
      upsertWorkUnit(db, {
        source: "git",
        project: "billfold",
        ref: "wip-not-shipped",
        points: 99,
        points_method: "estimated",
        delivered_at: null,
      });
    }, dbPath);
    // The seeded fixture delivers 5 SP; the in-flight unit must not inflate
    // the denominator (dailySp already filters it, so the two disagreed).
    expect(fleetSummary("all", null, dbPath).sp_delivered).toBe(5);
  });

  it("spend/day divides by days actually covered, not the nominal window", () => {
    // The fixture holds ONE day of history. Asking for 30 days must not
    // divide by 30 and report 1/30th of the real daily burn.
    const s = fleetSummary(30, null, dbPath);
    expect(s.spend_per_day).toBeCloseTo(s.cost_usd, 2);
  });

  it("all-time day span covers usage that predates the first delivery", () => {
    withStore((db) => {
      insertUsageEvents(db, [
        {
          ts: "2026-06-01T12:00:00Z",
          source: "claude",
          agent: "claude-code",
          model: "claude-opus-4-8",
          input_tokens: 1_000,
          dedup_key: "pre-delivery",
        },
      ]);
    }, dbPath);
    // Usage spans 2026-06-01 → 2026-07-01 (31 days) even though the only
    // delivery is a single day. Dividing by 1 inflated spend/day 31x.
    const s = fleetSummary("all", null, dbPath);
    expect(s.spend_per_day).toBeCloseTo(round2(s.cost_usd / 31), 2);
  });
});

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

describe("dated rates", () => {
  // The seeded fixture has one `opus` row effective 2026-06-09 and a priced
  // pipeline event on 2026-07-01 (5 + 25 + 0.5 = 30.5) plus a reported-cost
  // interactive event (2.0). Adding a LATER epoch must not touch either.
  it("leaves earlier usage at the rate that was in force", () => {
    withStore((db) => {
      upsertModelRate(db, {
        model: "opus",
        input_per_m: 50,
        output_per_m: 250,
        cache_read_per_m: 5,
        cache_write_per_m: 62.5,
        effective_date: "2026-08-01",
        source: "litellm",
      });
    }, dbPath);
    // 2026-07-01 usage still prices at the 2026-06-09 rate
    expect(fleetSummary("all", null, dbPath).cost_usd).toBeCloseTo(32.5, 3);
  });

  it("prices usage after a rate change at the new rate", () => {
    withStore((db) => {
      upsertModelRate(db, {
        model: "opus",
        input_per_m: 50,
        output_per_m: 250,
        cache_read_per_m: 5,
        cache_write_per_m: 62.5,
        effective_date: "2026-06-20",
        source: "litellm",
      });
    }, dbPath);
    // same 2026-07-01 event, now 10x: 50 + 250 + 5 = 305, plus reported 2.0
    expect(fleetSummary("all", null, dbPath).cost_usd).toBeCloseTo(307, 3);
  });

  it("prices NULL-ts rows at the OLDEST epoch, not the newest", () => {
    withStore((db) => {
      upsertModelRate(db, {
        model: "opus",
        input_per_m: 50,
        output_per_m: 250,
        cache_read_per_m: 5,
        cache_write_per_m: 62.5,
        effective_date: "2026-06-20",
        source: "litellm",
      });
      insertUsageEvents(db, [
        {
          ts: null,
          source: "claude",
          lane: "interactive",
          agent: "claude-code",
          model: "claude-opus-4-8",
          session_id: "s-null-ts",
          project: "billfold",
          input_tokens: 1_000_000,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: null,
          work_ref: null,
          raw_ref: null,
          dedup_key: "null-ts",
        },
      ]);
    }, dbPath);
    // u1 (2026-07-01) reprices at the 06-20 epoch: 50 + 250 + 5 = 305.
    // The undated 1M-input row gets the oldest epoch's rate ($5/M → $5),
    // matching inForce's oldest-row fallback — NOT the newest ($50/M).
    expect(fleetSummary("all", null, dbPath).cost_usd).toBeCloseTo(
      305 + 2 + 5,
      3,
    );
  });

  it("bills 1h cache writes at the 1h rate", () => {
    withStore((db) => {
      upsertModelRate(db, {
        model: "opus",
        input_per_m: 5,
        output_per_m: 25,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
        cache_write_1h_per_m: 10,
        effective_date: "2026-06-09",
        source: "litellm",
      });
      insertUsageEvents(db, [
        {
          ts: "2026-07-02T00:00:00Z",
          source: "skeleton-crew",
          lane: "pipeline",
          agent: "claude-code",
          model: "claude-opus-5",
          session_id: "s-1h",
          project: "billfold",
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 1_000_000,
          cache_write_1h_tokens: 1_000_000,
          reasoning_tokens: 0,
          cost_usd_reported: null,
          work_ref: null,
          raw_ref: null,
          dedup_key: "opus5-1h-write",
        },
      ]);
    }, dbPath);
    // baseline 32.5 + 1M all-1h writes at $10/M (not $6.25)
    expect(fleetSummary("all", null, dbPath).cost_usd).toBeCloseTo(42.5, 3);
  });
});

describe("zero-rate warning", () => {
  it("stays quiet for a model whose cost came from reported dollars", () => {
    // Measured live: glm-4.7 has no rate row but 152 rows of positive
    // litellm-reported cost, and the scan warned "priced at $0" on every
    // pass — for a model correctly costed at $0.92.
    const t = tmpDir("zero-warn");
    const p = path.join(t.dir, "store.db");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    withStore((db) => {
      insertUsageEvents(db, [
        {
          ts: "2026-08-08T10:00:00Z",
          source: "litellm",
          lane: null,
          agent: "litellm",
          model: "some-unpriced-model",
          session_id: "s1",
          project: null,
          input_tokens: 1000,
          output_tokens: 1000,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: 0.92, // the proxy priced it; we did not have to
          work_ref: null,
          raw_ref: null,
          dedup_key: "zw1",
        },
      ]);
    }, p);
    byModel("all", p);
    const said = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(said).not.toContain("some-unpriced-model");
    warn.mockRestore();
    t.cleanup();
  });
});

describe("reported-$0 distrust", () => {
  it("prices reported-$0 rows with token volume from rates instead of trusting the zero", () => {
    // litellm reports cost 0.0 for models absent from ITS price DB — that is
    // "unknown", not "free". Seen live: 572 glm-5.2 events, 53M tokens, $0.
    withStore((db) => {
      upsertModelRate(db, {
        model: "glm-5.2",
        input_per_m: 1.4,
        output_per_m: 4.4,
        cache_read_per_m: 0.26,
        cache_write_per_m: 1.4,
        effective_date: "1970-01-01",
        source: "pricing.yaml@test",
      });
      insertUsageEvents(db, [
        {
          ts: "2026-07-01T02:00:00Z",
          source: "litellm",
          lane: "interactive",
          agent: "litellm",
          model: "glm-5.2",
          session_id: "s9",
          project: "web",
          input_tokens: 1_000_000,
          output_tokens: 1_000_000,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: 0, // the lie under test
          work_ref: null,
          raw_ref: "/x",
          dedup_key: "z1",
        },
      ]);
    }, dbPath);
    const rows = byModel("all", dbPath) as { key: string; cost_usd: number }[];
    const glm = rows.find((r) => r.key === "glm-5.2")!;
    expect(glm.cost_usd).toBeCloseTo(5.8, 1); // 1M in @1.40 + 1M out @4.40
  });

  it("still trusts positive reported costs verbatim", () => {
    const rows = byModel("all", dbPath) as { key: string; cost_usd: number }[];
    const gem = rows.find((r) => r.key === "gemini-x");
    expect(gem?.cost_usd).toBeCloseTo(2.0, 2); // seeded reported 2.0
  });
});
