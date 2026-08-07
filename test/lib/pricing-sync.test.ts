import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  applyRates,
  candidateKeys,
  diffRates,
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

  it("leaves the 1h rate null for providers without one", () => {
    // only reachable via the azure/ key, which candidateKeys does not build,
    // so this is a genuine miss — the report should call it unpriced.
    expect(lookupLive(PRICE_DB, "gpt-5.6-sol")).toBeNull();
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
