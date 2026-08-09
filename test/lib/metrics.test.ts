import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  burnState,
  byModel,
  bySource,
  byTag,
  coverage,
  dailySeries,
  distinctTags,
  fleetSummary,
  spendByAgent,
  billableEraStart,
  cacheEconomics,
} from "@/lib/metrics";
import {
  insertEventTags,
  insertUsageEvents,
  upsertModelRate,
  upsertWorkUnit,
  withStore,
} from "@/lib/store";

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
      (db.prepare("SELECT id FROM usage_events WHERE dedup_key = ?").get(dedup) as { id: number })
        .id;
    insertEventTags(db, id("u1"), ["skeleton-crew", "billfold"]);
    insertEventTags(db, id("u2"), ["interactive"]);

    const w1 = (
      db.prepare("SELECT id FROM work_units WHERE ref = 'bf1-auto'").get() as { id: number }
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
    expect(fleetSummary("all", null, dbPath).cache_hit_ratio).toBeCloseTo(0.4, 3);
  });

  it("windowing excludes out-of-window usage", () => {
    expect(fleetSummary(3650, null, dbPath).tokens_total).toBeGreaterThanOrEqual(3_500_000);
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
      const u2 = (db.prepare("SELECT id FROM usage_events WHERE dedup_key='u2'").get() as {
        id: number;
      }).id;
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
    expect(models.get("claude-opus-4-8")?.cost_per_sp).toBeCloseTo(30.5 / ((5 * 6) / 7), 2);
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

  it("distinctTags lists the vocabulary", () => {
    tagFixtures();
    expect(distinctTags(dbPath)).toEqual(["billfold", "interactive", "skeleton-crew"]);
  });
});

describe("dailySeries", () => {
  it("aggregates per day with billable/cached split and trailing ratios", () => {
    const rows = dailySeries("all", null, dbPath);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.date).toBe("2026-07-01");
    expect(row.tokens).toBe(3_500_000);
    expect(row.cost).toBeCloseTo(32.5, 3);
    expect(row.sp).toBe(5);
    expect(row.billable).toBe(2_500_000);
    expect(row.cached).toBe(1_000_000);
    expect(row.tokens_per_sp).toBe(700_000);
    expect(row.cost_per_sp).toBeCloseTo(6.5, 3);
  });

  it("zero-fills gaps; trailing window carries SP forward", () => {
    withStore((db) => {
      insertUsageEvents(db, [
        {
          ts: "2026-07-04T00:00:00Z",
          source: "skeleton-crew",
          lane: "pipeline",
          agent: "claude-code",
          model: "claude-opus-4-8",
          session_id: "s3",
          project: "billfold",
          input_tokens: 0,
          output_tokens: 1_000_000,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: null,
          work_ref: null,
          raw_ref: null,
          dedup_key: "u3",
        },
      ]);
    }, dbPath);

    const rows = dailySeries("all", null, dbPath);
    expect(rows.map((r) => r.date)).toEqual([
      "2026-07-01",
      "2026-07-02",
      "2026-07-03",
      "2026-07-04",
    ]);

    const gap = rows[1];
    expect([gap.tokens, gap.sp, gap.billable]).toEqual([0, 0, 0]);
    expect(gap.tokens_per_sp).toBe(700_000);

    const last = rows[3];
    expect(last.tokens_per_sp).toBe(900_000);
  });

  it("no SP in trailing window → null ratios", () => {
    withStore((db) => db.exec("DELETE FROM work_units"), dbPath);
    const [row] = dailySeries("all", null, dbPath);
    expect(row.sp).toBe(0);
    expect(row.tokens_per_sp).toBeNull();
    expect(row.cost_per_sp).toBeNull();
  });

  it("buckets by LOCAL calendar day, not UTC", () => {
    // Suite runs in TZ=UTC, so drive the assertion through SQLite's own
    // conversion: whatever local day the engine assigns is the day the
    // series must use. In UTC that is the UTC day; in PDT an event at
    // 02:00Z lands on the previous day's bar.
    withStore((db) => {
      db.exec("DELETE FROM usage_events");
      insertUsageEvents(db, [
        {
          ts: "2026-07-02T02:00:00Z",
          source: "claude",
          lane: "interactive",
          agent: "claude-code",
          model: "claude-opus-4-8",
          session_id: "s-tz",
          project: "billfold",
          input_tokens: 1_000_000,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: null,
          work_ref: null,
          raw_ref: null,
          dedup_key: "u-tz",
        },
      ]);
    }, dbPath);

    const expected = withStore(
      (db) =>
        (
          db
            .prepare("SELECT substr(datetime(ts,'localtime'),1,10) AS d FROM usage_events")
            .get() as { d: string }
        ).d,
      dbPath,
    );
    const rows = dailySeries("all", null, dbPath).filter((r) => r.tokens > 0);
    expect(rows.map((r) => r.date)).toEqual([expected]);
  });

  it("the chart reproduces the KPI: Σ daily tokens === fleetSummary tokens", () => {
    // A windowed cutoff is an INSTANT while the day range is calendar days —
    // events in the gap passed the SQL filter but had no bar to land on.
    const days = 30;
    const mk = (isoDay: string, n: number, key: string) => ({
      ts: `${isoDay}T12:00:00Z`,
      source: "claude",
      lane: "interactive",
      agent: "claude-code",
      model: "claude-opus-4-8",
      session_id: "s-w",
      project: "billfold",
      input_tokens: n,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      cost_usd_reported: null,
      work_ref: null,
      raw_ref: null,
      dedup_key: key,
    });
    const dayAgo = (n: number): string => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - n);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };

    withStore((db) => {
      db.exec("DELETE FROM usage_events");
      insertUsageEvents(db, [
        mk(dayAgo(0), 1_000, "w-today"),
        mk(dayAgo(15), 2_000, "w-mid"),
        // The boundary day: inside the instant-cutoff, on the first bar.
        mk(dayAgo(days - 1), 4_000, "w-edge"),
        // Genuinely outside the window — must appear in neither.
        mk(dayAgo(days + 3), 8_000, "w-out"),
      ]);
    }, dbPath);

    const kpi = fleetSummary(days, null, dbPath);
    const series = dailySeries(days, null, dbPath);
    expect(series).toHaveLength(days);
    expect(series.reduce((s, r) => s + r.tokens, 0)).toBe(kpi.tokens_total);
    expect(kpi.tokens_total).toBe(7_000);
  });

  it("trailing-7 ratios are real 7-day windows from the first row (no ramp)", () => {
    const dayAgo = (n: number): string => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - n);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };

    withStore((db) => {
      db.exec("DELETE FROM usage_events");
      db.exec("DELETE FROM work_units");
      // 10 days of identical usage + delivery, ending today. Every trailing-7
      // point must read the same — the first rows must reach BACK past the
      // window edge for their history instead of averaging a short window.
      for (let i = 0; i < 10; i++) {
        insertUsageEvents(db, [
          {
            ts: `${dayAgo(i)}T12:00:00Z`,
            source: "claude",
            lane: "interactive",
            agent: "claude-code",
            model: "claude-opus-4-8",
            session_id: `s-r${i}`,
            project: "billfold",
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            cost_usd_reported: null,
            work_ref: null,
            raw_ref: null,
            dedup_key: `r${i}`,
          },
        ]);
        upsertWorkUnit(db, {
          source: "git",
          project: "billfold",
          ref: `r${i}`,
          points: 1,
          points_method: "estimated",
          delivered_at: `${dayAgo(i)}T13:00:00Z`,
        });
      }
    }, dbPath);

    const rows = dailySeries(4, null, dbPath);
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.tokens_per_sp)).toEqual([1_000_000, 1_000_000, 1_000_000, 1_000_000]);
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
    expect(models.reduce((t, m) => t + m.cost_usd, 0)).toBeCloseTo(s.cost_usd, 2);

    // Daily cost stays real.
    const day = dailySeries("all", null, dbPath).find((d) => d.date === "2026-07-01");
    expect(day?.cost).toBeCloseTo(32.5, 2);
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
    expect(fleetSummary("all", null, dbPath).cost_usd).toBeCloseTo(305 + 2 + 5, 3);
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

describe("coverage", () => {
  it("reports the live adapters (crew scanner retired — git-only deliveries)", () => {
    const cov = new Map(coverage(dbPath).map((r) => [r.source, r]));
    expect([...cov.keys()].sort()).toEqual([
      "agent-events",
      "claude",
      "codex",
      "git",
      "litellm",
      "lmstudio",
    ]);
  });
});

describe("burnState", () => {
  const day = 86_400_000;
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

  function seed(
    db: Parameters<Parameters<typeof withStore>[0]>[0],
    rows: { msAgo: number; tokens: number }[],
    units: { msAgo: number; points: number }[],
  ) {
    insertUsageEvents(
      db,
      rows.map((r, i) => ({
        dedup_key: `bs-${i}-${r.msAgo}`,
        source: "claude",
        model: "m",
        ts: iso(r.msAgo),
        output_tokens: r.tokens,
      })),
    );
    for (const [i, u] of units.entries()) {
      upsertWorkUnit(db, {
        source: "git",
        ref: `bs@${i}${u.msAgo}`,
        project: "p",
        points: u.points,
        points_method: "explicit",
        delivered_at: iso(u.msAgo),
      });
    }
  }

  it("no telemetry in the last week reads no_data", () => {
    const t = tmpDir("burn-empty");
    const db = path.join(t.dir, "s.db");
    withStore((s) => seed(s, [{ msAgo: 20 * day, tokens: 100 }], []), db);
    expect(burnState(db)).toBe("no_data");
    t.cleanup();
  });

  it("tokens per SP trending down reads improving", () => {
    const t = tmpDir("burn-improving");
    const db = path.join(t.dir, "s.db");
    withStore((s) =>
      seed(
        s,
        [
          { msAgo: 10 * day, tokens: 10_000 },
          { msAgo: 2 * day, tokens: 5_000 },
        ],
        [
          { msAgo: 10 * day, points: 5 },
          { msAgo: 2 * day, points: 5 },
        ],
      ),
    db);
    expect(burnState(db)).toBe("improving");
    t.cleanup();
  });

  it("tokens per SP trending up reads elevated", () => {
    const t = tmpDir("burn-elevated");
    const db = path.join(t.dir, "s.db");
    withStore((s) =>
      seed(
        s,
        [
          { msAgo: 10 * day, tokens: 5_000 },
          { msAgo: 2 * day, tokens: 10_000 },
        ],
        [
          { msAgo: 10 * day, points: 5 },
          { msAgo: 2 * day, points: 5 },
        ],
      ),
    db);
    expect(burnState(db)).toBe("elevated");
    t.cleanup();
  });

  it("stable ratio or no deliverable signal reads nominal", () => {
    const t = tmpDir("burn-nominal");
    const db = path.join(t.dir, "s.db");
    withStore((s) =>
      seed(
        s,
        [
          { msAgo: 10 * day, tokens: 10_000 },
          { msAgo: 2 * day, tokens: 10_500 },
        ],
        [
          { msAgo: 10 * day, points: 5 },
          { msAgo: 2 * day, points: 5 },
        ],
      ),
    db);
    expect(burnState(db)).toBe("nominal");
    // burn without deliveries in either window: not enough for a trend
    const t2 = tmpDir("burn-nosp");
    const db2 = path.join(t2.dir, "s.db");
    withStore((s) => seed(s, [{ msAgo: 2 * day, tokens: 1_000 }], []), db2);
    expect(burnState(db2)).toBe("nominal");
    t.cleanup();
    t2.cleanup();
  });
});

describe("cache economics", () => {
  it("splits write spend by TTL and values reads against the input rate", () => {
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
          ts: "2026-07-01T04:00:00Z",
          source: "claude",
          agent: "claude-code",
          model: "claude-opus-4-8",
          cache_read_tokens: 2_000_000,
          cache_write_tokens: 1_000_000,
          cache_write_1h_tokens: 400_000,
          dedup_key: "cache-1",
        },
      ]);
    }, dbPath);

    const c = cacheEconomics("all", null, dbPath);
    // 600k 5-minute writes at 6.25 + 400k 1-hour writes at 10
    expect(c.write_5m_usd).toBeCloseTo(3.75, 2);
    expect(c.write_1h_usd).toBeCloseTo(4.0, 2);
    // 3M reads across the fixture (1M seeded + 2M here) cost 0.5/M, where
    // fresh input would have cost 5/M
    expect(c.read_usd).toBeCloseTo(1.5, 2);
    expect(c.saved_usd).toBeCloseTo(13.5, 2);
  });
});

describe("billable era start", () => {
  const ev = (day: string, key: string, agent = "claude-code") => ({
    ts: `${day}T12:00:00Z`,
    source: "claude",
    agent,
    model: "claude-opus-4-8",
    input_tokens: 1_000,
    dedup_key: key,
  });

  it("ignores an isolated early day separated by a long silence", () => {
    withStore((db) => {
      db.exec("DELETE FROM usage_events");
      insertUsageEvents(db, [
        ev("2026-03-14", "era-stray"), // one day, then 39 days of nothing
        ev("2026-04-22", "era-a"),
        ev("2026-04-23", "era-b"),
        ev("2026-04-24", "era-c"),
      ]);
    }, dbPath);
    expect(billableEraStart(dbPath)).toBe("2026-04-22");
  });

  it("treats short gaps (weekends) as the same era", () => {
    withStore((db) => {
      db.exec("DELETE FROM usage_events");
      insertUsageEvents(db, [
        ev("2026-04-01", "w-a"),
        ev("2026-04-05", "w-b"), // 4-day gap — still one era
        ev("2026-04-06", "w-c"),
      ]);
    }, dbPath);
    expect(billableEraStart(dbPath)).toBe("2026-04-01");
  });

  it("ignores LOCAL-agent usage entirely — it costs nothing", () => {
    withStore((db) => {
      db.exec("DELETE FROM usage_events");
      insertUsageEvents(db, [
        ev("2026-02-18", "loc-a", "lmstudio"),
        ev("2026-02-19", "loc-b", "lmstudio"),
        ev("2026-04-22", "bill-a"),
      ]);
    }, dbPath);
    expect(billableEraStart(dbPath)).toBe("2026-04-22");
  });

  it("is null when nothing billable was ever recorded", () => {
    withStore((db) => {
      db.exec("DELETE FROM usage_events");
      insertUsageEvents(db, [ev("2026-02-18", "only-local", "lmstudio")]);
    }, dbPath);
    expect(billableEraStart(dbPath)).toBeNull();
  });
});

describe("spendByAgent", () => {
  it("lists real spend per agent (shadow excluded)", () => {
    const by = spendByAgent("all", dbPath);
    // Seeded fixture: claude-code priced 30.5, gemini reported 2.0.
    expect(by.get("claude-code")).toBeCloseTo(30.5, 2);
    expect(by.get("gemini")).toBeCloseTo(2.0, 2);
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
