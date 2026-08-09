import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  clearPricingCache,
  costFromRates,
  match,
  matchAt,
  rateBook,
  ratesFor,
  seedModelRates,
} from "@/lib/rates";
import { allModelRates, upsertModelRate, withStore } from "@/lib/store";
import type { Rate } from "@/lib/rates";

let tmp: { dir: string; cleanup: () => void };

beforeEach(() => {
  tmp = tmpDir("rates");
  clearPricingCache();
});

afterEach(() => {
  tmp.cleanup();
  clearPricingCache();
});

describe("ratesFor (yaml)", () => {
  it("family-matches claude names and prefix-matches openai names", () => {
    const opus = ratesFor("claude-opus-4-8");
    expect(opus.input_per_m).toBe(5);
    expect(opus.output_per_m).toBe(25);
    expect(opus.cache_read_per_m).toBe(0.5); // cached_input_per_m normalized

    const mini = ratesFor("gpt-5.4-mini-2026-01");
    expect(mini.input_per_m).toBe(0.85);

    // longest prefix: gpt-5.3-codex-spark beats gpt-5.3-codex
    const spark = ratesFor("gpt-5.3-codex-spark-xl");
    expect(spark.input_per_m).toBe(1.88);
  });

  it("hosted-like unknown falls back conservatively; local unknown is zero", () => {
    expect(ratesFor("gpt-99-unknown").input_per_m).toBe(1.25); // gpt-5 fallback
    expect(ratesFor("qwen3-local")).toMatchObject({ input_per_m: 0, output_per_m: 0 });
  });
});

describe("costFromRates", () => {
  it("bills reasoning at the output rate", () => {
    const r: Rate = { input_per_m: 5, output_per_m: 25, cache_read_per_m: 0.5, cache_write_per_m: 6.25 };
    const cost = costFromRates(r, {
      input_tokens: 1_000_000,
      output_tokens: 500_000,
      reasoning_tokens: 500_000,
      cache_read_tokens: 1_000_000,
    });
    // 5 + (0.5M+0.5M)*25/M + 0.5 = 5 + 25 + 0.5
    expect(cost).toBeCloseTo(30.5, 6);
  });

  // Anthropic bills 1-hour prompt-cache writes at 2x input ($10/M for opus)
  // vs 1.25x for the 5-minute default ($6.25/M). Transcripts carry the split
  // as cache_creation.{ephemeral_1h,ephemeral_5m}_input_tokens; pre-fix,
  // blackbox collapsed both into one bucket priced at the 5m rate.
  const opus1h: Rate = {
    input_per_m: 5,
    output_per_m: 25,
    cache_read_per_m: 0.5,
    cache_write_per_m: 6.25,
    cache_write_1h_per_m: 10,
  };

  it("bills the 1h portion of cache writes at the 1h rate", () => {
    // 1M total writes, 800k of them 1h: 0.2*6.25 + 0.8*10 = 1.25 + 8 = 9.25
    const cost = costFromRates(opus1h, {
      cache_write_tokens: 1_000_000,
      cache_write_1h_tokens: 800_000,
    });
    expect(cost).toBeCloseTo(9.25, 6);
  });

  it("prices an all-5m write at the base rate and an all-1h write at the 1h rate", () => {
    expect(costFromRates(opus1h, { cache_write_tokens: 1_000_000 })).toBeCloseTo(6.25, 6);
    expect(
      costFromRates(opus1h, { cache_write_tokens: 1_000_000, cache_write_1h_tokens: 1_000_000 }),
    ).toBeCloseTo(10, 6);
  });

  it("falls back to the base write rate when no 1h rate exists (OpenAI)", () => {
    const gpt: Rate = {
      input_per_m: 1.25,
      output_per_m: 10,
      cache_read_per_m: 0.125,
      cache_write_per_m: 1.25,
    };
    expect(
      costFromRates(gpt, { cache_write_tokens: 1_000_000, cache_write_1h_tokens: 1_000_000 }),
    ).toBeCloseTo(1.25, 6);
  });
});

describe("matchAt (dated rates)", () => {
  const book = () =>
    rateBook([
      {
        model: "claude-opus-5",
        input_per_m: 5,
        output_per_m: 25,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
        effective_date: "2026-01-01",
        source: "litellm",
      },
      {
        model: "claude-opus-5",
        input_per_m: 4,
        output_per_m: 20,
        cache_read_per_m: 0.4,
        cache_write_per_m: 5,
        effective_date: "2026-07-01",
        source: "litellm",
      },
      {
        model: "opus",
        input_per_m: 9,
        output_per_m: 45,
        cache_read_per_m: 0.9,
        cache_write_per_m: 11,
        effective_date: "2026-01-01",
        source: "pricing.yaml",
      },
    ]);

  it("picks the rate in force at the event timestamp, not the newest", () => {
    expect(matchAt(book(), "claude-opus-5", "2026-06-30").input_per_m).toBe(5);
    expect(matchAt(book(), "claude-opus-5", "2026-07-01").input_per_m).toBe(4);
    expect(matchAt(book(), "claude-opus-5", "2026-08-04").input_per_m).toBe(4);
  });

  it("prefers an exact dated row over the family row", () => {
    // `opus` family would give 9; the exact claude-opus-5 row must win.
    expect(matchAt(book(), "claude-opus-5", "2026-08-04").input_per_m).toBe(4);
    // …but a model with no exact row still family-matches.
    expect(matchAt(book(), "claude-opus-4-8", "2026-08-04").input_per_m).toBe(9);
  });

  it("falls back to the oldest row for timestamps before any effective_date", () => {
    expect(matchAt(book(), "claude-opus-5", "2025-01-01").input_per_m).toBe(5);
  });
});

describe("match (store snapshot)", () => {
  it("resolves family/prefix/fallback from a rates map", () => {
    const rates = new Map<string, Rate>([
      ["opus", { input_per_m: 5, output_per_m: 25, cache_read_per_m: 0.5, cache_write_per_m: 6.25 }],
      ["gpt-5", { input_per_m: 1.25, output_per_m: 10, cache_read_per_m: 0.125, cache_write_per_m: 1.25 }],
    ]);
    expect(match(rates, "claude-opus-4-8").output_per_m).toBe(25);
    expect(match(rates, "gpt-5.9-new").input_per_m).toBe(1.25); // prefix
    expect(match(rates, "llama-local").input_per_m).toBe(0);
  });
});

describe("seedModelRates", () => {
  it("writes yaml models into model_rates with normalized columns", () => {
    const dbPath = path.join(tmp.dir, "store.db");
    withStore((db) => {
      seedModelRates(db);
      const rates = allModelRates(db);
      expect(rates.get("opus")?.[0].cache_read_per_m).toBe(0.5);
      expect(rates.get("gpt-5.5")?.[0].output_per_m).toBe(30);
      expect(rates.size).toBeGreaterThanOrEqual(10);
    }, dbPath);
  });

  it("seeds yaml at the epoch floor so any live-synced row outranks it", () => {
    const dbPath = path.join(tmp.dir, "floor.db");
    withStore((db) => {
      // a live rate backdated to when the model first appeared…
      upsertModelRate(db, {
        model: "gpt-5.3-codex",
        input_per_m: 1.75,
        output_per_m: 14,
        cache_read_per_m: 0.175,
        cache_write_per_m: 1.75,
        effective_date: "2026-04-26",
        source: "litellm",
      });
      // …must not be shadowed by the hand-maintained yaml, whose
      // last_verified (2026-06-09) is NEWER but less accurate.
      seedModelRates(db);
      const book = allModelRates(db);
      expect(matchAt(book, "gpt-5.3-codex", "2026-08-04").input_per_m).toBe(1.75);
      // the yaml still prices a model the sync never reached
      expect(matchAt(book, "claude-opus-4-8", "2026-08-04").input_per_m).toBe(5);
    }, dbPath);
  });

  it("re-seeding does not accumulate stale pricing.yaml epochs", () => {
    const dbPath = path.join(tmp.dir, "reseed.db");
    withStore((db) => {
      seedModelRates(db);
      seedModelRates(db);
      const rows = allModelRates(db).get("opus") ?? [];
      expect(rows).toHaveLength(1);
      expect(rows[0].effective_date).toBe("1970-01-01");
    }, dbPath);
  });

  it("keeps multiple dated rows per model rather than overwriting", () => {
    const dbPath = path.join(tmp.dir, "dated.db");
    withStore((db) => {
      const base = {
        model: "claude-opus-5",
        output_per_m: 25,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
        source: "litellm",
      };
      upsertModelRate(db, { ...base, input_per_m: 5, effective_date: "2026-01-01" });
      upsertModelRate(db, { ...base, input_per_m: 4, effective_date: "2026-07-01" });
      const rows = allModelRates(db).get("claude-opus-5") ?? [];
      expect(rows).toHaveLength(2);
      // re-writing the same (model, effective_date) still updates in place
      upsertModelRate(db, { ...base, input_per_m: 6, effective_date: "2026-07-01" });
      const after = allModelRates(db);
      expect(after.get("claude-opus-5")).toHaveLength(2);
      expect(matchAt(after, "claude-opus-5", "2026-08-04").input_per_m).toBe(6);
    }, dbPath);
  });

  it("survives a broken yaml (zero models, no throw)", () => {
    const bad = path.join(tmp.dir, "broken.yaml");
    fs.writeFileSync(bad, "models: [not: a: map");
    clearPricingCache();
    const r = ratesFor("claude-opus-4-8", bad);
    expect(r.input_per_m).toBe(0);
  });
});
