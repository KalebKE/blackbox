import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { creditWeight, creditWeights, roleOf } from "@/lib/credit";
import { clearConfigCache } from "@/lib/config";

let tmp: { dir: string; cleanup: () => void };
const ENV = process.env.BLACKBOX_CONFIG;

beforeEach(() => {
  tmp = tmpDir("credit");
  clearConfigCache();
});

afterEach(() => {
  process.env.BLACKBOX_CONFIG = ENV;
  clearConfigCache();
  vi.restoreAllMocks();
  tmp.cleanup();
});

function writeConfig(body: string): void {
  const p = path.join(tmp.dir, "config.yaml");
  fs.writeFileSync(p, body);
  process.env.BLACKBOX_CONFIG = p;
  clearConfigCache();
}

const WT = "/Users/x/.skeleton-crew/worktrees";

describe("roleOf", () => {
  it("reads the pipeline node from a crew worktree cwd", () => {
    expect(roleOf(`${WT}/tracqi-web/tqw658v1-auto-implementing`)).toBe("implementing");
    expect(roleOf(`${WT}/billFold/bf543v1-auto-planning`)).toBe("planning");
    expect(roleOf(`${WT}/OBD2/obd99v1-auto-local_review`)).toBe("local_review");
  });

  it("cuts at the first slash — agents run from subdirectories", () => {
    // Seen live: …-auto-planning/dragstar-app/build/outputs/…
    expect(roleOf(`${WT}/billFold/bf1v1-auto-planning/Packages/TracqiSubscription`)).toBe(
      "planning",
    );
  });

  it("treats everything without a crew node as interactive", () => {
    expect(roleOf("/Users/x/Projects/blackbox")).toBe("interactive");
    expect(roleOf(`${WT}/repo/no-node-marker-here`)).toBe("interactive");
    expect(roleOf(null)).toBe("interactive");
    expect(roleOf("")).toBe("interactive");
  });
});

describe("creditWeight", () => {
  it("implementing and interactive carry full weight", () => {
    expect(creditWeight(`${WT}/r/wi1-auto-implementing`)).toBe(1);
    expect(creditWeight("/Users/x/Projects/blackbox")).toBe(1);
    expect(creditWeight(null)).toBe(1);
  });

  it("planning-ish and review-ish nodes carry the reduced default", () => {
    for (const node of ["planning", "grooming", "triage", "needs_decomposition", "decomposed"]) {
      expect(creditWeight(`${WT}/r/wi1-auto-${node}`), node).toBe(0.25);
    }
    for (const node of [
      "local_review",
      "pr_guardian",
      "technical_sanity",
      "merge_conflicts",
      "merged",
    ]) {
      expect(creditWeight(`${WT}/r/wi1-auto-${node}`), node).toBe(0.25);
    }
  });

  it("an unknown future node defaults to full weight, not zero", () => {
    // A new pipeline stage must not silently vanish from credit.
    expect(creditWeight(`${WT}/r/wi1-auto-some_new_stage`)).toBe(1);
  });

  it("reads overrides from config.yaml", () => {
    writeConfig("credit:\n  planning: 0\n  review: 0.5\n");
    expect(creditWeight(`${WT}/r/wi1-auto-planning`)).toBe(0);
    expect(creditWeight(`${WT}/r/wi1-auto-pr_guardian`)).toBe(0.5);
    expect(creditWeight(`${WT}/r/wi1-auto-implementing`)).toBe(1);
  });

  it("rejects out-of-range weights with one warning and keeps defaults", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeConfig("credit:\n  planning: 3\n");
    expect(creditWeights().planning).toBe(0.25);
    expect(creditWeight(`${WT}/r/wi1-auto-planning`)).toBe(0.25);
    creditWeights(); // second read must not warn again
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
