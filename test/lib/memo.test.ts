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

  it("recomputes after the store file changes", () => {
    let computes = 0;
    const fn = memoByStoreVersion("t2", (key: string) => {
      computes++;
      return computes;
    });
    expect(fn(storePath, "a")).toBe(1);
    // any write bumps the store version (file/wal stat changes)
    const db = openStore(storePath);
    putOffset(db, "claude", "last_scan_at", "2026-01-01T00:00:00Z");
    db.close();
    expect(fn(storePath, "a")).toBe(2);
    expect(computes).toBe(2);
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
