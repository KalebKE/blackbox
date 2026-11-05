#!/usr/bin/env node
// blackbox CLI shim — runs the TypeScript CLI through the repo-local tsx.
// Kept dependency-free and CJS so it works from any node ≥ 18 without a
// build step; publishing later just repoints this at a compiled dist/.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const root = path.join(__dirname, "..");
process.env.BLACKBOX_PACKAGE_ROOT ??= root;
const fs = require("node:fs");
if (fs.existsSync(path.join(root,"dist","cli.cjs")) && !fs.existsSync(path.join(root,"src","cli","index.ts"))) { require(path.join(root,"dist","cli.cjs")); } else {
let tsxCli;
try {
  tsxCli = require.resolve("tsx/cli", { paths: [root] });
} catch {
  console.error(
    "blackbox: tsx not found — run `npm install` in the blackbox repo first",
  );
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  [tsxCli, path.join(root, "src", "cli", "index.ts"), ...process.argv.slice(2)],
  { stdio: "inherit" },
);
process.exit(result.status ?? 1);

}
