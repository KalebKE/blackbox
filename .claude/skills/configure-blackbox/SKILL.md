---
name: configure-blackbox
description: Configure blackbox token tracking for this machine — detect telemetry sources, write config, backfill, and verify. Use when the user asks to set up, install, or configure blackbox.
---

# Configure blackbox

You are configuring blackbox (token-efficiency analytics) on the user's
machine. Everything is local and deterministic; every command has a `--json`
form. Use `npm run blackbox -- <cmd>` throughout (works even when package
bins aren't linked). Human-readable reference: `docs/SETUP.md`.

## Procedure

1. **Install deps** (repo root): `npm install` if `node_modules/` is absent.

2. **Inspect current state**: `npm run blackbox -- doctor --json`.
   Interpret:
   - `config.exists: false` → fresh machine, proceed to init.
   - `config.exists: true` → a config already exists. Do NOT overwrite it
     without asking the user; skip to step 4 and only adjust what's broken.
   - `config.shadowed: [...]` → legacy files being ignored; mention it.
   - `sources.<name>`: `exists: false` with `enabled: true` will be reported
     in `problems` — that source's tool isn't installed at the default path.
     Ask the user if it lives elsewhere; otherwise it belongs disabled.
   - `store.usage_events > 0` → data already ingested; a `--full` rescan is
     safe (dedup-idempotent) but not automatically needed.

3. **Initialize**: `npm run blackbox -- init --json`.
   - Refuses if config.yaml exists — only pass `--force` after the user
     explicitly agrees to overwrite.
   - The report lists per-source detection and `suggested_author` (their git
     email). Ask the user whether delivery tracking should count ALL commit
     authors (default) or only theirs; if only theirs, re-run
     `init --force --authors <email>`.
   - Ask which pointing policy fits their workflow (points are unitless;
     explicit `**N SP**` markers/labels always win — this is the fallback):
     `estimate` (default; diff-size heuristic) for "just give me a size
     signal", `constant` (1 point per delivery — pure tokens-per-delivery)
     for teams that don't point, `strict` (explicit only, else 0 SP) for
     teams with a real pointing discipline. Pass `--points-mode <m>` when
     not estimate.

4. **Machine-specific config** (edit `~/.blackbox/config.yaml`; full
   reference `data/config.example.yaml`):
   - If two tracked repos share a directory basename, add `repos.names`
     entries (ask the user what to call them).
   - If the user runs local models under deployment aliases (LM Studio
     "my-9b-1" etc.), add `models.aliases` mapping each alias family to the
     canonical model name.
   - Repos with no interactive usage yet (nothing will auto-discover them):
     add to `repos.include`.
   - Migrating from legacy split files (`repos.yaml`/`rules.yaml`):
     `npm run blackbox -- config migrate --dry-run` first, show the user,
     then run without `--dry-run`.

5. **Backfill**: `npm run blackbox -- scan --full --fetch`.
   Long on first run (git-fetches every repo, reads all transcripts). Report
   the per-source row counts it prints.

6. **Verify**: `npm run blackbox -- doctor --json` again. Success criteria:
   - `ok: true` (exit code 0), and
   - every enabled source has `events_in_store > 0`, and
   - `store.work_units > 0` when git repos were discovered/pinned.
   If a source has files on disk but zero events, that's in `problems` —
   re-check its path override and rerun the scan before telling the user
   it works.

7. **Hand off**: start `npm run dev` (port 4002; `-- -p N` to change) and
   give the user the URL. Mention: data auto-refreshes on page load (2-min
   staleness); `blackbox tune --write` once ~20 labeled work units exist;
   `blackbox rates` to audit local-model shadow pricing.

## Guardrails

- Never edit files under `~/.blackbox/` other than `config.yaml` (the store
  is append-only via scanners; `points.yaml` belongs to `tune --write`).
- Never delete the user's legacy yaml files — migration shadows them; the
  user deletes them when ready.
- Port 4002 is the default for a reason — 4000/4001 are commonly taken by
  the user's proxy/pipeline. Don't move blackbox onto them.
