import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
const root = process.cwd();
await build({
  entryPoints: ["src/cli/index.ts"],
  outfile: "dist/cli.cjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  packages: "external",
  logLevel: "info",
});
const dest = "dist/connector";
await fs.rm(dest, { recursive: true, force: true });
await fs.mkdir(dest, { recursive: true });
await fs.copyFile(path.join(root, "LICENSE"), path.join(dest, "LICENSE"));
for (const folder of ["bin", "hooks", "data", "contracts"])
  await fs.cp(folder, path.join(dest, folder), {
    recursive: true,
    filter: (p) => !p.endsWith("historical-rate-corrections-2026-11-04.json"),
  });
await fs.mkdir(path.join(dest, "dist"), { recursive: true });
await fs.copyFile("dist/cli.cjs", path.join(dest, "dist/cli.cjs"));
const pkg = JSON.parse(await fs.readFile("package.json", "utf8"));
await fs.writeFile(
  path.join(dest, "package.json"),
  JSON.stringify(
    {
      name: "@blackbox/connector",
      version: pkg.version,
      description: pkg.description,
      license: pkg.license,
      engines: { node: ">=22" },
      bin: pkg.bin,
      dependencies: Object.fromEntries(
        Object.entries(pkg.dependencies).filter(
          ([k]) => !["next", "react", "react-dom"].includes(k),
        ),
      ),
    },
    null,
    2,
  ) + "\n",
);
await fs.writeFile(
  path.join(dest, "README.md"),
  (await fs.readFile(path.join(root, "docs/TEAM.md"), "utf8")).replace(
    "(TOOL-INTEGRATIONS.md)",
    "(docs/TOOL-INTEGRATIONS.md)",
  ),
);
await fs.mkdir(path.join(dest, "docs"), { recursive: true });
for (const file of [
  "TOOL-INTEGRATIONS.md",
  "agent-loop-telemetry-v1.md",
  "delivery-economics.md",
])
  await fs.copyFile(path.join(root, "docs", file), path.join(dest, "docs", file));
