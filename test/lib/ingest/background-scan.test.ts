import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { startBackgroundScan, STALENESS_MS } from "@/lib/ingest";
import { openStore, putOffset } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let storePath: string;

function stampClaude(iso: string) {
  const db = openStore(storePath);
  putOffset(db, "claude", "last_scan_at", iso);
  db.close();
}

beforeEach(() => {
  tmp = tmpDir("bg-scan");
  storePath = path.join(tmp.dir, "store.db");
});

afterEach(() => {
  tmp.cleanup();
});

describe("startBackgroundScan", () => {
  it("does not spawn when the store is fresh", () => {
    stampClaude(new Date().toISOString());
    let spawns = 0;
    const started = startBackgroundScan({
      storePath,
      spawner: () => {
        spawns++;
        return Promise.resolve();
      },
    });
    expect(started).toBe(false);
    expect(spawns).toBe(0);
  });

  it("spawns once for a stale store and returns without waiting", async () => {
    stampClaude(new Date(Date.now() - 10 * STALENESS_MS).toISOString());
    let spawns = 0;
    let settle: () => void = () => {};
    const pending = new Promise<void>((r) => {
      settle = r;
    });
    const spawner = () => {
      spawns++;
      return pending;
    };
    // returns immediately even though the child has not finished
    expect(startBackgroundScan({ storePath, spawner })).toBe(true);
    expect(spawns).toBe(1);
    // second call while the child is still running: no second spawn
    expect(startBackgroundScan({ storePath, spawner })).toBe(false);
    expect(spawns).toBe(1);
    settle();
    await pending;
    // child settled, store still stale (stub never stamps): spawns again.
    // This is the latch-reset regression guard — the v1 ensureFresh latch
    // wedged after its first pass and froze the dashboard for six days.
    expect(startBackgroundScan({ storePath, spawner })).toBe(true);
    expect(spawns).toBe(2);
  });
});
