import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  applyRates,
  newModelDrift,
  candidateKeys,
  convertOpenRouter,
  diffRates,
  fetchOpenRouterDb,
  fetchPriceDb,
  firstSeenDates,
  lookupLive,
  type PriceDb,
} from "@/lib/pricing-sync";
import { allModelRates, insertUsageEvents, upsertModelRate, withStore } from "@/lib/store";
import { matchAt } from "@/lib/rates";

let tmp: { dir: string; cleanup: () => void };
let dbPath: string;
const ENV = process.env.BLACKBOX_PRICING_CACHE;

beforeEach(() => {
  tmp = tmpDir("pricing-sync");
  dbPath = path.join(tmp.dir, "store.db");
  process.env.BLACKBOX_PRICING_CACHE = path.join(tmp.dir, "cache.json");
});

afterEach(() => {
  process.env.BLACKBOX_PRICING_CACHE = ENV;
  vi.unstubAllGlobals();
  tmp.cleanup();
});

// Shapes copied from the real upstream file (per-TOKEN costs).
const PRICE_DB: PriceDb = {
  "claude-opus-5": {
    input_cost_per_token: 0.000005,
    output_cost_per_token: 0.000025,
    cache_read_input_token_cost: 5e-7,
    cache_creation_input_token_cost: 0.00000625,
    cache_creation_input_token_cost_above_1hr: 0.00001,
    litellm_provider: "anthropic",
  },
  "claude-fable-5": {
    input_cost_per_token: 0.00001,
    output_cost_per_token: 0.00005,
    cache_read_input_token_cost: 0.000001,
    cache_creation_input_token_cost: 0.0000125,
    cache_creation_input_token_cost_above_1hr: 0.00002,
    litellm_provider: "anthropic",
  },
  "azure/gpt-5.6-sol": {
    input_cost_per_token: 0.000005,
    output_cost_per_token: 0.00003,
    cache_read_input_token_cost: 5e-7,
    litellm_provider: "azure",
  },
};

function padded(extra: PriceDb = {}): PriceDb {
  // fetchPriceDb rejects suspiciously small payloads; pad past the floor.
  const out: PriceDb = { ...PRICE_DB, ...extra };
  for (let i = 0; i < 120; i += 1) out[`filler-${i}`] = { input_cost_per_token: 1e-6 };
  return out;
}

function seedEvents(models: [string, string][]): void {
  withStore((db) => {
    insertUsageEvents(
      db,
      models.map(([model, ts], i) => ({
        ts,
        source: "claude",
        agent: "claude-code",
        model,
        input_tokens: 10,
        dedup_key: `k${i}`,
      })),
    );
  }, dbPath);
}

// Provider-prefixed entries: one first-party (zai), two resellers of the
// same model (openrouter cheaper, novita pricier), one reseller-only model.
const SUFFIX_DB: PriceDb = {
  ...PRICE_DB,
  "zai/glm-4.7": {
    input_cost_per_token: 6e-7,
    output_cost_per_token: 2.2e-6,
    cache_read_input_token_cost: 1.1e-7,
    litellm_provider: "zai",
  },
  "openrouter/z-ai/glm-4.7": {
    input_cost_per_token: 4e-7,
    output_cost_per_token: 1.75e-6,
    litellm_provider: "openrouter",
  },
  "novita/zai-org/glm-4.7": {
    input_cost_per_token: 2.25e-6,
    output_cost_per_token: 2.5e-6,
    litellm_provider: "novita",
  },
  "cloudflare/@cf/zai-org/glm-9.9": {
    input_cost_per_token: 1.4e-6,
    output_cost_per_token: 4.4e-6,
    litellm_provider: "cloudflare",
  },
  "deepinfra/zai-org/glm-9.9": {
    input_cost_per_token: 1.2e-6,
    output_cost_per_token: 4e-6,
    litellm_provider: "deepinfra",
  },
};

describe("candidateKeys", () => {
  it("strips the harness context-window suffix", () => {
    expect(candidateKeys("claude-opus-5[1m]")).toContain("claude-opus-5");
  });

  it("strips a trailing date stamp and tries vendor prefixes", () => {
    const keys = candidateKeys("claude-haiku-4-5-20251001");
    expect(keys).toContain("claude-haiku-4-5");
    expect(keys).toContain("anthropic/claude-haiku-4-5");
    expect(keys).toContain("us.anthropic.claude-haiku-4-5");
  });

  it("prefers the exact id over any rewrite", () => {
    expect(candidateKeys("claude-opus-5")[0]).toBe("claude-opus-5");
  });
});

describe("lookupLive", () => {
  it("converts per-token costs to per-million, including the 1h write rate", () => {
    const hit = lookupLive(PRICE_DB, "claude-opus-5");
    expect(hit?.rate).toMatchObject({
      input_per_m: 5,
      output_per_m: 25,
      cache_read_per_m: 0.5,
      cache_write_per_m: 6.25,
      cache_write_1h_per_m: 10,
    });
  });

  it("resolves a suffixed model id through to the bare key", () => {
    expect(lookupLive(PRICE_DB, "claude-opus-5[1m]")?.key).toBe("claude-opus-5");
  });

  it("falls back to a provider-prefixed key when the bare key is absent", () => {
    // azure is a reseller, but a reseller's real rate beats a silent $0 —
    // the resolved key is carried in the report so the borrow is visible.
    expect(lookupLive(PRICE_DB, "gpt-5.6-sol")?.key).toBe("azure/gpt-5.6-sol");
  });

  it("prefers the first-party provider over resellers of the same model", () => {
    // openrouter is cheaper here — preference is about provenance, not price.
    const hit = lookupLive(SUFFIX_DB, "glm-4.7");
    expect(hit?.key).toBe("zai/glm-4.7");
    expect(hit?.rate.input_per_m).toBeCloseTo(0.6, 4);
  });

  it("takes the cheapest reseller when only resellers carry the model", () => {
    // Same anchor rule the yaml's local shadow rates use (cheapest serious
    // host) — an optimistic floor, never $0.
    const hit = lookupLive(SUFFIX_DB, "glm-9.9");
    expect(hit?.key).toBe("deepinfra/zai-org/glm-9.9");
  });

  it("returns null for a model absent upstream", () => {
    expect(lookupLive(PRICE_DB, "totally-made-up-model")).toBeNull();
  });
});

describe("diffRates", () => {
  it("flags a model with no exact row as unpriced and names the live key", () => {
    seedEvents([["claude-fable-5", "2026-07-01T00:00:00Z"]]);
    withStore((db) => {
      // the real-world bug: only a gpt-5 fallback row exists
      upsertModelRate(db, {
        model: "gpt-5",
        input_per_m: 1.25,
        output_per_m: 10,
        cache_read_per_m: 0.125,
        cache_write_per_m: 1.25,
        effective_date: "2026-06-09",
        source: "pricing.yaml",
      });
      const { drift, unpriced } = diffRates(db, PRICE_DB, "2026-08-04");
      expect(unpriced).toHaveLength(1);
      expect(unpriced[0]).toMatchObject({ model: "claude-fable-5", resolvedVia: "fallback" });
      expect(unpriced[0].liveKey).toBe("claude-fable-5");
      // and the drift entry carries the 8x correction
      expect(drift[0].live.input_per_m).toBe(10);
      expect(drift[0].current.input_per_m).toBe(1.25);
      // worst dimension is the 1h write: live $20 vs the $1.25 we bill today
      expect(drift[0].ratio).toBeCloseTo(16, 6);
    }, dbPath);
  });

  it("reports nothing once an exact, current row exists", () => {
    seedEvents([["claude-opus-5", "2026-07-01T00:00:00Z"]]);
    withStore((db) => {
      upsertModelRate(db, {
        model: "claude-opus-5",
        input_per_m: 5,
        output_per_m: 25,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
        cache_write_1h_per_m: 10,
        effective_date: "2026-06-09",
        source: "litellm",
      });
      const { drift, unpriced } = diffRates(db, PRICE_DB, "2026-08-04");
      expect(drift).toEqual([]);
      expect(unpriced).toEqual([]);
    }, dbPath);
  });

  it("compares an unset 1h rate against the 5m fallback, not against zero", () => {
    seedEvents([["claude-opus-5", "2026-07-01T00:00:00Z"]]);
    withStore((db) => {
      upsertModelRate(db, {
        model: "claude-opus-5",
        input_per_m: 5,
        output_per_m: 25,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
        // no cache_write_1h_per_m: costFromRates bills these at 6.25, so the
        // honest delta vs the live $10 is 1.6x — NOT infinite.
        effective_date: "2026-06-09",
        source: "pricing.yaml",
      });
      const [d] = diffRates(db, PRICE_DB, "2026-08-04").drift;
      expect(d.dims).toEqual(["cacheW-1h"]);
      expect(d.ratio).toBeCloseTo(1.6, 6);
      expect(Number.isFinite(d.ratio)).toBe(true);
    }, dbPath);
  });

  it("reports an infinite ratio only when we genuinely bill zero", () => {
    seedEvents([["deepseek-chat", "2026-07-01T00:00:00Z"]]);
    withStore((db) => {
      const [d] = diffRates(
        db,
        { "deepseek-chat": { input_cost_per_token: 2.8e-7, output_cost_per_token: 4.2e-7 } },
        "2026-08-04",
      ).drift;
      expect(d.ratio).toBe(Infinity);
    }, dbPath);
  });

  it("detects a changed 1h write rate alone", () => {
    seedEvents([["claude-opus-5", "2026-07-01T00:00:00Z"]]);
    withStore((db) => {
      upsertModelRate(db, {
        model: "claude-opus-5",
        input_per_m: 5,
        output_per_m: 25,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
        cache_write_1h_per_m: 6.25, // stale: should be 10
        effective_date: "2026-06-09",
        source: "litellm",
      });
      expect(diffRates(db, PRICE_DB, "2026-08-04").drift).toHaveLength(1);
    }, dbPath);
  });

  it("ignores events that carry a reported cost", () => {
    withStore((db) => {
      insertUsageEvents(db, [
        {
          ts: "2026-07-01T00:00:00Z",
          model: "some-reported-model",
          cost_usd_reported: 1.5,
          dedup_key: "rep",
        },
      ]);
      expect(diffRates(db, PRICE_DB, "2026-08-04").unpriced).toEqual([]);
    }, dbPath);
  });
});

describe("applyRates", () => {
  it("writes a dated row without disturbing the previous epoch", () => {
    seedEvents([["claude-opus-5", "2026-07-01T00:00:00Z"]]);
    withStore((db) => {
      upsertModelRate(db, {
        model: "claude-opus-5",
        input_per_m: 4,
        output_per_m: 20,
        cache_read_per_m: 0.4,
        cache_write_per_m: 5,
        effective_date: "2026-06-01",
        source: "litellm",
      });
      const { drift } = diffRates(db, PRICE_DB, "2026-08-04");
      expect(applyRates(db, drift, "2026-08-04")).toBe(1);

      const book = allModelRates(db);
      expect(book.get("claude-opus-5")).toHaveLength(2);
      expect(matchAt(book, "claude-opus-5", "2026-07-01").input_per_m).toBe(4);
      expect(matchAt(book, "claude-opus-5", "2026-08-04").input_per_m).toBe(5);
    }, dbPath);
  });

  it("backdates to first-seen when correcting a never-right rate", () => {
    seedEvents([["claude-fable-5", "2026-06-15T00:00:00Z"]]);
    withStore((db) => {
      const { drift } = diffRates(db, PRICE_DB, "2026-08-04");
      applyRates(db, drift, "2026-08-04", firstSeenDates(db));
      const book = allModelRates(db);
      // usage from the day it first appeared now prices correctly
      expect(matchAt(book, "claude-fable-5", "2026-06-15").input_per_m).toBe(10);
    }, dbPath);
  });

  it("starts a new model's first exact rate at its first use, and a price change on the day it is seen", () => {
    // A model released between checks was billed at a borrowed rate (or not at all) from its first day.
    seedEvents([["claude-fable-5", "2026-06-15T00:00:00Z"], ["claude-opus-5", "2026-07-01T00:00:00Z"]]);
    withStore((db) => {
      upsertModelRate(db, {
        model: "claude-opus-5", input_per_m: 4, output_per_m: 20, cache_read_per_m: 0.4,
        cache_write_per_m: 5, effective_date: "2026-06-01", source: "litellm",
      });
      const { drift } = diffRates(db, PRICE_DB, "2026-08-04");
      applyRates(db, drift, "2026-08-04");
      const book = allModelRates(db);
      expect(book.get("claude-fable-5")?.map((r) => r.effective_date)).toEqual(["2026-06-15"]);
      expect(matchAt(book, "claude-fable-5", "2026-06-15").input_per_m).toBe(10);
      expect(matchAt(book, "claude-opus-5", "2026-07-01").input_per_m).toBe(4);
      expect(matchAt(book, "claude-opus-5", "2026-08-04").input_per_m).toBe(5);
    }, dbPath);
  });

  it("selects only first rates for unpriced models for unattended apply, never a free upstream entry", () => {
    seedEvents([["claude-fable-5", "2026-06-15T00:00:00Z"], ["claude-opus-5", "2026-07-01T00:00:00Z"]]);
    withStore((db) => {
      upsertModelRate(db, {
        model: "claude-opus-5", input_per_m: 4, output_per_m: 20, cache_read_per_m: 0.4,
        cache_write_per_m: 5, effective_date: "2026-06-01", source: "official",
      });
      const { drift } = diffRates(db, PRICE_DB, "2026-08-04");
      expect(drift.map((d) => d.model).sort()).toEqual(["claude-fable-5", "claude-opus-5"]);
      expect(newModelDrift(db, drift).map((d) => d.model)).toEqual(["claude-fable-5"]);
      const free = { ...drift.find((d) => d.model === "claude-fable-5")!, live: { input_per_m: 0, output_per_m: 0, cache_read_per_m: 0, cache_write_per_m: 0 } };
      expect(newModelDrift(db, [free as never])).toEqual([]);
    }, dbPath);
  });
});

describe("fetchPriceDb", () => {
  it("does not write rates when the fetch fails", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    const r = await fetchPriceDb("https://example.invalid/x.json");
    expect(r.fetched).toBe(false);
    expect(r.reason).toMatch(/fetch failed/);
  });

  it("refuses a suspiciously small payload", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ "a": {} }), { status: 200 }));
    const r = await fetchPriceDb("https://example.invalid/x.json");
    expect(r.fetched).toBe(false);
    expect(r.reason).toMatch(/truncated/);
  });

  it("caches the body and reuses it on 304", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify(padded()), {
          status: 200,
          headers: { etag: 'W/"abc"' },
        }),
    );
    const first = await fetchPriceDb("https://example.invalid/x.json");
    expect(first.fetched).toBe(true);
    expect(fs.existsSync(process.env.BLACKBOX_PRICING_CACHE as string)).toBe(true);

    vi.stubGlobal("fetch", async () => new Response(null, { status: 304 }));
    const second = await fetchPriceDb("https://example.invalid/x.json");
    expect(second.fetched).toBe(true);
    expect(second.db?.["claude-opus-5"]).toBeDefined();
  });

  it("falls back to the cached copy on a server error", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(padded()), { status: 200 }));
    await fetchPriceDb("https://example.invalid/x.json");
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 500 }));
    const r = await fetchPriceDb("https://example.invalid/x.json");
    expect(r.fetched).toBe(false);
    expect(r.db?.["claude-opus-5"]).toBeDefined();
  });
});

describe("openrouter fallback", () => {
  const OR_PAYLOAD = {
    data: [
      {
        id: "moonshotai/kimi-k3",
        pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" },
      },
      { id: "moonshotai/kimi-k3:free", pricing: { prompt: "0", completion: "0" } },
      { id: "moonshotai/kimi-k3:batch", pricing: { prompt: "0.0000015", completion: "0.0000075" } },
      { id: "~moonshotai/kimi-latest", pricing: { prompt: "0.0000028", completion: "0.000014" } },
      { id: "zerocost/model", pricing: { prompt: "0", completion: "0" } },
    ],
  };

  it("converts OpenRouter's shape, skipping variants, deprecations and zero-priced rows", () => {
    const db = convertOpenRouter(OR_PAYLOAD);
    expect(Object.keys(db)).toEqual(["moonshotai/kimi-k3"]);
    const e = db["moonshotai/kimi-k3"];
    expect(e.input_cost_per_token).toBeCloseTo(3e-6, 12);
    expect(e.output_cost_per_token).toBeCloseTo(1.5e-5, 12);
    expect(e.cache_read_input_token_cost).toBeCloseTo(3e-7, 12);
  });

  it("resolves a model absent from litellm through the merged db, and the applied row says so", () => {
    // the fallback feed only fills holes the primary cannot resolve.
    const orDb = convertOpenRouter(OR_PAYLOAD);
    expect(lookupLive(PRICE_DB, "kimi-k3")).toBeNull();
    const hit = lookupLive(orDb, "kimi-k3");
    expect(hit?.key).toBe("moonshotai/kimi-k3");
    expect(hit?.rate.input_per_m).toBeCloseTo(3, 6);

    withStore((db) => {
      insertUsageEvents(db, [
        {
          ts: "2026-08-01T00:00:00Z",
          source: "litellm",
          lane: "interactive",
          agent: "litellm",
          model: "kimi-k3",
          session_id: "s1",
          project: "x",
          input_tokens: 1000,
          output_tokens: 1000,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: 0,
          work_ref: null,
          raw_ref: null,
          dedup_key: "k1",
        },
      ]);
      const { unpriced } = diffRates(db, PRICE_DB, "2026-08-08", orDb);
      const row = unpriced.find((u) => u.model === "kimi-k3");
      expect(row?.liveKey).toBe("moonshotai/kimi-k3");
      const drift = diffRates(db, PRICE_DB, "2026-08-08", orDb).drift.find((d) => d.model === "kimi-k3");
      expect(drift).toBeDefined();
      applyRates(db, [drift!], "2026-08-08");
      const rows = allModelRates(db).get("kimi-k3") ?? [];
      expect(rows).toHaveLength(1);
      expect(rows[0].source).toBe("openrouter");
      expect(rows[0].input_per_m).toBeCloseTo(3, 6);
    }, dbPath);
  });

  it("never lets the fallback shadow a primary-resolvable model", () => {
    // OpenRouter's z-ai/glm-4.7 style entries read as first-party and price
    // at the cheapest routed offer; the primary's rate must still win.
    withStore((db) => {
      insertUsageEvents(db, [
        {
          ts: "2026-08-01T00:00:00Z",
          source: "litellm",
          lane: "interactive",
          agent: "litellm",
          model: "glm-4.7",
          session_id: "s2",
          project: "x",
          input_tokens: 1000,
          output_tokens: 1000,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: 0,
          work_ref: null,
          raw_ref: null,
          dedup_key: "g1",
        },
      ]);
      const primary: PriceDb = {
        "zai/glm-4.7": { input_cost_per_token: 6e-7, output_cost_per_token: 2.2e-6, litellm_provider: "zai" },
      };
      const fallback: PriceDb = {
        "z-ai/glm-4.7": { input_cost_per_token: 1e-7, output_cost_per_token: 3e-7, litellm_provider: "z-ai", _origin: "openrouter" },
      };
      const { drift } = diffRates(db, primary, "2026-08-08", fallback);
      const d = drift.find((x) => x.model === "glm-4.7");
      expect(d?.key).toBe("zai/glm-4.7");
      expect(d?.origin).toBe("litellm");
      expect(d?.live.input_per_m).toBeCloseTo(0.6, 4);
    }, dbPath);
  });

  it("fetchOpenRouterDb refuses a truncated payload and keeps the cache", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })));
    const r = await fetchOpenRouterDb();
    expect(r.fetched).toBe(false);
  });
});
