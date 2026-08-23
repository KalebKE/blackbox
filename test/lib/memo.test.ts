import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { memoByStoreVersion } from "@/lib/memo";
import { openStore, putOffset } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let storePath: string;

beforeEach(() => {
  tmp = tmpDir("memo");
  storePath = path.join(tmp.dir, "store.db");
  const db = openStore(storePath);
  db.close();
});

afterEach(() => {
  tmp.cleanup();
});

describe("memoByStoreVersion", () => {
  it("computes once per store version and key", () => {
    let computes = 0;
    const fn = memoByStoreVersion("t1", (key: string) => {
      computes++;
      return { key, n: computes };
    });
    expect(fn(storePath, "a")).toEqual({ key: "a", n: 1 });
    expect(fn(storePath, "a")).toEqual({ key: "a", n: 1 });
    expect(computes).toBe(1);
    // different key computes separately, still same version
    expect(fn(storePath, "b")).toEqual({ key: "b", n: 2 });
    expect(computes).toBe(2);
  });

  it("recomputes after the store file changes, once the TTL has lapsed", () => {
    let computes = 0;
    let clock = 0;
    const fn = memoByStoreVersion("t2", (_key: string) => ++computes, { ttlMs: 1000, now: () => clock });
    expect(fn(storePath, "a")).toBe(1);
    // any write bumps the store version (file/wal stat changes)
    const db = openStore(storePath);
    putOffset(db, "claude", "last_scan_at", "2026-01-01T00:00:00Z");
    db.close();
    clock += 1001;
    expect(fn(storePath, "a")).toBe(2);
    expect(computes).toBe(2);
  });

  it("serves a stale result inside the TTL even though the store moved", () => {
    // The whole point: blackbox ingests continuously, so the store version moves
    // between renders and the pre-TTL cache never survived a single one. These are
    // trend aggregates — a minute of lag is invisible, a 40s recompute is not.
    let computes = 0;
    let clock = 0;
    const fn = memoByStoreVersion("t4", (_key: string) => ++computes, { ttlMs: 60_000, now: () => clock });
    expect(fn(storePath, "a")).toBe(1);
    const db = openStore(storePath);
    putOffset(db, "claude", "last_scan_at", "2026-01-02T00:00:00Z");
    db.close();
    clock += 59_000;
    expect(fn(storePath, "a")).toBe(1);
    expect(computes).toBe(1);
  });

  it("does not recompute after the TTL when the store did not actually move", () => {
    let computes = 0;
    let clock = 0;
    const fn = memoByStoreVersion("t5", (_key: string) => ++computes, { ttlMs: 1000, now: () => clock });
    expect(fn(storePath, "a")).toBe(1);
    clock += 5000;
    expect(fn(storePath, "a")).toBe(1);
    expect(computes).toBe(1);
  });

  it("treats a missing store as always-recompute rather than throwing", () => {
    let computes = 0;
    const fn = memoByStoreVersion("t3", () => ++computes);
    const missing = path.join(tmp.dir, "nope.db");
    expect(fn(missing)).toBe(1);
    expect(fn(missing)).toBe(2);
    expect(fs.existsSync(missing)).toBe(false);
  });
});
