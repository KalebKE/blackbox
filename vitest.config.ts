import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
  test: {
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    // Day/week buckets are LOCAL calendar days (both in SQL via
    // datetime(ts,'localtime') and in JS), so the suite must run in a fixed
    // zone or every date assertion moves with the machine. UTC keeps
    // fixtures readable — TZ-specific behavior gets its own explicit cases.
    env: { TZ: "UTC" },
  },
});
