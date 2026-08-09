# Agent notes — blackbox

Setting this project up on a new machine: follow **docs/SETUP.md** — it is
written to be agent-executable (deterministic steps, `--json` output on every
command). Claude Code users have the same flow packaged as the
`configure-blackbox` skill (`.claude/skills/configure-blackbox/SKILL.md`).

Key facts:
- CLI: `npm run blackbox -- <cmd>` (or `npx blackbox <cmd>`). Start with
  `doctor --json`.
- Config: one file, `~/.blackbox/config.yaml` (reference:
  `data/config.example.yaml`). Env vars > config.yaml > legacy split files >
  defaults.
- Pricing: exact per-model rates live in `model_rates` and are DATED —
  `blackbox rates --check [--json]` reports live drift + models billed at a
  borrowed rate (exit 1 on findings); `--apply` writes a new dated row rather
  than overwriting, so history keeps the price that was in force. Daily
  schedule: `scripts/install-rates-agent.sh`. `data/pricing.yaml` is only the
  family-level floor for models absent from the upstream DB.
- Tests: `npm test` (vitest; never touches real databases). Types:
  `npm run typecheck`.
- Dashboard: `npm run dev` → http://localhost:4002. Ports 4000/4001 belong
  to other services on the original author's machine — never bind them.
