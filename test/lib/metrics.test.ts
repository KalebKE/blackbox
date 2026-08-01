import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

    // Per-tag row SHOWS the would-cost.
    const lm = byTag("all", dbPath).find((t) => t.key === "lmstudio");
    expect(lm?.cost_usd).toBeCloseTo(1.56, 2);

    // Daily cost stays real.
    const day = dailySeries("all", null, dbPath).find((d) => d.date === "2026-07-01");
    expect(day?.cost).toBeCloseTo(32.5, 2);
  });
});

describe("coverage", () => {
  it("reports the live adapters (crew scanner retired — git-only deliveries)", () => {
    const cov = new Map(coverage(dbPath).map((r) => [r.source, r]));
    expect([...cov.keys()].sort()).toEqual(["claude", "codex", "git", "litellm", "lmstudio"]);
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
