<p align="center">
  <img src="assets/blackbox-icon.svg" alt="Blackbox Ledger mark: four spend bars, the outlier lit" width="140">
</p>

# Blackbox

**The mission's flight recorder.** One dashboard for what a mixed agent fleet
burns and what it delivers: **tokens per story point**, **$/SP**, and per-model
**discipline signals** (does a model actually think and research when asked,
or guess from memory?).

Next.js 16 / TypeScript / better-sqlite3. Single page at
**http://localhost:4002**. The previous Elixir/Phoenix implementation lives
on the `elixir-reference` branch; the canonical store schema is
byte-compatible, so the data carried over with zero migration.

ccusage/tokscale tell you what you burned. Blackbox adds the **value
dimension**: every delivery (git commit) is a pointed work unit, so spend
divides by output — per fleet, per tag, per model.

## What the dashboard shows

- **Fleet Efficiency** — tokens, spend, SP delivered, tokens/SP, $/SP,
  cache-hit ratio, and **Local Would-Cost** (what your $0 local-model usage
  would cost at market rates — never mixed into real spend).
- **Delivery Health** (DORA-style) — deliveries/day, change-failure rate
  (share of deliveries later needing a fix/revert touching the same files),
  median time-to-fix, waste share (SP and tokens sunk into rework), and
  $/delivery.
- **Per Tag / Per Model** — the same efficiency cut by your tag buckets
  (mode, repo, anything you define) and by model, with SP attributed to
  models by token share within each delivery's time segment.
- **Model × Complexity — Rework-Free Rate** — four heatmaps: by delivery
  size (SP), task type (conventional-commit prefix), dispersion (directories
  touched), and language. Shows where each model's work survives contact.
> **Day buckets are LOCAL calendar days.** Timestamps are stored as the
> sources write them (UTC); bucketing on the raw string booked US evening work
> to the next day's bar. Every daily/weekly aggregate converts with
> `datetime(ts,'localtime')`, and the SQL window cuts at local midnight so the
> charts and the KPI row cover exactly the same range.

- **Model Health Signals** — unified **reasoning intensity** per model
  (reasoning tokens ÷ output; measured where the harness reports it, hollow
  markers where it's estimated from output-token differentials),
  edits-without-read rate, and pipeline outcome anchors.
- **Ratchet Effect** — weekly edits-without-read rate per repo (Claude
  sessions only; the codex approximation would read as false health), with
  dashed markers where the repo promoted agent rules (any commit touching
  `docs/agent-rules.md`, found by the git scanner — a `--full` rescan
  backfills past promotions). Shows whether promoted guidance changed
  measured behavior.

## Story points

Points are **unitless** — blackbox never interprets them, it only divides
tokens/$ by them. The deliverable IS the commit: every first-parent commit on
a repo's default branch becomes a work unit. Explicit `**N SP**` markers and
labels (push API) always win; what happens when you said nothing is **your
policy** (`points.mode` in config.yaml, or `blackbox init --points-mode …`):

- **estimate** (default) — the diff-size heuristic (files/lines bucket
  ladders, tunable against your own labeled units via `blackbox tune
  --write`, ≥20 samples).
- **constant** — every delivery = 1 point; tokens/SP is pure
  tokens-per-delivery, assumption-free for teams that don't point.
- **strict** — no fallback; unpointed commits stay visible as 0-SP
  deliveries and contribute nothing to /SP math.

Rework detection then stamps any delivery that a later fix/revert touches —
that single verifier drives Delivery Health and all four matrices.

## Setup

```bash
npm install
npx blackbox init                  # detect your telemetry sources → ~/.blackbox/config.yaml
npx blackbox scan --full --fetch   # backfill everything
npx blackbox doctor                # verify each source landed events
npm run dev                        # http://localhost:4002
```

Full guide (config reference, common tasks, agent-executable):
**[docs/SETUP.md](docs/SETUP.md)**. Claude Code users can just say
"configure blackbox for me" — the `configure-blackbox` skill drives the same
flow. `blackbox help` lists every command.

Data refreshes on page load when the last scan is older than 2 minutes —
scans are offset-tracked and incremental, so there is no background daemon.

## Configuration

One file: `~/.blackbox/config.yaml` (commented reference:
[`data/config.example.yaml`](data/config.example.yaml)). Precedence for every
setting: **env var > config.yaml > legacy split file > shipped default**.
`blackbox config` prints the effective settings with per-key provenance;
`blackbox config migrate` consolidates legacy `repos.yaml`/`rules.yaml`.

## CLI

```
blackbox init [--force] [--authors a,b] [--json]   detect sources → write config.yaml
blackbox doctor [--json]                            health report; exit 1 on problems
blackbox config [--json] | config migrate           settings + provenance | consolidate legacy
blackbox scan [--full] [--fetch]                    run every ingest adapter once
blackbox retag                                      re-derive all tags from stored facts
blackbox tag --source S --session ID tag1…          register session tags
blackbox hooks status|print|install|uninstall        agent lifecycle hooks (Claude Code + Codex)
blackbox tune [--write]                             fit pointing buckets to labeled units
blackbox judge [--window N|all] [--model M]         optional LLM-as-judge (calibration-gated)
blackbox rates                                      audit local shadow rates vs LiteLLM's DB
blackbox parity <file>                              compare vs the Elixir reference
```

`npx blackbox <cmd>` ≡ `npm run blackbox -- <cmd>`. Old `npm run backfill`
style names remain as aliases.

## Databases

| DB | Access | Purpose |
|----|--------|---------|
| `~/.blackbox/blackbox.db` | read/write | Blackbox's OWN canonical store — the only db it writes. usage_events (immutable facts incl. cwd + v3 telemetry), work_units (story points), tag join tables, session_behavior, repo_events (v6: dated per-repo config events from git), model_rates, ingest_offsets. |
| `<skeleton_crew root>/events.db` | **read-only** | Optional pipeline integration (`integrations.skeleton_crew.root`, default `~/.skeleton-crew`). Outcome anchors + exact WI→repo attribution. Absent = everything counts as interactive; that's fine. |

## Sources

| Source | What it reads | Telemetry captured |
|--------|--------------|--------------------|
| `claude` | `~/.claude/projects/**/*.jsonl` | tokens, thinking presence/depth¹, edits-without-read, cwd attribution |
| `codex` | `~/.codex/sessions/**/rollout-*.jsonl` | tokens (**reasoning subtracted from output** — the Responses API nests it, so storing both double-billed it), **requested effort** (turn_context), edits-without-read (approx.) |
| `git` | your repo estate (cwd auto-discovery + `repos.include`) | **the sole delivery record**: first-parent commits on the default branch → pointed work units (`**N SP**` marker → diff-size heuristic), plus rules-promoted repo events for commits touching `docs/agent-rules.md`. `--fetch` backfills scan local AND origin refs, SHA-deduped |
| `litellm` | `~/.omega/blackbox-usage.jsonl` | proxy-side spend log (any model routed through the proxy); litellm's cost wins over rate tables |
| `lmstudio` | `~/.lmstudio/server-logs/**/*.log` | LM Studio's own per-completion records (id, model, usage incl. **reasoning tokens**) — zero client changes. Local usage is SHADOW-priced at market rates (pricing.yaml local section): shown per row and as the "Local Would-Cost" KPI, always excluded from real spend |
| `agent-events` | `~/.blackbox/agent-events.jsonl` (harness hooks) | **agent lifecycle**: what the agent was DOING — thinking, coding, reading, running a test/build/commit, waiting on permission — plus whether each tool call succeeded. Opt in with `blackbox hooks install` |
| push API | `POST /api/v1/{usage,work,tags}` | anything else — lmstudio, gastown, future pipelines |

Pipeline usage (skeleton-crew integration) still flows in via
worktree-attributed transcripts, and its quality analytics read events.db —
but *deliveries* are counted from git like everything else (one ledger, zero
double-count by construction). Pointing is configurable
(`~/.blackbox/points.yaml`) and tunable (`blackbox tune --write`).

¹ Newer harness versions redact thinking text (signature only) — presence
still counts; depth is estimated from output-token differentials and drawn
hollow on the dashboard. `GET /api/v1/discipline` reports exactly which
signal each source can measure vs estimate.

## Tagging

Spend groups by user-controlled **tags**, not a fixed lane enum. Raw facts are
immutable, so tags are always re-derivable (`npm run retag`). Precedence:

1. **Session tags** — `blackbox tag --source claude --session $ID tag1 tag2`
   (pure file drop to `~/.blackbox/session-tags.jsonl`; `scripts/blackbox-tag`
   is the zero-dependency POSIX twin for hooks; also `POST /api/v1/tags`).
   Wire it into your own SessionStart hook; blackbox only edits another
   tool's config when you explicitly run `blackbox hooks install` (below).
2. **Rules** — config.yaml `tags.rules` (legacy `~/.blackbox/rules.yaml`),
   ordered first-match-wins:
   ```yaml
   - match: {cwd_glob: "*/.skeleton-crew/worktrees/*"}
     tags: [skeleton-crew]
   - match: {model: "gemini-*"}
     tags: [lmstudio]
   ```
3. **Defaults** — every tag is a TWO-SIDED bucket (mode + repo, one lowercase
   vocabulary shared with work units): crew worktrees → `[skeleton-crew,
   <repo>]`, interactive sessions inside a repo → `[interactive, <repo>]`,
   oversight dirs → `[oversight]`, no-cwd sources → source name. Git work
   units carry `[<repo>, interactive|skeleton-crew]` (mode via crew-merge
   proximity), so per-tag tokens/SP and $/SP are meaningful.

## Agent lifecycle events (hooks)

Everything else in blackbox is reconstructed after the fact. Hooks record what
an agent was doing **while it was doing it**, so later analysis can ask what a
dollar or a delivery was actually spent on.

```
blackbox hooks status      # what is wired up right now
blackbox hooks print       # the JSON, to paste into your own config
blackbox hooks install     # merge it into Claude Code + Codex for you
blackbox hooks uninstall   # take only blackbox's entries back out
```

`install` is the one place blackbox writes to another tool's config
(`~/.claude/settings.json`, `~/.codex/hooks.json`), so it behaves like a
guest: it appends a group alongside whatever hooks you already run, identifies
its own entries by marker rather than by position, backs the file up first,
refuses to rewrite a config it cannot parse, and copies the emitter to
`~/.local/share/blackbox/` so moving this repo cannot break your harness.
`--dry-run` shows the diff without writing. Running sessions start emitting on
their next tool call.

Each hook appends one line (`BLACKBOX_AGENT_EVENTS` to relocate):

```json
{"v":1,"id":"9b49…","provider":"claude","session_id":"…","agent_id":"main",
 "event":"PostToolUse","tool":"Bash","state":"success","activity":"test",
 "success":true,"ms":1786251101761,"ts":"2026-08-09T04:51:41Z","cwd":"/repo"}
```

**Classes, never content.** Prompts, command strings, tool arguments and tool
output never leave the hook process — it classifies in memory and writes only
the class (`test`, `commit`, `edit`). The emitter is fail-open by
construction: one second of timeout, everything in a try/except, always exit
0, no stderr. Missing telemetry is always preferable to a stalled agent.

`state` is the derived phase (`thinking`, `planning`, `researching`, `coding`,
`running`, `waiting`, `success`, `failure`, `idle`, `end`); `activity` is the
finer class (`edit`, `read`, `test`, `build`, `commit`, `install`,
`permission`, `subagent`…) and is carried on BOTH the announcement
(`PreToolUse`) and the completion (`PostToolUse` / `PostToolUseFailure`), so
"did that commit fail?" is answerable. The raw `event` and `tool` are stored
alongside, so analysis that disagrees with the classification can re-derive
from ground truth without re-collecting.

Failures arrive under their own event name: Claude Code fires
`PostToolUseFailure` INSTEAD OF `PostToolUse`, so anything scoring runs must
count both — `RUN_COMPLETION_EVENTS` in `src/lib/agent-activity.ts` is the one
place that list lives.

Outcomes are read from whatever the harness actually reports. Claude Code
reports no exit code at all: measured across 3,768 successful and 346 failed
tool results, it returns a `{stdout, stderr, …}` object on success and an
`"Error: Exit code N"` string on failure. A rejected permission prompt, an
interrupted command, or another tool's hook erroring out yield **no verdict**
rather than a failure — none of them is the agent's test failing.

Nothing renders on the dashboard yet, by design: a process signal earns a
panel here only once it correlates with an outcome (see Model Health Signals).
The first candidate is local test/build first-pass rate per model — an
outcome, not a proxy, and independent of both git and the pipeline's CI.

## Push API (localhost)

```bash
curl -sS localhost:4002/api/v1/usage -H 'content-type: application/json' -d '{
  "dedup_key": "lmstudio:2026-07-22:42", "source": "lmstudio",
  "model": "qwen3", "input_tokens": 1200, "output_tokens": 800,
  "reasoning_tokens": 300, "requested_effort": "high",
  "cost_usd_reported": 0.0, "tags": ["lmstudio", "spike"]
}'
curl -sS localhost:4002/api/v1/work -H 'content-type: application/json' -d '{
  "source": "gastown", "ref": "gt-42", "label": "medium", "tags": ["gastown"]
}'
```

Duplicates are idempotent (`{"status":"duplicate"}`); invalid payloads → 422
with per-field errors. `GET /api/v1/discipline?window=30` returns the full
model-discipline structure as JSON.

For orchestrators, the versioned Agent Loop API is a separate authenticated
boundary: `POST /api/v1/observations/batch`, `GET /api/v1/observations/schema`,
standard OTLP/HTTP `POST /v1/logs` and `POST /v1/traces`, and
`GET /api/v1/evidence/arms`. The generic `/agent-loops` dashboard renders
the same projections and routing evidence. The contract records the
initial routing decision, all retry/escalation resources, terminal outcome,
and delayed quality without a shared database or compile-time dependency. See
[`docs/agent-loop-telemetry-v1.md`](docs/agent-loop-telemetry-v1.md) for the
contract, cost semantics, auth, fixtures, and OpenAPI document.

## Model discipline signals

Hard telemetry only (thresholds documented in `src/lib/discipline.ts`):

1. **Reasoning intensity** — one scale across harnesses: reasoning tokens ÷
   output tokens. Measured for sources that report reasoning tokens (codex,
   lmstudio); estimated for claude via output-token differential (hollow on
   the dashboard). Cross-referenced with **requested effort** (codex) — the
   refusal detector: asked for xhigh, delivered the same share as low.
2. **Thinking depth vs turn ratio** (claude) — presence + chars/turn
   (claude-code#42796 thresholds: ≥2000 healthy, <600 critical).
3. **Edits without prior read** (claude + codex) — 20-read-path window;
   6% healthy / 34% guessing anchors. File CREATIONS are excluded from both
   sides of the ratio and tracked separately as `writes_new`: nothing existed
   to read, so counting them as cold edits measured scaffolding volume rather
   than discipline (it was the metric's single largest distortion — the
   fleet-wide rate fell from ~45% to ~16% when they were separated out).
   The companion "creation share" line says which kind of week it was.
4. **Outcome anchors** (pipeline) — review/CI pass + rework; the calibration
   target for everything above. The optional LLM-as-judge (`blackbox judge`)
   is gated on agreeing with this ground truth before it may surface.

## Dashboard order

The page leads with output, not volume: **Cost of Output** ($/clean delivery,
weekly trend, waste/unshipped) → **Which Arm Earns Its Rate** (budget-slice
heatmap + Two Ways to Win) → spend anatomy (mode split, cache economics,
token volume) → **Size & Volume** (fleet totals and diff-size points,
deliberately demoted — size is not output) → per-tag/per-model tables →
rework matrices (type/dispersion/language; the by-size matrix was removed as
circular) → behavior signals → coverage. Reasoning Intensity was retired
from the page until it demonstrates correlation with outcomes; the function
remains in the library.

## Cost of output, and comparing against skeleton-crew

`$ / size pt` divides by **diff-size buckets** (files and lines changed). It
sizes work; it does not measure output. A large mechanical rename and a subtle
concurrency fix of the same length are the same number of size points. The
ladder is mirrored byte-for-byte with skeleton-crew's `Crew.Corpus`
(`corpus.ex` `@files_buckets` / `@lines_buckets`), so both systems agree on
what a realized point is — **do not change one side's bucket edges without the
other**, and the same goes for the rework rule (`stampRework` ↔
`Crew.Corpus.Rework`). Neither has a compile-time link; a silent divergence
just makes the two calibration surfaces incomparable.

**Cost of Output** is the output measure. A COMPLETION is a git delivery; it is
CLEAN when the rework verifier left it alone (no fix or revert touched its
files within 7 days). The headline is window spend ÷ clean deliveries, so
failures stay in the numerator — spend on abandoned attempts, dead ends and
reworked deliveries cannot be averaged away. Deliveries younger than the
verifier window are PENDING and excluded from the rate rather than assumed
clean, which is what the old change-failure-rate silently did.

**Which Arm Earns Its Rate** plots each (model, effort) arm on two axes: clean
rate against cost per clean delivery. An arm is only beaten when another is
BOTH cheaper and cleaner, so the frontier is the recommendation and everything
off it is strictly dominated. Difficulty is bucketed by DISPERSION (distinct
directories touched), never by size points — bucketing by the estimator's own
output would rank arms by the metric under test.

**Credit follows the work.** A delivery's credit is split across models by
role-weighted token share: implementing work (and interactive sessions)
counts at full weight; planning-ish and review-ish pipeline nodes count at
0.25 by default (`credit:` in config.yaml). The role comes from the crew
worktree path (`…-auto-implementing`). Dollars are never weighted — spend is
real regardless of role; the weights only decide who a delivery is credited
to. A segment whose every event is down-weighted to zero falls back to raw
token shares.

**Effective dollars.** Every price above is a LIST price, and both major
agents here are subscription-billed — list-$ is an upper bound, not cash.
Declare what you actually pay in `config.yaml` and the dashboard adds the
effective lane:

```yaml
subscriptions:
  claude-code: claude-max-20x   # plan ids from the community catalog
  codex: chatgpt-pro
```

Plan fees come from <https://www.aipricing.guru/subscriptions.json> (cached at
`~/.blackbox/subscription-plans.json`, refreshed by `blackbox rates --check`;
env `BLACKBOX_SUBS_CACHE`). Effective spend = each configured agent's monthly
fee prorated over the window, plus everything unconfigured at list. Cost of
Output gains **Effective Spend** and **Effective $ / Clean** KPIs plus a
per-agent leverage line (list-$ ÷ fee — how much list-priced usage the flat
fee bought), and the Two Ways to Win dots move to effective price with a
faint ring left at list. Unconfigured, the page stays list-only with its
"read $ as at most" caveat.

### These numbers are independent of skeleton-crew, on purpose

Blackbox derives all of the above from sources it owns: git history, its own
transcripts, its own rate table. It does **not** read the pipeline's
conclusions. Crew's own corpus scans the same git history independently
(`git_scan.ex` — "BlackBox reports efficiency; the pipeline optimizes for
itself"). That means the two can be compared rather than one restating the
other:

| blackbox | skeleton-crew | expect |
|---|---|---|
| `$ / clean delivery` | `$ / merged issue` (`mix crew.arms`) | same order; crew's is per-issue, blackbox's per-commit |
| clean rate (rework verifier) | clean-review rate (`impl_visits <= 1`) | DIFFERENT definitions — rework vs review bounce-back — so expect different levels that move together |
| arm frontier | `Crew.Arms` matrix | agreement is evidence; disagreement is a question worth asking, not a bug |

Both are observational. Neither randomizes which arm gets which task, so repo
mix and calendar era are confounds in both — crew documents this in
`docs/model-routing.md` and the same caveat is printed on blackbox's chart.

## Tests & verification

```bash
npm test            # vitest — never touches real dbs (tmp fixtures per test)
npm run typecheck
npx blackbox parity <elixir-parity.json>   # vs the Elixir reference's output
```

The TS port was gated on exact parity with the Elixir implementation over the
real store (fleet + per-tag/source/model totals byte-equal; see
`src/cli/commands/parity.ts`).

## Design

`docs/design/efficiency-handoff.md` + `efficiency-reference.dc.html` — the
dashboard is a pixel-faithful implementation of that handoff; the SVG chart
components in `src/components/charts.tsx` are direct ports of its renderers.

## License

Apache-2.0.
