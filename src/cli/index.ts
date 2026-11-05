/**
 * blackbox — token-efficiency analytics CLI.
 *
 * Setup:    init, doctor, config, config migrate
 * Ingest:   scan, retag, tag
 * Analysis: tune, judge, rates, parity
 *
 * Every command supports being run as `npx blackbox <cmd>` or
 * `npm run blackbox -- <cmd>`. Dashboard: `npm run dev` (port 4002).
 */

const COMMANDS: Record<string, { load: () => Promise<{ run: (argv: string[]) => Promise<number> }>; help: string }> = {
  telemetry: {load:()=>import("./commands/telemetry"),help:"Import usage from any coding tool: import --file batch.json|- [--json]"},
  connect: {load:()=>import("./commands/connect"),help:"Connect a machine to a shared team server"},
  disconnect: {load:()=>import("./commands/disconnect"),help:"Revoke this machine and stop uploads"},
  collector: {load:()=>import("./commands/collector"),help:"Background telemetry: install|run|status|retry|uninstall"},
  mcp: {load:()=>import("./commands/mcp"),help:"Run the local stdio MCP server"},
  team: {load:()=>import("./commands/team"),help:"Team server worker and selected-repository history import"},
  history: {
    load: () => import("./commands/history"),
    help: "PR-only historical reassessment: status | import --dir DIR --budget USD | worker --run-id ID [--workers N] [--priority-linked] | resume --run-id ID [--budget USD] [--retry-transient] [--json]",
  },
  efficiency: {load: () => import("./commands/efficiency"), help: "Cached efficiency summary: status|refresh|worker"},
  deliveries: {
    load: () => import("./commands/deliveries"),
    help: "GitHub delivery economics: status | providers | sync | assess | worker | group | link | correct | rebuild | retry [--json]",
  },
  init: {
    load: () => import("./commands/init"),
    help: "detect sources and write ~/.blackbox/config.yaml  [--force] [--authors a,b] [--points-mode m] [--json]",
  },
  doctor: {
    load: () => import("./commands/doctor"),
    help: "health report (config, store, sources, repos)  [--json]; exit 1 on problems",
  },
  config: {
    load: () => import("./commands/config"),
    help: "effective settings + provenance  [--json] | config migrate [--dry-run] [--force]",
  },
  scan: {
    load: () => import("./commands/scan"),
    help: "run every ingest adapter once  [--full] [--fetch]",
  },
  retag: {
    load: () => import("./commands/retag"),
    help: "re-derive all tags from stored facts + current rules",
  },
  hooks: {
    load: () => import("./commands/hooks"),
    help: "agent lifecycle hooks: status | print | install | uninstall  [--provider p] [--dry-run] [--json]",
  },
  tag: {
    load: () => import("./commands/tag"),
    help: "register session tags  --source S --session ID tag1 [tag2…]",
  },
  tune: {
    load: () => import("./commands/tune"),
    help: "fit pointing buckets against label-pointed units  [--write]",
  },
  judge: {
    load: () => import("./commands/judge"),
    help: "LLM-as-judge over deliveries  [--window N|all] [--limit N] [--model M] [--force]",
  },
  rates: {
    load: () => import("./commands/rates"),
    help: "pricing: --check [--json] live drift + unpriced models (exit 1 on drift); --apply [--backfill-initial] writes dated rows; bare = local shadow-rate audit",
  },
  parity: {
    load: () => import("./commands/parity"),
    help: "compare metrics against an Elixir-reference parity JSON  <file>",
  },
};

function printHelp(): void {
  console.log("usage: blackbox <command> [options]\n\ncommands:");
  const w = Math.max(...Object.keys(COMMANDS).map((c) => c.length));
  for (const [name, meta] of Object.entries(COMMANDS)) {
    console.log(`  ${name.padEnd(w)}  ${meta.help}`);
  }
  console.log("\ndashboard: npm run dev  (http://localhost:4002; -p N to change)");
  console.log("docs: docs/SETUP.md · agent setup: .claude/skills/configure-blackbox");
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    process.exit(cmd ? 0 : 1);
  }
  const entry = COMMANDS[cmd];
  if (!entry) {
    console.error(`unknown command: ${cmd}\n`);
    printHelp();
    process.exit(1);
  }
  const mod = await entry.load();
  process.exit(await mod.run(rest));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
