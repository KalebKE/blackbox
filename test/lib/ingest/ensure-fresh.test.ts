import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { ensureFresh, STALENESS_MS } from "@/lib/ingest";
import { openStore, putOffset } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let storePath: string;

function stampClaude(iso: string) {
  const db = openStore(storePath);
  putOffset(db, "claude", "last_scan_at", iso);
  db.close();
}

beforeEach(() => {
  tmp = tmpDir("ensure-fresh");
  storePath = path.join(tmp.dir, "store.db");
});

afterEach(() => {
  tmp.cleanup();
});

describe("ensureFresh", () => {
  it("returns null without scanning when the last pass is fresh", async () => {
    stampClaude(new Date().toISOString());
    let calls = 0;
    const res = await ensureFresh({
      storePath,
      runner: () => {
        calls++;
        return [];
      },
    });
    expect(res).toBeNull();
    expect(calls).toBe(0);
  });

  it("scans again on a later call when the store is still stale", async () => {
    // The dashboard's only refresh path: every page load calls ensureFresh,
    // and any completed pass must leave the single-flight latch clear so the
    // NEXT stale load scans too. The v1 latch cleared itself before the
    // assignment stored the settled promise, so a process scanned exactly
    // once and then served stale data forever (observed: dashboard frozen at
    // 2026-07-23 for six days).
    stampClaude(new Date(Date.now() - 10 * STALENESS_MS).toISOString());
    let calls = 0;
    const runner = () => {
      calls++;
      return [];
    };
    await ensureFresh({ storePath, runner });
    expect(calls).toBe(1);
    // The stub runner never advances last_scan_at, so the store is still
    // stale; a second call must run a second pass.
    await ensureFresh({ storePath, runner });
    expect(calls).toBe(2);
  });
});
