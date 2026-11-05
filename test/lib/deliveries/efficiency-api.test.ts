import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";
const state = vi.hoisted(() => ({
  authorized: true,
  snapshot: {
    generated_at: "2026-11-04T00:00:00Z",
    configuration: "a",
    configurations: ["a"],
    facts: [],
    unallocated: {},
  } as unknown,
}));
vi.mock("@/lib/agent-loop/http-auth", () => ({
  requireAgentLoopAuth: () =>
    state.authorized
      ? null
      : NextResponse.json({ error: "unauthorized" }, { status: 401 }),
}));
vi.mock("@/lib/deliveries/efficiency", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/deliveries/efficiency")
  >("@/lib/deliveries/efficiency");
  return {
    ...actual,
    readEfficiency: () => state.snapshot,
    configuredProfile: () => actual.scoreProfileSchema.parse({}),
  };
});
import { GET } from "@/app/api/v1/efficiency/route";
beforeEach(() => {
  state.authorized = true;
  state.snapshot = {
    generated_at: "2026-11-04T00:00:00Z",
    configuration: "a",
    configurations: ["a"],
    facts: [],
    unallocated: {},
  };
});
describe("efficiency API", () => {
  it("requires existing telemetry authorization", async () => {
    state.authorized = false;
    expect(
      (await GET(new Request("http://localhost/api/v1/efficiency"))).status,
    ).toBe(401);
  });
  it("validates filters and score versions", async () => {
    expect(
      (
        await GET(
          new Request("http://localhost/api/v1/efficiency?timezone=wrong"),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await GET(
          new Request("http://localhost/api/v1/efficiency?score_version=wrong"),
        )
      ).status,
    ).toBe(400);
  });
  it("validates recommendation controls and exposes bucket rankings", async () => {
    for (const query of [
      "success_target=101",
      "success_target=-1",
      "min_outcomes=0",
      "min_outcomes=1.5",
      "view=other",
      "timeline=other",
      "comparison_metric=other",
    ])
      expect(
        (await GET(new Request("http://localhost/api/v1/efficiency?" + query)))
          .status,
      ).toBe(400);
    const r = await GET(
      new Request(
        "http://localhost/api/v1/efficiency?success_target=95&min_outcomes=20&view=workflows&timeline=work&comparison_metric=predictability",
      ),
    );
    const d = await r.json();
    expect(d.filters).toMatchObject({
      timeline: "work",
      comparison_metric: "predictability",
    });
    expect(d.totals.spend_by_outcome.unmerged_share).toBeNull();
    expect(d.task_comparison.controls).toEqual({
      success_target: 95,
      min_outcomes: 20,
    });
    expect(d.task_comparison.rankings.models).toHaveLength(7);
    expect(
      d.task_comparison.rankings.models.every(
        (b: { winner: unknown; ranked: unknown[] }) =>
          b.winner === null && b.ranked.length === 0,
      ),
    ).toBe(true);
  });
  it("reports missing snapshots without scanning the real database", async () => {
    state.snapshot = null;
    expect(
      (await GET(new Request("http://localhost/api/v1/efficiency"))).status,
    ).toBe(503);
  });
  it("returns empty, unavailable ratios rather than perfect success", async () => {
    const r = await GET(new Request("http://localhost/api/v1/efficiency"));
    expect(r.status).toBe(200);
    expect((await r.json()).totals).toMatchObject({
      success_rate: null,
      efficiency: null,
    });
  });
});
