import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Per-test tmp dir; call the returned cleanup in afterEach. */
export function tmpDir(prefix = "blackbox-test"): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
