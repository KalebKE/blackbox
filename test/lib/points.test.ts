import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearPointsCache,
  estimated,
  explicit,
  label,
  pointsConfig,
  resolve,
  DEFAULT_POINTS_CONFIG,
} from "@/lib/points";

afterEach(() => {
  delete process.env.BLACKBOX_POINTS;
  clearPointsCache();
});

function writeConfig(content: string): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "points-")), "points.yaml");
  fs.writeFileSync(p, content);
  process.env.BLACKBOX_POINTS = p;
  clearPointsCache();
  return p;
}

describe("explicit markers", () => {
  it("parses **N SP**", () => {
    expect(explicit("Effort: **5 SP** overall")).toEqual({ points: 5, method: "explicit" });
    expect(explicit("**2.5 SP**")).toEqual({ points: 2.5, method: "explicit" });
  });

  it("parses **Points:** N", () => {
    expect(explicit("**Points:** 8")).toEqual({ points: 8, method: "explicit" });
  });

  it("returns null without markers", () => {
    expect(explicit("just an issue body")).toBeNull();
    expect(explicit(null)).toBeNull();
  });
});

describe("effort labels", () => {
  it.each([
    ["low", 1],
    ["XS", 1],
    ["small", 2],
    ["s", 2],
    ["Medium", 3],
    ["m", 3],
    ["high", 5],
    ["l", 5],
    ["xhigh", 8],
    ["XL", 8],
  ])("%s → %d", (l, pts) => {
    expect(label(l)).toEqual({ points: pts, method: "label" });
  });

  it("unknown label → null", () => {
    expect(label("gigantic")).toBeNull();
  });
});

describe("diff-size estimate", () => {
  it("buckets by max of files/lines dimensions", () => {
    expect(estimated({ files_changed: 1, insertions: 10, deletions: 5 })).toEqual({
      points: 1,
      method: "estimated",
    });
    // 1 file but 300 lines → lines dimension dominates (3)
    expect(estimated({ files_changed: 1, insertions: 300, deletions: 0 })).toEqual({
      points: 3,
      method: "estimated",
    });
    expect(estimated({ files_changed: 30, insertions: 5000, deletions: 0 })).toEqual({
      points: 8,
      method: "estimated",
    });
  });

  it("no deliverable diff → null (tokens stay fleet overhead)", () => {
    expect(estimated({ files_changed: 0, insertions: 0, deletions: 0 })).toBeNull();
    expect(estimated(null)).toBeNull();
  });

  it("is monotonic: growing a diff never lowers the estimate", () => {
    let prev = 0;
    for (let scale = 1; scale <= 4000; scale = Math.ceil(scale * 1.5)) {
      const r = estimated({ files_changed: Math.ceil(scale / 100), insertions: scale, deletions: 0 });
      expect(r).not.toBeNull();
      expect(r!.points).toBeGreaterThanOrEqual(prev);
      prev = r!.points;
    }
  });
});

describe("points.yaml config", () => {
  it("overrides buckets and labels", () => {
    writeConfig(`
effort_labels: {tiny: 0.5, huge: 13}
files_buckets: [[1, 1], [3, 2]]
lines_buckets: [[10, 1], [100, 2]]
max_bucket: 13
`);
    expect(label("HUGE")).toEqual({ points: 13, method: "label" });
    expect(label("medium")).toBeNull(); // replaced map
    expect(estimated({ files_changed: 2, insertions: 5, deletions: 0 })).toEqual({
      points: 2,
      method: "estimated",
    });
    expect(estimated({ files_changed: 50, insertions: 0, deletions: 0 })).toEqual({
      points: 13,
      method: "estimated",
    });
  });

  it("rejects non-monotonic buckets (falls back to defaults)", () => {
    writeConfig(`files_buckets: [[5, 3], [2, 1]]`);
    expect(pointsConfig()).toEqual(DEFAULT_POINTS_CONFIG);
    expect(estimated({ files_changed: 1, insertions: 10, deletions: 0 })!.points).toBe(1);
  });

  it("rejects a max_bucket below the last threshold's points", () => {
    writeConfig(`
files_buckets: [[2, 1], [5, 5]]
max_bucket: 3
`);
    expect(pointsConfig()).toEqual(DEFAULT_POINTS_CONFIG);
  });

  it("unparseable yaml falls back to defaults", () => {
    writeConfig("files_buckets: [[not, valid");
    expect(pointsConfig()).toEqual(DEFAULT_POINTS_CONFIG);
  });

  it("missing file = defaults", () => {
    process.env.BLACKBOX_POINTS = "/nonexistent/points.yaml";
    clearPointsCache();
    expect(pointsConfig()).toEqual(DEFAULT_POINTS_CONFIG);
  });
});

describe("resolve precedence", () => {
  it("explicit beats label beats estimated", () => {
    expect(
      resolve({ body: "**3 SP**", label: "xhigh", diff: { files_changed: 30 } }),
    ).toEqual({ points: 3, method: "explicit" });
    expect(resolve({ label: "xhigh", diff: { files_changed: 30 } })).toEqual({
      points: 8,
      method: "label",
    });
    expect(resolve({ diff: { files_changed: 3, insertions: 100, deletions: 0 } })).toEqual({
      points: 2,
      method: "estimated",
    });
    expect(resolve({})).toBeNull();
  });
});
