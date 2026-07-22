# Blackbox

**The mission's flight recorder.** Skeleton Crew flies the SDLC pipeline;
Blackbox records what it burned — cost and quality analytics, read-only, over
Skeleton Crew's event store.

Blackbox is a standalone Phoenix app. The headline page reads blackbox's own
canonical store (`~/.blackbox/blackbox.db`); the two ported pages read
skeleton-crew's event store read-only:

- **`/`** — the efficiency dashboard: fleet tokens-per-story-point and $/SP over
  any source (claude/codex transcripts, skeleton-crew, and anything posted to the
  push API), with a per-tag breakdown and a tag filter.
- **`/ledger`** — pipeline cost & efficiency (spend, tokens, tokens-per-story-point,
  vendor split, model × complexity success matrix, rework rates, RTK savings).
- **`/vitals`** — pipeline health (behavioral signals, per-node failure rates,
  stuck work items, PR guardian, decomposition, event-store size).

## Read-only, always

Blackbox is a **pure reader** of Skeleton Crew's SQLite event store at
`~/.skeleton-crew/events.db` (WAL mode, safe for cross-process reads). It
**NEVER writes that database** and never emits events. It does not run the
EventStore / Projector / PubSub machinery — it only reads the projection tables
Skeleton Crew already maintains. All access to the events.db is funnelled
through a single read-only boundary, `Blackbox.DB.with_conn/1`
(`Blackbox.Sqlite.open_readonly/1`).

The one external side effect is the optional `rtk cc-economics` shell-out
(`Blackbox.RTK`) for Claude cost/savings — it reads `rtk`'s own `history.db`
read-only and degrades gracefully (typed state + empty result) when `rtk` is
absent.

## Running

```bash
mix setup          # deps.get (no asset pipeline — static CSS/JS is checked in)
mix phx.server     # http://localhost:4002
```

Port **4002** (4000 = litellm proxy, 4001 = skeleton-crew — never touched).

## Configuration

| Key | Default | Purpose |
|-----|---------|---------|
| `config :blackbox, :events_db_path` | `~/.skeleton-crew/events.db` | The Skeleton Crew event store to read. Overridden per-test to a tmp fixture DB. |
| `config :blackbox, :store_db_path` | `~/.blackbox/blackbox.db` | Blackbox's OWN canonical store — the only DB it writes. |
| `config :blackbox, :rules_path` | `~/.blackbox/rules.yaml` | Tag resolution rules (ordered list). Missing = shipped defaults. |
| `config :blackbox, :session_tags_path` | `~/.blackbox/session-tags.jsonl` | JSONL file drop the `blackbox-tag` hook appends to. |
| `config :blackbox, :litellm_log_path` | `~/.omega/blackbox-usage.jsonl` | litellm proxy spend log (see below). |
| `config :blackbox, :skip_cost_sync` | `false` (`true` in test) | Skip the `rtk` shell-out. |
| `config :blackbox, :rtk_path` | `/opt/homebrew/bin/rtk` | `rtk` binary location. |
| `config :blackbox, :rtk_history_db` | `~/Library/Application Support/rtk/history.db` | RTK savings source. |

## Tests

```bash
mix test
```

Tests never touch the real events.db. Each test seeds a per-test tmp SQLite
fixture (`Blackbox.FixtureDB`) with direct SQL against the exact projection
tables the queries read, and points `:events_db_path` at it for the duration of
the test.

## Tagging

Blackbox groups spend by **tags**, not a fixed lane enum. Tags are a
user-controlled vocabulary; the raw usage facts stay immutable so tags are always
re-derivable.

### Facts vs derived tags

Each `usage_events` row stores immutable facts — `ts, source, session_id, cwd,
model, project, tokens…`. Tags live in a separate `usage_event_tags` join table
and are **derived** at ingest. Because the facts never change, editing the
vocabulary and re-running `mix blackbox.retag` re-tags everything without
re-reading a single transcript.

### Precedence

For each event, tags resolve in this order (first hit wins):

1. **Explicit session tags** — a registration for the event's `(source,
   session_id)` (via the hook script or `POST /api/v1/tags`).
2. **Rules file** — the first matching rule in `~/.blackbox/rules.yaml`.
3. **Shipped defaults** — the historical lane attribution: crew worktree `cwd` →
   `[skeleton-crew]`, oversight dirs → `[oversight]`, everything else →
   `[interactive]`.

### `rules.yaml`

Path from `config :blackbox, :rules_path` (default `~/.blackbox/rules.yaml`). An
ordered list; the first rule whose match conditions **all** hold wins. Match
keys: `cwd_glob` and `model` (shell globs — `*`/`?`), `source` and `project`
(exact). A missing file means "defaults only"; an unparseable file logs one
warning and falls back to defaults. Parsed rules are cached and re-read on mtime
change.

```yaml
- match: {cwd_glob: "*/.skeleton-crew/worktrees/*"}
  tags: [skeleton-crew]
- match: {model: "gemini-*"}
  tags: [lmstudio]
- match: {source: codex, project: billFold}
  tags: [interactive, billfold]
```

### The `blackbox-tag` hook (ship-only — not installed)

`priv/scripts/blackbox-tag` appends a JSON line to
`$BLACKBOX_DIR/session-tags.jsonl` (default `~/.blackbox`). It is a pure file drop
— no running server required — that the session-tags scanner ingests into
`session_tags`. Tags are restricted to `[a-zA-Z0-9._-]`.

```sh
blackbox-tag --source claude --session "$CLAUDE_SESSION_ID" skeleton-crew billfold
```

**This hook is NOT installed by default** — blackbox never touches
`~/.claude/settings.json` or any other tool's config. To wire it up yourself:

- **Claude Code** — add a `SessionStart` hook to `~/.claude/settings.json`:
  ```json
  {
    "hooks": {
      "SessionStart": [
        {"hooks": [{"type": "command",
          "command": "/path/to/blackbox/priv/scripts/blackbox-tag --source claude --session \"$CLAUDE_SESSION_ID\" interactive"}]}
      ]
    }
  }
  ```
- **Codex** — call the same script from your `~/.codex` session-start hook with
  `--source codex --session "$CODEX_SESSION_ID"`.
- **skeleton-crew HookGenerator** — emit a session-start step invoking
  `blackbox-tag --source skeleton-crew --session "$WORK_ITEM_ID" <tags>`.

### `mix blackbox.retag`

Re-derives all tag tables from stored facts + the current `session_tags` and
`rules.yaml`. Events with NULL `cwd` (pre-v2 rows) keep their migration-derived
tags unless a session-tags row matches. Idempotent; the raw tables are untouched.

```bash
mix blackbox.retag
```

## litellm proxy source

Any model routed through a litellm proxy — cloud or local (ollama, LM Studio's
OpenAI-compatible server, llama.cpp) — is captured proxy-side, not per-vendor.
The proxy half lives outside this repo: `~/.omega/blackbox_logger.py` is a
litellm `CustomLogger` registered in `~/.omega/litellm-config.yaml`
(`litellm_settings: callbacks: blackbox_logger.proxy_handler_instance`) that
appends one JSON line per successful completion to
`~/.omega/blackbox-usage.jsonl` (model, tokens, litellm's computed `cost_usd`,
`litellm_call_id`). `Blackbox.Ingest.Litellm` scans that file offset-tracked.
Proxy events have no cwd/session, so they tag as `litellm` by default — add a
rules entry (e.g. `match: {model: "gemini-*"}`) to re-vocabulary them; litellm's
reported cost takes precedence over rate-table pricing.

## Push API (localhost)

The universal integration path — any producer (lmstudio, gastown, a future
pipeline) posts usage/work/tags as JSON. The endpoint binds localhost by default.

```bash
# A usage event (dedup_key idempotent; duplicate → 200 {"status":"duplicate"})
curl -sS localhost:4002/api/v1/usage -H 'content-type: application/json' -d '{
  "dedup_key": "lmstudio:2026-07-21:42",
  "source": "lmstudio", "model": "gemini-2.5-pro",
  "ts": "2026-07-21T12:00:00Z",
  "input_tokens": 1200, "output_tokens": 800,
  "cost_usd_reported": 0.0,
  "tags": ["lmstudio", "spike"]
}'

# A delivered work unit (UNIQUE(source,ref) upsert; points explicit or resolved)
curl -sS localhost:4002/api/v1/work -H 'content-type: application/json' -d '{
  "source": "gastown", "ref": "gt-42", "project": "gastown",
  "title": "ship it", "delivered_at": "2026-07-21T12:00:00Z",
  "files_changed": 3, "insertions": 120, "deletions": 20,
  "tags": ["gastown"]
}'

# Register session tags directly
curl -sS localhost:4002/api/v1/tags -H 'content-type: application/json' -d '{
  "source": "claude", "session_id": "sess-9", "tags": ["oncall", "billfold"]
}'
```

Inline `tags` win over resolution. Missing required fields → `422` with per-field
messages.

## Design docs

- [`docs/LEDGER_REDESIGN_PLAN.md`](docs/LEDGER_REDESIGN_PLAN.md) — the historical
  design document for the ledger page (carried over from skeleton-crew).
