# Blackbox

**The mission's flight recorder.** Skeleton Crew flies the SDLC pipeline;
Blackbox records what it burned — cost and quality analytics, read-only, over
Skeleton Crew's event store.

Blackbox is a standalone Phoenix app that renders the two read-side analytics
views ported out of the `skeleton-crew` umbrella:

- **`/ledger`** — pipeline cost & efficiency (spend, tokens, tokens-per-story-point,
  vendor split, model × complexity success matrix, rework rates, RTK savings).
- **`/vitals`** — pipeline health (behavioral signals, per-node failure rates,
  stuck work items, PR guardian, decomposition, event-store size).

`/` redirects to `/ledger`.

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

## Design docs

- [`docs/LEDGER_REDESIGN_PLAN.md`](docs/LEDGER_REDESIGN_PLAN.md) — the historical
  design document for the ledger page (carried over from skeleton-crew).
