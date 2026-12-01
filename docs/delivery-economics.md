# Independent PR assessment and delivery economics

The **Efficiency** dashboard at `http://localhost:4002` combines GitHub PR evidence with local or generic agent telemetry. Blackbox's own assessor estimates expert-hours, scope and difficulty. Repository agents do not grade themselves. It is the only UI route; the telemetry and administration APIs remain available.

## Configure and start

Add a `deliveries` section to `~/.blackbox/config.yaml`. Select repositories explicitly; only these repositories may be synchronized or accessed by the assessor. The model receives selected repository content, so choose an endpoint appropriate for that code.

```yaml
deliveries:
  repos: [owner/repository]
  # branches: {owner/repository: main}   # defaults to GitHub's default branch
  survival_days: 7
  poll_seconds: 300
  # sync_since: '2026-11-02T00:00:00Z'  # optional collection boundary after a historical import
  hourly_rate_usd: 100                 # optional; absent means unknown labor cost
  assessor:
    enabled: true                     # automatically assess newly closed work
    provider: compatible              # openai | anthropic | openrouter | deepinfra | compatible
    url: http://localhost:1234/v1/chat/completions
    model: your-chosen-model
    max_turns: 12
    max_output_tokens: 4096
    max_context_chars: 120000
    timeout_seconds: 180
    # Optional exact rates for assessment-overhead estimates:
    # input_per_million: 1
    # output_per_million: 2
```

Use environment variables for credentials: `BLACKBOX_GITHUB_TOKEN`, `BLACKBOX_ASSESSOR_KEY`, `BLACKBOX_GITHUB_WEBHOOK_SECRET`, and `BLACKBOX_DELIVERY_VERIFIER_TOKEN`. Their config equivalents are `deliveries.github_token`, `deliveries.assessor.key`, `deliveries.webhook_secret`, and `deliveries.verifier_token`. `BLACKBOX_ASSESSOR_PROVIDER`, `BLACKBOX_ASSESSOR_URL`, and `BLACKBOX_ASSESSOR_MODEL` override the model settings. No model allowlist is imposed; the default assessor requires client function tools, while `project-guide-v1` uses a structured response without tools.

For local installations using multiple GitHub CLI accounts, `deliveries.github_accounts` maps exact repository names to `gh` usernames. The collector reads those credentials from `gh auth token --user` without changing the active account. A mapped repository requires its selected account; unmapped repositories use `BLACKBOX_GITHUB_TOKEN`. Team mode continues to use GitHub App credentials.

| Provider | Default endpoint | Provider key fallback |
| --- | --- | --- |
| `openai` | `https://api.openai.com/v1/chat/completions` | `OPENAI_API_KEY` |
| `anthropic` | `https://api.anthropic.com/v1/messages` | `ANTHROPIC_API_KEY` |
| `openrouter` | `https://openrouter.ai/api/v1/chat/completions` | `OPENROUTER_API_KEY` |
| `deepinfra` | `https://api.deepinfra.com/v1/openai/chat/completions` | `DEEPINFRA_API_KEY` or `DEEPINFRA_TOKEN` |
| `compatible` | User-supplied OpenAI-compatible URL | `BLACKBOX_ASSESSOR_KEY` |

For a hosted preset, set `provider` and `model` and omit `url`. A custom URL overrides the preset. The explicit Blackbox key overrides the provider's environment key. Other providers and local servers use `compatible` with their chat-completions endpoint. List presets with `blackbox deliveries providers --json`.

OpenAI uses `max_completion_tokens`; compatible gateways use `max_tokens`. Anthropic has a native Messages adapter with system/tool conversion, parallel tool-result grouping, preserved content blocks, and inclusive cache-token accounting. Its API version defaults to `2026-10-21` and can be set with `assessor.anthropic_version`. Assessment-overhead estimates apply the configured standard input rate to all input tokens; provider cache discounts/premiums are not modeled.

Protocol references: [OpenAI chat completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create), [Anthropic tool lifecycle](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls), [Anthropic API versions](https://platform.claude.com/docs/en/api/versioning), [OpenRouter tool calling](https://openrouter.ai/docs/guides/features/tool-calling), [DeepInfra chat completions](https://docs.deepinfra.com/chat/overview).

Use a GitHub token with read access to the selected repositories' contents, pull requests, issues, and checks. No GitHub write permissions are needed for collection. Public repository polling can work without a token but has GitHub's unauthenticated rate limits.

```sh
npm run blackbox -- doctor --json
npm run blackbox -- deliveries sync --json
npm run blackbox -- deliveries worker --json
```

The worker is a separate long-running process. It scans enabled local sources every two minutes, schedules GitHub reconciliation every five minutes by default, and drains durable assessment/webhook jobs. Run it under your existing service manager for automatic startup. `worker --once --no-scan` processes up to 20 queued jobs without scanning local sources. It does not depend on a dashboard page being open. The Efficiency dashboard refreshes every minute.

For the existing local historical-import setup, schedule `node --import tsx scripts/reconcile-native-deliveries.ts` to repeat the exact Codex branch/turn, Claude PR-context, and witnessed Git-checkout attribution passes. It uses the inventory and commit-index artifacts in `~/.blackbox/backfills`, preserves conflicting links as unallocated, and records a successful-pass cursor. Run one instance at a time; this is separate from GitHub polling and the efficiency-summary worker.

New or updated PRs are collected on each poll. Survival is read once per merged PR, after its `survival_days` window closes, by a daily pass (`src/lib/deliveries/survival.ts`): it greps a commits-only bare mirror of the delivery branch in `~/.blackbox/git` for `This reverts commit <merge sha>` inside the window (`git fetch`, not REST API traffic) and reads the PR's issue timeline once for regression-, hotfix- or revert-labelled issues. Mirror commands ignore the user's global git config and authenticate with the configured account's token. PRs merged before `sync_since` are not re-audited.

Initial GitHub synchronization covers 30 days. Historical metadata does **not** automatically incur assessment spend. To backfill deliberately:

After importing frozen history, `deliveries.sync_since` can set the initial collection date and limit automatic retries of old closed PRs. Existing history and unknown audit results are preserved. Open PRs and PRs updated after the boundary are still reconciled; an explicit earlier `--since` widens collection for that run. Leave it unset to reconcile all stored incomplete PRs.

```sh
npm run blackbox -- deliveries sync --repo owner/repository --since 2026-01-01 --json
npm run blackbox -- deliveries assess --backfill --limit 20 --dry-run --json
npm run blackbox -- deliveries assess --backfill --limit 20 --json
npm run blackbox -- deliveries assess --id github:12345:67 --force --json
```

Assess commands enqueue work; the worker executes it. `--force` creates a new assessment version. Automatic assessment starts with closures observed after the assessor is enabled. An invalid response, unavailable context, tool/turn/time/context limit, or missing code inspection produces an incomplete assessment. Failures appear in the delivery history rather than becoming guessed scores. Network jobs retry up to three times, use expiring renewable leases, and can be retried with `deliveries retry --id JOB_ID --json`.

## GitHub webhooks

Optional endpoint: `POST /api/v1/github/webhook`. Configure the same secret in GitHub and Blackbox. Subscribe to `pull_request`, `pull_request_review`, `check_run`, `check_suite`, `push`, `issues`, and `issue_comment`. The receiver validates `X-Hub-Signature-256`, persists the delivery ID, and queues work before responding. Exact replays do not add deliveries or jobs; conflicting replay contents are rejected.

A publicly reachable receiver is necessary for direct GitHub webhooks; localhost polling provides the same eventual PR reconciliation without a tunnel. The application does not provision hosting or expose your machine. GitHub does not automatically retry failed webhook deliveries; reconciliation covers missed updates.

If an evidence request fails, known PR/merge metadata is retained, incomplete evidence is displayed, and reconciliation retries without advancing its cursor. Known regressions are retained across later snapshots. Assessments wait for required code context.

One closed, merged PR into the configured delivery branch counts once, regardless of merge/squash/rebase commit count. Closed-unmerged work is unsuccessful; open work and survival-pending work remain separate. Explicit trunk revert messages and linked issues labeled `regression`, `hotfix`, or `revert` are collected during the survival window. Arbitrary same-file edits are not classified as regressions. The diff audit reports removed assertions, deleted tests and added skips/suppressions as findings; absence of findings is not proof of test integrity.

## Link telemetry without self-grading

Any coding model/harness can use the existing `/api/v1/observations/batch` or OTLP ingestion APIs. An optional admission/run payload identifies the PR:

```json
{
  "github": {"repository_id": "12345", "pull_request": 67},
  "human_intervention": {"level": 0, "minutes": 0}
}
```

These are additive v1 fields. Self-reported intervention is retained as telemetry, **not** trusted proof of cleanliness. All attempts in an explicitly linked episode contribute their costs, including failures, retries and escalations. Existing local collectors remain supported. Native `work_ref` values may be a GitHub PR URL, `owner/repository#67`, a canonical delivery ID, or an unambiguous repository/commit reference. Ambiguous matches are unallocated.

Existing sessions/episodes can be linked explicitly:

```sh
npm run blackbox -- deliveries link --kind session --source codex --session SESSION_ID --pr github:12345:67 --json
npm run blackbox -- deliveries link --kind episode --task TASK_ID --episode EPISODE_ID --pr github:12345:67 --json
npm run blackbox -- deliveries group --id group:feature --members github:12345:67,github:12345:68 --json
```

A session linked to unrelated PRs remains ambiguous; Blackbox does not divide value by tokens or guess a split. Explicitly grouping those PRs creates one combined assessment and one work credit. Groups can be extended but not silently split or overlapped.

If a producer mirrors **all** native usage for a session, its task admission may declare `replaces_local_sessions: [{"source":"codex","session_id":"..."}]`. Blackbox then uses the canonical run telemetry rather than counting both exports. Replacement applies only after task completion and completion of every recorded run. Only use this for complete replacement; partial mirroring cannot be safely deduplicated. Without an explicit replacement declaration, independent sources are retained.

## Trusted verification

`POST /api/v1/deliveries/evidence` requires a **separate** `Bearer BLACKBOX_DELIVERY_VERIFIER_TOKEN`. Keep it in your trusted verifier/CI environment, outside agent-controlled code and ordinary telemetry credentials. The verifier must bind its evidence to the final PR head or merged revision and implement the repository's F2P/P2P and test-integrity policy. Blackbox records/verifies the evidence boundary; it does not execute arbitrary project test suites on the host.

```json
{
  "event_id": "repo-12345-pr-67-verification-v1",
  "delivery_id": "github:12345:67",
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "occurred_at": "2026-11-10T12:00:00Z",
  "ci": "pass",
  "regression": "pass",
  "test_integrity": "pass",
  "intervention_level": 0,
  "human_minutes": 0,
  "evidence_urls": ["https://github.com/owner/repository/actions/runs/123"]
}
```

Gate values are `pass`, `fail`, or `unknown`. Intervention levels: 0 no corrective intervention, 1 corrective prompts, 2 human code repair, 3 abandoned. Normal initial instructions and approval are not corrective intervention. Missing intervention/minutes remain unknown. `human_minutes` is a cumulative total for this PR, not an increment; subsequent records update it. Assistance is never erased by a newer commit or lower intervention report.

All required gates and explicit intervention evidence must be present, then the PR must survive seven days by default. Complete GitHub survival observation or a trusted `survival_observed_through` timestamp closes that window. A verifier can report `regression_detected: true`. GitHub green checks or an assessor's favorable estimate alone cannot produce Verified Clean. Prompt-assisted and code-assisted outcomes remain separate tiers.

## Economics and interpretation

- Expert-hours are retrospective estimates for a competent engineer familiar with the repository, working without a coding agent, including verification. They are neither measured human time nor business ROI.
- The independent rubric estimates the intended engineering outcome, not the volume of the chosen implementation. It reports low/central/high hours, task type, scope, reasoning/localization difficulty, constraints and evidence.
- Compare rows with the same repository, type, scope, effort band, and assessment configuration. Effort bands are `<15m`, `15–60m`, `1–4h`, and `>4h`. Model/harness/configuration combinations are distinct; multi-model tasks form mixed-workflow rows.
- All attributable settled-cohort spend is divided by verified clean deliveries or verified expert-hours. Failed/abandoned attempts stay in spend. Open and survival-pending work are excluded from settled cohort rates. Unverified outcomes are shown separately and excluded from the known-outcome clean-rate denominator; their incurred cost still counts.
- Unknown prices make the total and cost ratios unavailable; known subtotals and missing counts remain visible. Native API-equivalent estimates use exact dated rates, never another model's borrowed rate. Charged, marginal, and API-equivalent costs remain distinct. Local/subscription marginal costs require explicit reporting rather than inferred zero.
- Human labor is included only when recorded cumulative minutes and an hourly rate are both available. Assessment overhead is recorded separately as estimated API cost; unknown assessor rates/usage stay unknown. It is not attributed to the coding model.
- The clean-rate interval is a 95% Wilson interval over known outcomes; it does not remove observational assignment bias. The cost/effort range uses the summed low/high effort estimates and is not a statistical confidence interval.

Assessments are immutable and fingerprint their code/requirements, rubric, endpoint/model, and execution settings. Code or requirement changes invalidate the selected assessment. Changing assessor configuration does not silently combine incompatible estimates. To correct an assessment, supply a full rubric JSON and a reason:

```sh
npm run blackbox -- deliveries correct --id ASSESSMENT_ID --file correction.json --reason "Additional repository context" --json
```

## APIs, storage and recovery

`GET /api/v1/deliveries` and `GET /api/v1/comparisons` accept `basis`, `repo`, and `configuration`. Reads use the existing Agent Loop Bearer authentication. `POST /api/v1/deliveries` supports `action: link|group|assess|correct` with the same structures used by the CLI and requires the separate `BLACKBOX_DELIVERY_ADMIN_TOKEN` (`deliveries.admin_token`). Ordinary telemetry credentials cannot correct assessments or change attribution. Keep administration and verification credentials outside coding-agent environments. Only the dedicated verifier endpoint accepts trusted quality evidence. The signed webhook endpoint uses its own GitHub secret. Local CLI commands run with the operator's filesystem authority.

SQLite schema v14 adds immutable event, assessment, and verification ledgers, disposable delivery/link/group projections, and a durable queue. Schema v15 adds durable historical runs and per-PR jobs with renewable leases and budget reservations. Neither migration rewrites historical usage, story points, dated pricing, or legacy work units. `deliveries rebuild --json` rebuilds projections transactionally from recorded events while retaining assessments, evidence, and jobs. Turning off the assessor and stopping the worker stops new collection/spend without deleting history. Keep your normal SQLite backup before upgrades; copy a live WAL database using SQLite's backup facility rather than copying only its main file.

IRT, entropy calibration, routing, benchmark execution, and MCP tools are intentionally deferred. Team producers can use the authenticated generic telemetry contract today.

## Calibration research

[Pointing calibration methods](pointing-calibration.md) and the [November 3 model/rubric sweep](assessor-calibration-results-2026-11-03.md) document isolated live experiments. Experimental complexity points are separate from the production expert-hours rubric and the legacy diff-size score; the sweep does not activate a scorer or rewrite historical estimates.

## Historical PR reassessment

The optional `project-guide-v1` assessor uses a frozen project pointing guide and the complete available delivered source diff in one structured request. It records Fibonacci complexity points, scope, expert-hours, work breakdown and uncertainty. Set `assessor.rubric_mode`, `guide_bundle`, exact input/output rates, and optional `temperature`/`reasoning_effort`. A guide bundle maps repository names to `{text, sha256, source}` entries; hashes are validated. The rubric, actual schema/prompt, guide bundle and model settings form an immutable configuration version. Declared PR story/time estimates are removed before assessment. High-confidence credential patterns block transmission and leave an incomplete assessment.

For local history, `scripts/prepare-pr-history.ts OUTPUT_DIRECTORY` reconciles frozen git work records with GitHub commit-to-PR associations and local merge-versus-first-parent diffs. Its repository inventory currently lives at `~/.blackbox/backfills/pr-repository-inventory.json`; review that local inventory first. Preparation reads repositories without changing their worktrees. Cache keys bind the exact ordered commit references. Generated lock/cache bodies are omitted with explicit markers; oversized or missing source context remains unavailable.

```sh
npx tsx scripts/prepare-pr-history.ts ~/.blackbox/backfills/my-history
npm run blackbox -- history import --dir ~/.blackbox/backfills/my-history --budget 30 --json
npm run blackbox -- history worker --run-id RUN_ID --workers 16 --json
npm run blackbox -- history status --run-id RUN_ID --json
# After resolving a provider/credit issue, or deliberately raising the total ceiling:
npm run blackbox -- history resume --run-id RUN_ID --budget 30 --json
npm run blackbox -- history worker --run-id RUN_ID --workers 16 --json
```

Run the worker under a service manager or as a detached process to continue after closing a terminal. SIGTERM stops scheduling and lets active requests finish. Restarting the same run resumes queued/expired jobs and reuses completed results. Transient provider failures retry once; every attempt remains recorded. Reservations precede API requests, actual reported cost releases excess reservation, and unknown usage retains its reservation. A provider authentication, credit, endpoint or budget error stops new dispatch. The budget is assessment overhead only; coding-model historical prices remain unchanged.

Only merged PRs into their delivery branch count, deduplicated by repository database ID and PR number. Exact historical `work-ref` links attribute available costs; unmatched or ambiguous usage remains unallocated. `--reconcile-all-work-refs` is an explicit full reconciliation option that journals revoked attribution links. Use it only with a complete reviewed snapshot set. Failed and abandoned coding spend is retained. Historical merge metadata and model sizing alone do not establish trusted test integrity, intervention level or post-merge survival.

The local November 3 run froze 7,506 git records: 6,181 associated records became 6,077 unique merged PRs across 21 repositories; 1,325 unmatched records receive no PR output credit. At preparation, 105 PRs lacked usable delivered context. The model is user-selected Qwen3-Coder-480B through DeepInfra, with project-specific guides where available and an explicit generic fallback otherwise. This is a snapshot of the run's inputs, not a claim that every assessment succeeded. Artifacts and the worker log are under `~/.blackbox/backfills/pr-history-20261103/`; the backup is under `~/.blackbox/backups/`. Inspect progress with `npm run blackbox -- history status --json`.

## Assessor settings UI

Open **Settings** on Efficiency to select the provider and model used for PR complexity and expert-effort assessments. OpenAI, Anthropic, OpenRouter, DeepInfra and OpenAI-compatible endpoints are supported. Advanced settings expose the endpoint, OpenRouter provider pins and optional input/output token rates for assessment budgeting.

The editor reads the actual execution route. Saving an unchanged routed model preserves its canonical calibrated identity; choosing a different provider, model or endpoint removes the old route. Blank key input retains the provider's stored credential. New keys are stored in private files beside the config and are never returned to the browser. Credentials for other providers remain available when switching back. Environment overrides are shown explicitly.

Saves atomically update `deliveries.assessor` in the active config file and preserve unrelated settings. Stale editors must reload before saving. Saving does not queue assessments or rerun history; the visible historical assessment version is retained in the dashboard URL. The editor uses same-origin localhost requests, and the default dev/start commands bind to `127.0.0.1`.

## Efficiency homepage

`/` now compares cost per successful **work unit**, not raw commits. Default work units are `0.5 * points / 3 + 0.5 * expert_hours / 4`. Configure `deliveries.efficiency` with `version`, `complexity_weight`, `complexity_anchor`, `hours_anchor`, and ascending positive `buckets`. The effort weight is one minus the complexity weight. A fingerprint versions every formula change; no assessment calls are needed to change it. Formula changes produce a different derived series rather than altering stored assessments.

Start the inexpensive page's separate summary worker:

```sh
npm run blackbox -- efficiency worker
npm run blackbox -- efficiency status
# Prepare another historical assessor version without changing the active snapshot:
npm run blackbox -- efficiency refresh --configuration ASSESSOR_CONFIGURATION
```

The worker publishes protected, atomic JSON snapshots under `~/.blackbox/efficiency/` every minute. It recomputes from current usage, rates, links, assessments, evidence and configuration; only one worker is needed. Page calculations read the cached summary while source scanning runs in the background. A failed refresh retains the previous summary. `GET /api/v1/efficiency` uses existing telemetry Bearer authentication and accepts the homepage's filters. Unknown assessor snapshots return 503; invalid filters/score versions return 400. Derived snapshot files can be deleted and rebuilt without losing original data.

The cards and timeline retain cost per successful work unit. The task-size comparison ranks **all qualifying candidates within each size bucket** by `sum(attributed cost of successful and failed PRs) / work units of successful PRs`, including recorded retries. A candidate qualifies when the lower bound of its 95% Wilson success interval reaches the target (default 80%) and it has at least 10 known outcomes; both are adjustable. The chart shows every qualifying candidate, with adjacent qualified measurements connected. Every qualifying candidate appears in the ranked list, and other candidates remain inspectable below it.

The Models tab requires one distinct observed provider/model/reasoning identity per PR and charges that model the whole PR cost. Repeated execution arms with the same identity count once. The Model combinations tab groups unordered sets of two or more known provider/model/effort identities, independent of producer, runtime, stage order, and tool-specific workflow names. Each PR contributes its entire cost once, including failed attempts and retries. Single-model and unknown-model PRs are not presented as model combinations. Different providers and efforts remain distinct. The optional Workflows tab appears only for explicitly registered workflow id/version/configuration hashes; inferred model combinations are never called workflows. These are historical estimates: incomplete source attribution can understate cost, and observed assignments are not randomized capability trials.

Missing prices or unknown outcomes block a recommendation rather than disappearing through the priced-cohort filter. Unsized work remains in coverage. Verified-clean mode retains pending and unverified evidence as unknown. Zero successes produce no cost-per-success estimate. Rank details include successes/failures, spend, mean size and a 95% Wilson interval; qualification uses the observed rate, not the confidence bound.

Timeline views (`timeline=efficiency|spend|work`) share the selected PR cohort, cost basis, closure periods, and global filters. Spend and work totals reconcile with the headline cards; the separate fleet card still includes unallocated usage. Delivered-work bars stack successful assessed work units by size bucket, using the selected merged/verified-clean outcome. Unsized successes are identified separately. Merge-outcome spend always splits actual merged versus closed-unmerged PRs, even in verified-clean mode. Partial prices remain known subtotals, and an incomplete spend denominator has no unmerged-share percentage.

`comparison_metric=efficiency|predictability` changes the ranked-list display without changing qualification or order. Predictability uses complete whole-PR prices for the selected model, model combination, or declared workflow and task-size bucket, including unsuccessful attempts. Median and P90 use linear interpolation at `(n - 1) * p` in the sorted sample. Unpriced PRs are excluded from the quantiles and counted separately; unknown outcomes get a separate marker. Each candidate cell exposes `cost_distribution`. Timeline rows add `spend_by_outcome` and `work_by_size`; totals add `spend_by_outcome`.

`GET /api/v1/efficiency` adds `task_comparison` with bucketed candidate cells, coverage and ranked qualification reasons. Query controls are `view=models|combinations|workflows`, `compare_bucket`, `success_target` (0–100, default 80; compared with the success interval's lower bound) and `min_outcomes` (integer, default 10). They do not alter the cards or timeline. Existing aggregate API fields, including the old shared model-contribution credit, remain available for compatibility. No reassessment or new provider spend is needed.

Define complete named workflows under `deliveries.workflows`, each with `id`, `name`, `version`, and `configuration`. The configuration should capture ordered stages, routing, model/reasoning settings, scaffold, prompt/tool profiles, retry/escalation policies and any other behavior-changing settings. Credentials must be environment references, never values. Compute its canonical SHA256 with exported `workflowHash(configuration)`, then emit `payload.workflow: {id, version, configuration_hash}` at admission (inherited by runs), or on every run. A complete PR identity requires every attributed cost record to resolve to the same registered definition. Missing, conflicting and native-only identities remain incomplete observed signatures; they are never silently combined with a complete version. Definitions are journaled immutably on summary refresh; changing a registered version's contents is rejected. Increment its version instead.

To collect closed-unmerged history without disturbing the existing merged snapshots:

```sh
npx tsx scripts/prepare-failed-pr-history.ts ORIGINAL_HISTORY FAILED_HISTORY
npm run blackbox -- history import --dir FAILED_HISTORY --run-id EXISTING_RUN --include-failed --json
```

Collection paginates GitHub and checkpoints each repository. It uses the original per-repository merge windows and existing GitHub accounts. PRs with incomplete patches remain unscored. Importing into the existing run preserves its budget and any provider-error stop; it does not resume assessment spending. After restoring provider credits, `history resume --run-id ID` and `history worker --run-id ID --workers 16` resume under the same ceiling. Imported failures with no linked model usage remain coverage records, not invented model outcomes.

`npx tsx scripts/reconcile-pr-history.ts ORIGINAL_DIRECTORY FAILED_DIRECTORY EXISTING_RUN_ID` runs collection, bounded import, exact session reconciliation and summary refresh in order. The session reconciler inspects recorded `gh pr create` outputs and git commit-result SHAs in local Codex/Claude transcripts; ordinary PR mentions do not create links. Multi-PR sessions retain all targets and remain ambiguous under the existing attribution policy. No temporal allocation or fractional credit is introduced. Re-run after importing additional PRs to discover their session evidence. Unknown model prices remain unknown even when a family-level fallback exists.

On November 4, the initial exact Opus 5.5 and Sonnet 5.5 rate entries were reconciled against Anthropic's [Opus release](https://www.anthropic.com/claude-opus-5-5), [Sonnet release](https://www.anthropic.com/claude-sonnet-5-5), and [cache pricing](https://platform.claude.com/docs/en/about-claude/pricing). Their effective dates are the published releases, September 22 and September 28; existing dated rate rows were preserved and the previous rate table was exported before insertion. Current rankings retain models lacking prices as labeled alternatives without numeric cost estimates.

Historical recovery also reads retained Skeleton Crew `usage_messages` through a read-only connection. `scripts/recover-crew-usage-history.ts` inserts only absent Claude request IDs; existing transcript rows retain their session IDs, effort, thinking and cache-TTL details. Retained counters without those details do not acquire invented metadata or paid dollar amounts. Cache creation without a TTL breakout uses the base cache-write reference price. Both import and replay are idempotent. Original databases are backed up before imports.

PR links can be recovered from archived pipeline PR/CI events, exact ticket relationships, bounded work-item paths (including the resolved root of a symlink), local branch commits and archived head revisions. Codex branch matching requires the exact GitHub repository and a unique PR branch, with billed usage ending before closure. Claude branch matching applies separately to each billed request. Conflicting identities remain unallocated. Protected audit manifests are written under `~/.blackbox/backfills/`.

Skeleton Crew's historical run export derives costs from the same native usage snapshots; these are overlapping sources. `scripts/reconcile-crew-cost-mirrors.ts` records an explicit source preference only after every retained meter request for that task is covered by canonical counters and the export's observed totals fit within them. The retained Codex meter adds reasoning to an output counter that already includes it; that duplication is normalized only when its counters match the native record exactly. Native records are retained, including when the mirrored lifecycle export is partial. A newly added exported run invalidates the recorded preference until audited again. Independent generic harness exports remain included. The raw export ledger is preserved.

`data/historical-rate-corrections-2026-11-04.json` records reviewed Standard API reference prices and their official release/pricing sources. `scripts/apply-historical-rate-corrections.ts` appends missing epochs, preserves older rows, and refuses a conflicting existing epoch. API-equivalent dollars are a normalized reference using base context/tier rates; they are not subscription payments or a reconstruction of invoice surcharges.

For a billing-provider change that serves the same calibrated model, `deliveries.assessor.route` declares the provider's model alias and its exact `canonical_model`. This preserves the existing model/rubric identity and completed historical assessments. Every new assessment records its execution provider, requested/resolved model, actual backend and provider-reported cost. A different calibrated model requires a new assessor configuration. `key_file` reads a private local credential file; keys are removed from persisted protocol settings. OpenRouter `provider_only` disables fallback and checks the returned backend against the pinned provider. See [OpenRouter provider routing](https://openrouter.ai/docs/guides/routing/provider-selection).

`history worker --priority-linked` assesses attributed, unsized PRs first within the same shared budget. Recovered source evidence can requeue a blocked job when its input hash changes; the original assessment rows remain intact. Local context repair retains complete code/assertion diffs, with hashes and metadata for omitted mechanical indexes, lockfiles and encoded binary payloads. Credential redaction prepares separate local snapshots and retains the outgoing credential guard.

The sizing rubric explicitly treats missing runtime tests, benchmarks, CI results and rollout measurements as uncertainty. `scripts/adjudicate-sizing-uncertainties.ts RUN_ID` appends zero-call, auditable corrections when every alleged blocking gap is exclusively an unmeasured verification result. Points and expert hours remain exactly as the model estimated them. Missing requirements or source remain blocking. This operation does not create CI results, human-review evidence or verified-clean deliveries.

`scripts/link-git-branch-history.ts --apply` uses continuous Git checkout history, exact GitHub repository/branch identity and a matching PR commit witness to bind individual billing records. Missing checkout records, detached rebase periods, conflicting contexts and checkout-boundary seconds remain unassigned. It never allocates costs by nearest commit or token share.

Historical workers make up to two automatic attempts for transient provider failures. After fixing a provider issue, `blackbox history resume --run-id ID --retry-transient` explicitly requeues exhausted rate-limit/network/server errors under the existing spending cap. It retains attempt counts and assessment records, logs the retry request, and leaves missing-source and context-budget failures blocked.

Skeleton Crew's retained projection emits an all-zero usage/cost packet when its meter query has no snapshots or fails. Unreconciled packets with that exact signature are treated as unknown cost rather than free deliveries. Audited native-meter mirrors still use their canonical native costs, and independent producers can report legitimate zero-cost usage.

Historical request attribution now supports `usage-event` links keyed by the original usage `dedup_key`. `scripts/link-claude-pr-context.ts` reads explicit native `pr-link` records and follows delegated-task parent UUIDs; it binds billed requests without dividing a session by time or token share. Explicit context clears and branch switches stop inheritance. Unknown or conflicting context stays unallocated. When request context exists, whole-session guesses no longer fill unbound requests. Context observations and link revocations are journaled, and original token usage is unchanged. Requests that context leaves unbound then fall back to commit evidence: a subagent run, or a main-thread turn together with the runs it launched, binds to a PR only when its own `git commit` results or `gh pr create` output name exactly one PR, and a run with none takes its launching turn's single PR. This covers long sessions whose recorded branch is stale while work lands through worktrees and subagents. Multi-PR turns stay unallocated. Re-run the script after importing more PR snapshots, then refresh the efficiency summary. A source transcript that is no longer available cannot be reconstructed from its usage totals alone.

The homepage distinguishes **Compared PR cost** from **Fleet API-equivalent** (or the selected reported/marginal basis). Fleet totals include unallocated usage and use spend dates; comparison costs use closed-PR cohorts. `≥` means the displayed fleet amount is a known subtotal with some missing prices. Gap markers identify periods without comparable PR data and link to their coverage. The task-size rankings show observed success rates and sample counts. The configurable minimum sample excludes small cohorts from recommendations. PR listings and coverage explainers are not shown on the page; the API retains the underlying evidence and coverage fields.

Pipeline reconciliation also reads `git-commits` artifacts from the existing read-only events database. `scripts/link-crew-pr-history.ts` links a work item only when its commit prefix resolves to exactly one imported PR **and** that PR's linked issue matches the work item's issue. Ambiguous, mismatched and missing evidence remains unresolved; no date-based allocation is used. Its evidence manifest is saved locally under `~/.blackbox/backfills/crew-pr-commit-evidence.json`.

`scripts/link-codex-turn-history.ts [--from YYYY-MM-DD --through YYYY-MM-DD] --apply` recovers request attribution within multi-PR sessions. A closed explicit turn must have exactly one PR target established by matched commit or PR-creation tool output. Its native cumulative snapshot key and timestamp must match the billed record exactly. Repeated snapshots are counted only at their first occurrence; ambiguous turns and conflicting contexts remain unassigned. The exclusive `--through` date limits which sessions are inspected, not how costs are allocated. Preview is the default. No assessment API calls are needed. Renamed local branches may also be recovered when their terminal observed commit equals a unique published PR head in the same repository; trunk branches are excluded.

The trend includes unlinked PR weeks and a compact PR-coverage strip. Hovering a point or coverage segment shows compared PRs / total PRs, so a one-PR sample remains distinguishable from a full week.


The cost-by-size chart displays every qualifying candidate across the buckets. The minimum success rate, minimum PR count, and provider/model/effort/billing filters control qualification; there is no additional cheapest-three shortlist. `task_comparison.combinations` and its rankings expose the same groups through the API and MCP. Old dashboard links using `view=workflows` open Model combinations when there are no declared workflows. The global `combination` filter selects the canonical model-set key; `workflow` is reserved for declared configurations.

See [tool integrations](TOOL-INTEGRATIONS.md) for native Claude Code/Codex collection and the generic offline/HTTP integration path used by Aider or other producers.
