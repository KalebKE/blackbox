import {
  fetchPlans,
  loadPlans,
  planById,
  proratedFee,
  type PlanFile,
} from "@/lib/subscription-sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../helpers/tmp";

let tmp: { dir: string; cleanup: () => void };

const FILE: PlanFile = {
  lastUpdated: "2026-08-07T06:31:51.890Z",
  schemaVersion: 1,
  planCount: 12,
  plans: Array.from({ length: 12 }, (_, i) => ({
    id: i === 0 ? "claude-max-20x" : i === 1 ? "chatgpt-pro" : `plan-${i}`,
    name: `Plan ${i}`,
    provider: i === 0 ? "anthropic" : "openai",
    price: { monthly: i === 0 ? 200 : 100, currency: "USD" },
  })),
};

beforeEach(() => {
  tmp = tmpDir("subs");
  process.env.BLACKBOX_HOME = tmp.dir; // cache lands here
});

afterEach(() => {
  delete process.env.BLACKBOX_HOME;
  vi.unstubAllGlobals();
  tmp.cleanup();
});

describe("fetchPlans", () => {
  it("caches a good payload and serves it back through loadPlans", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(FILE), { status: 200 })),
    );
    const r = await fetchPlans();
    expect(r.fetched).toBe(true);
    expect(loadPlans()?.plans).toHaveLength(12);
    expect(planById("claude-max-20x")?.price.monthly).toBe(200);
  });

  it("a failed fetch is a NO-OP — the cache survives", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(FILE), { status: 200 })),
    );
    await fetchPlans();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const r = await fetchPlans();
    expect(r.fetched).toBe(false);
    expect(loadPlans()?.plans).toHaveLength(12); // stale-but-known beats zeroed
  });

  it("refuses truncated or restructured payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ schemaVersion: 1, plans: [{ id: "x" }] }),
            {
              status: 200,
            },
          ),
      ),
    );
    const r = await fetchPlans();
    expect(r.fetched).toBe(false);
    expect(loadPlans()).toBeNull();
  });

  it("refuses an unknown schemaVersion rather than misparse it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ...FILE, schemaVersion: 2 }), {
            status: 200,
          }),
      ),
    );
    const r = await fetchPlans();
    expect(r.fetched).toBe(false);
  });
});

describe("proratedFee", () => {
  it("prorates a monthly fee over the window's days", () => {
    // $200/mo over 30.437-day average month.
    expect(proratedFee(200, 30.437)).toBeCloseTo(200, 1);
    expect(proratedFee(200, 7)).toBeCloseTo(46, 0);
    expect(proratedFee(200, 365.25 / 12)).toBeCloseTo(200, 1);
  });
});
