# Blackbox

**The mission's flight recorder.** One dashboard for what a mixed agent fleet
burns and what it delivers: **tokens per story point**, **$/SP**, and per-model
**discipline signals** (does a model actually think and research when asked,
or guess from memory?).

Next.js 16 / TypeScript / better-sqlite3. Single page at
**http://localhost:4002** (4000 = litellm proxy, 4001 = skeleton-crew — never
touched). The previous Elixir/Phoenix implementation lives on the
`elixir-reference` branch; the canonical store schema is byte-compatible, so
the data carried over with zero migration.

## Running

```bash
npm install
npm run dev        # http://localhost:4002
```

Data refreshes on page load when the last scan is older than 2 minutes —
scans are offset-tracked and incremental, so there is no background daemon.
First-time (or after schema changes):

```bash
npm run backfill          # incremental
npm run backfill -- --full  # full restamp pass (dedup-idempotent)
```

## Databases

| DB | Access | Purpose |
|----|--------|---------|
| `~/.blackbox/blackbox.db` | read/write | Blackbox's OWN canonical store — the only db it writes. usage_events (immutable facts incl. cwd + v3 telemetry), work_units (story points), tag join tables, session_behavior, model_rates, ingest_offsets. |
| `~/.skeleton-crew/events.db` | **read-only** | Crew event store (WAL). Work units, outcome anchors, the model×complexity matrix. |

## Sources

| Source | What it reads | Telemetry captured |
|--------|--------------|--------------------|
| `claude` | `~/.claude/projects/**/*.jsonl` | tokens, thinking presence/depth¹, edits-without-read, cwd attribution |
| `codex` | `~/.codex/sessions/**/rollout-*.jsonl` | tokens incl. **reasoning tokens**, **requested effort** (turn_context), edits-without-read (approx.) |
| `git` | every tracqi repo (`~/.blackbox/repos.yaml` + cwd auto-discovery) | **the sole delivery record**: first-parent commits on the default branch → pointed work units (`**N SP**` marker → diff-size heuristic). `--fetch` backfills scan local AND origin refs, SHA-deduped |
| `litellm` | `~/.omega/blackbox-usage.jsonl` | proxy-side spend log (any model routed through the proxy); litellm's cost wins over rate tables |
| `lmstudio` | `~/.lmstudio/server-logs/**/*.log` | LM Studio's own per-completion records (id, model, usage incl. **reasoning tokens**) — zero client changes. Local usage is SHADOW-priced at market rates (pricing.yaml local section): shown per row and as the "Local Would-Cost" KPI, always excluded from real spend |
| push API | `POST /api/v1/{usage,work,tags}` | anything else — lmstudio, gastown, future pipelines |

Crew usage still flows in via worktree-attributed transcripts, and crew
quality analytics (outcome anchors, complexity matrix) still read events.db —
but crew *deliveries* are counted from git like everything else (the crew
work-unit scanner was retired; one ledger, zero double-count by construction).
Pointing is configurable (`~/.blackbox/points.yaml`) and tunable
(`npm run points:tune`).

¹ Newer harness versions redact thinking text (signature only) — presence
still counts; depth is only measurable for clear-text-era transcripts. The
dashboard's coverage matrix states exactly which signal each source can
report.

## Tagging

Spend groups by user-controlled **tags**, not a fixed lane enum. Raw facts are
immutable, so tags are always re-derivable (`npm run retag`). Precedence:

1. **Session tags** — `scripts/blackbox-tag --source claude --session $ID tag1 tag2`
   (pure file drop to `~/.blackbox/session-tags.jsonl`; also `POST /api/v1/tags`).
   Ship-only: blackbox never touches other tools' configs — wire it into your
   own SessionStart hook.
2. **Rules** — `~/.blackbox/rules.yaml`, ordered first-match-wins:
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

## Model discipline signals

Hard telemetry only (thresholds documented in `src/lib/discipline.ts`):

1. **Reasoning share × requested effort** (codex) — the refusal detector:
   asked for xhigh, delivered the same share as low.
2. **Thinking depth vs turn ratio** (claude) — presence + chars/turn
   (claude-code#42796 thresholds: ≥2000 healthy, <600 critical).
3. **Edits without prior read** (both) — 20-read-path window; 6% healthy /
   34% guessing anchors.
4. **Outcome anchors** (crew) — review/CI pass + rework; the calibration
   target for everything above.

## Tests & verification

```bash
npm test            # vitest — never touches real dbs (tmp fixtures per test)
npm run typecheck
npm run parity -- <elixir-parity.json>   # vs the Elixir reference's output
```

The TS port was gated on exact parity with the Elixir implementation over the
real store (fleet + per-tag/source/model totals byte-equal; see
`scripts/parity.ts`).

## Design

`docs/design/efficiency-handoff.md` + `efficiency-reference.dc.html` — the
dashboard is a pixel-faithful implementation of that handoff; the SVG chart
components in `src/components/charts.tsx` are direct ports of its renderers.
