# Blackbox setup

Blackbox turns local telemetry you already have — Claude Code transcripts,
Codex rollouts, LM Studio server logs, a litellm proxy log, and your git
history — into token-efficiency analytics: tokens per story point, $/SP,
delivery health, and model discipline signals. Everything runs locally; the
only network calls are `git fetch` (opt-in) and the optional rates audit.

**Shortcut: let an agent do this.** If you use Claude Code, open this repo
and say "configure blackbox for me" (the `configure-blackbox` skill walks the
agent through it). Codex and other agents: point them at this file — every
step below is deterministic and has a `--json` form.

## Quick start

```bash
git clone <this repo> && cd blackbox
npm install

npx blackbox init            # probe sources, write ~/.blackbox/config.yaml
npx blackbox scan --full --fetch   # backfill everything (fetches each repo)
npx blackbox doctor          # verify: every enabled source landed events

npm run dev                  # dashboard → http://localhost:4002
```

`npx blackbox <cmd>` and `npm run blackbox -- <cmd>` are equivalent — use the
latter if your environment doesn't link package bins.

The dashboard rescans on page load whenever data is older than 2 minutes
(offset-tracked, incremental) — there is no daemon to run.

## What init detects

`blackbox init` probes the default location of each source and writes a
commented `~/.blackbox/config.yaml`:

| Source | Default location | What it yields |
|---|---|---|
| claude | `~/.claude/projects/**/*.jsonl` | tokens, thinking signals, cwd attribution |
| codex | `~/.codex/sessions/**/rollout-*.jsonl` | tokens incl. reasoning, requested effort |
| antigravity | `~/.gemini/antigravity-cli/conversations/*.db` | per-call tokens incl. thinking and cache reads, model + effort, workspace attribution (interactive, print mode, Skeleton Crew workflow nodes, subagents) |
| lmstudio | `~/.lmstudio/server-logs/**/*.log` | per-completion usage incl. reasoning (shadow-priced) |
| litellm | `~/.omega/blackbox-usage.jsonl` | proxy spend log (needs a litellm CustomLogger writing it) |
| git | auto-discovered from usage cwds + `repos.include` | deliveries: first-parent commits → pointed work units |
| agent-events | `~/.blackbox/agent-events.jsonl` | agent lifecycle states + tool outcomes; opt in with `blackbox hooks install` |

Sources that aren't found are written with `enabled: false` — flip them on
later if you install the tool. Anything else can push over the localhost API
(`POST /api/v1/usage|work|tags`).

Agent-events is the one source that must be switched on deliberately, because
it is the only one that writes to another tool's configuration:
`blackbox hooks install` merges a hook group into `~/.claude/settings.json`
and `~/.codex/hooks.json` (backing them up, preserving any hooks you already
run, and removing only its own entries on `uninstall`). See the README section
for the event shape and the privacy boundary.

## The config file

One file: `~/.blackbox/config.yaml`. Every section is optional; a missing
section falls back to the legacy split files (`repos.yaml`, `rules.yaml`,
`points.yaml`) if you have them, else shipped defaults. Env vars always win.
The full commented reference is [`data/config.example.yaml`](../data/config.example.yaml).

| Section.key | Env override | Default | Notes |
|---|---|---|---|
| `store.db` | `BLACKBOX_STORE_DB` | `~/.blackbox/blackbox.db` | the only DB blackbox writes |
| `store.session_tags` | `BLACKBOX_SESSION_TAGS` | `~/.blackbox/session-tags.jsonl` | session-tag file drop |
| `sources.claude.root` | `BLACKBOX_CLAUDE_ROOT` | `~/.claude/projects` | |
| `sources.codex.root` | `BLACKBOX_CODEX_ROOT` | `~/.codex/sessions` | |
| `sources.antigravity.root` | `BLACKBOX_ANTIGRAVITY_ROOT` | `~/.gemini/antigravity-cli` | agy's state directory (read-only) |
| `sources.litellm.log` | `BLACKBOX_LITELLM_LOG` | `~/.omega/blackbox-usage.jsonl` | |
| `sources.lmstudio.logs` | `BLACKBOX_LMSTUDIO_LOGS` | `~/.lmstudio/server-logs` | |
| `sources.<name>.enabled` | — | `true` | `false` skips the scanner |
| `repos.include / exclude` | — | `[]` | pin/drop repos beyond cwd auto-discovery |
| `repos.since` | — | oldest usage event | backfill floor (ISO date) |
| `repos.authors` | — | `[]` (all authors) | commit-author email substring filter |
| `repos.names` | — | dir basename | display name per repo path (fixes basename collisions) |
| `repos.tag_aliases` | — | `{}` | pipeline repo_id → canonical repo tag |
| `models.aliases` | — | `{}` | collapse local deployment names to one model |
| `models.local_agents` | — | `[lmstudio, ollama]` | $0-in-reality agents (shadow-priced) |
| `tags.rules` | `BLACKBOX_RULES` (legacy file) | `[]` | ordered first-match-wins tag overrides |
| `points.mode` | — | `estimate` | pointing policy: `estimate` (diff heuristic) / `constant` (1/delivery) / `strict` (explicit only, else 0 SP) |
| `points` (ladder keys) | `BLACKBOX_POINTS` (file) | shipped ladder | normally lives in points.yaml via `blackbox tune --write`; inline ladder keys SHADOW it (`mode` alone doesn't) |
| `pricing.path` | `BLACKBOX_PRICING` | `data/pricing.yaml` | per-model $/M rates + local shadow rates |
| `store.agent_events` | `BLACKBOX_AGENT_EVENTS` | `~/.blackbox/agent-events.jsonl` | hook-dropped agent lifecycle events (`blackbox hooks install`) |
| `subscriptions` | — | `{}` | agent → plan id (e.g. `claude-code: claude-max-20x`, `antigravity: google-ai-ultra` — Google plans: `google-ai-plus`, `google-ai-pro`, `google-ai-ultra-developer`, `google-ai-ultra`); turns list-$ into effective-$ on the dashboard. Catalog cached at `~/.blackbox/subscription-plans.json` (`BLACKBOX_SUBS_CACHE`), refreshed by `blackbox rates --check` |
| `credit.planning` / `credit.review` | — | `0.25` / `0.25` | delivery-credit weight for non-implementing pipeline roles (0..1); implementing is pinned at 1.0 |
| `judge.url / model` | `BLACKBOX_JUDGE_URL/KEY` | localhost:4000, `gemini-flash` | optional LLM-as-judge |
| `integrations.skeleton_crew.desktop_root` | `BLACKBOX_EVENTS_DB` (db path) | `~/Library/Application Support/Skeleton Crew` (macOS), `~/.local/state/skeleton-crew` | optional Skeleton Crew desktop integration (workflow runs, sessions, merges), read-only; absent = everything interactive |
| `integrations.skeleton_crew.legacy_events_db` | `BLACKBOX_LEGACY_EVENTS_DB` | none | optional history from the retired legacy pipeline's store |
| `integrations.skeleton_crew.root` | — | `~/.skeleton-crew` | the retired legacy pipeline's directory; classifies its historical worktree paths |
| `agent_loop.bearer_token` | `BLACKBOX_AGENT_LOOP_TOKEN` | unset | Bearer token for Agent Loop ingestion/evidence API |
| `agent_loop.allow_loopback_unauthenticated` | `BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK` | `false` | explicit localhost-only development bypass; never enable behind a proxy/public listener |
| `agent_loop.otlp_max_body_bytes` | `BLACKBOX_OTLP_MAX_BODY_BYTES` | `67108864` | compressed and decompressed OTLP/HTTP request ceiling |

Config precedence everywhere: **env var > config.yaml section > legacy file >
default**. Legacy fallback is per-section: once a `repos:` section exists in
config.yaml, `repos.yaml` is ignored entirely (`doctor` lists shadowed files).
Migrating from split files: `blackbox config migrate --dry-run`, then without
`--dry-run`.

## CLI reference

```
blackbox init [--force] [--authors a,b] [--points-mode m] [--json]   first-run detection + config write
blackbox doctor [--json]                            health report; exit 1 on problems
blackbox config [--json]                            effective settings + provenance
blackbox config migrate [--dry-run] [--force]       consolidate legacy split files
blackbox scan [--full] [--fetch]                    run every ingest adapter once
blackbox retag                                      re-derive tags from stored facts
blackbox tag --source S --session ID tag1 [tag2…]   register session tags (also: scripts/blackbox-tag)
blackbox hooks status|print|install|uninstall [--provider p] [--dry-run]   agent lifecycle hooks
blackbox tune [--write]                             fit pointing buckets to labeled units
blackbox judge [--window N|all] [--limit N] [--model M] [--force]   optional LLM-as-judge
blackbox deliveries status|sync|assess|worker|group|link|correct|rebuild|retry [--json]
blackbox rates                                      audit local shadow rates vs LiteLLM's DB
blackbox parity <file>                              compare vs the Elixir reference output
```

## Common configuration tasks

**Two repos share a basename** (e.g. `~/work/app` and `~/mobile/app`): give
them display names, then `blackbox scan --full` to re-point deliveries:

```yaml
repos:
  names:
    ~/work/app: app-backend
    ~/mobile/app: app-ios
```

**Local model shows up under five names** (LM Studio deployment aliases):

```yaml
models:
  aliases:
    "9b": qwen/qwen3.5-9b     # "9b", "9b-1", "9b-test" → one row
```

`model:2`-style instance suffixes collapse automatically. After adding an
alias, existing rows keep their stored name — re-run `blackbox scan --full`
only ingests new events; a one-time
`UPDATE usage_events SET model=… WHERE model LIKE …` normalizes history.

**Price a local model at market rates** ("what would this cost hosted?"):
add it to `data/pricing.yaml` under the local-models section. Unpriced local
models cost $0 and contribute nothing to Would-Cost. `blackbox rates`
cross-checks your entries against LiteLLM's community pricing DB.

**Choose your pointing policy** — points are unitless; explicit `**N SP**`
markers and labels always win, the mode is only the fallback:

```yaml
points:
  mode: constant     # estimate (default) | constant (1/delivery) | strict (0 SP)
```

`estimate` trusts the diff-size heuristic (tunable); `constant` gives every
delivery 1 point (tokens/SP = tokens-per-delivery); `strict` refuses to
invent points — unpointed commits show as 0-SP deliveries. Changing mode
re-points only newly scanned commits; `blackbox scan --full` re-stamps
history. This setting applies to compatibility diff-size metrics; it does not
change the dashboard’s assessed complexity or expert-effort estimates.

**Count only your commits** in shared repos:

```yaml
repos:
  authors: [me@example.com]    # substring match on author email
```

**Custom tag buckets** (e.g. bucket all experiment work regardless of repo):

```yaml
tags:
  rules:
    - match: {cwd_glob: "*/experiments/*"}
      tags: [experiments]
```

Then `blackbox retag` — tags re-derive from immutable facts at any time.

## Verifying a setup

`blackbox doctor --json` is the contract: `ok: true` means every enabled
source's path exists, everything on disk has landed events in the store, the
last scan read every file (`read_errors` is empty — each entry names a file a
collector could not read, so its usage is missing), and pricing isn't stale. After a backfill you want, per enabled source,
`sources.<name>.events_in_store > 0`, and `store.work_units > 0` if any
discovered repo has commits since the backfill floor.

Windows note: paths and probing assume macOS/Linux (agent-host machines).

## Shared team deployment

For a shared server or a developer connecting to a team, use [TEAM.md](TEAM.md).
Keep the existing standalone setup for local-only use. Team mode requires explicit
configuration; installing an update never uploads history automatically.
