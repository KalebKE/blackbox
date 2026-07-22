import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { clearPricingCache, costFromRates, match, ratesFor, seedModelRates } from "@/lib/rates";
import { allModelRates, withStore } from "@/lib/store";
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
      expect(rates.get("opus")?.cache_read_per_m).toBe(0.5);
      expect(rates.get("gpt-5.5")?.output_per_m).toBe(30);
      expect(rates.size).toBeGreaterThanOrEqual(10);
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
