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
- Tests: `npm test` (vitest; never touches real databases). Types:
  `npm run typecheck`.
- Dashboard: `npm run dev` → http://localhost:4002. Ports 4000/4001 belong
  to other services on the original author's machine — never bind them.
