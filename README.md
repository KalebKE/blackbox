<p align="center">
  <img src="assets/blackbox-icon.svg" alt="Blackbox mark" width="140">
</p>

# Blackbox

Blackbox is a flight recorder for coding agents. It records what your agents spend, links that spend to the pull requests it produced, and has an independent assessor size each PR in work units. The dashboard shows what a successful work unit costs over time and ranks models and model combinations by the cost of finishing tasks of a given size.

The dashboard runs at [localhost:4002](http://localhost:4002). You can use it on your own machine or collect telemetry from a team on a shared server.

## Efficiency dashboard

Efficiency is the only page. The header counts the priced, linked and imported PRs behind the current view, and the time range sits above the cards. **Filters** holds the repository, model or model combination, outcome (merged or verified clean), date range, cost basis, task type, task size, scope, cohort, interval and assessor version.

The five cards show cost per successful work unit, compared work units, compared PR cost, fleet cost and the merge rate. Compared PR cost covers the PRs in the comparison. Fleet cost also includes usage that has not been linked to a PR, and `≥` marks a total that is missing some prices.

Screenshots use synthetic data and illustrative model names.

![Efficiency cards, cost per work unit over time, and spend by merge outcome with work units delivered on the right axis, using example data](assets/screenshots/efficiency-overview.png)

The timeline has three views:

| View | What it plots |
| --- | --- |
| Efficiency | Cost per successful work unit for each week or day. The strip underneath shows how many of the period's PRs were compared, and `?` marks a period with no comparable PRs. |
| Spend | Compared PR spend for each period. |
| Work delivered | Successful work units, stacked by task size. Successful PRs without a size are counted separately and the bar is marked `≥`. |

The newest period is still filling, so it is labelled **This week** (or **Today** at a daily interval) instead of by its start date.

Spend by merge outcome splits each period's PR spend into merged and closed-unmerged work and totals the closed-unmerged share. A line on the right-hand axis plots the work units delivered in the same periods, so you can see whether more spend bought more work. Periods without comparable PRs break the line rather than dropping it to zero. Hatched bars show known spend when some prices are missing.

The cost-by-size chart plots every model that meets your filters. Hover over a point to see its model, effort and cost, or select a bucket to see the qualifying models ranked by cost per success. You can compare newer and older models on similar amounts of work and follow their costs as tasks get larger.

![Models ranked by cost within a task-size bucket, with a model and effort hover tooltip, using example data](assets/screenshots/models-by-task-size.png)

Rankings start at a minimum 90% observed success rate and 10 known PR outcomes. Open the comparison's Filters to change those thresholds or select a provider, model, reasoning effort or billing mode. Comparison filters apply immediately and leave the cards and timeline unchanged.

Cost predictability shows median and 90th-percentile PR costs, with unsuccessful and unknown outcomes marked separately.

![Cost predictability with median, P90, and unsuccessful PR costs, using example data](assets/screenshots/cost-predictability.png)

## Work units

A work unit is Blackbox's measure of PR size. The assessor reads the delivered diff and linked issues and returns two independent estimates:

- **Complexity points** on the Fibonacci ladder 0.5, 1, 2, 3, 5, 8, 13, 21 and 34. Points measure design, coordination, uncertainty and verification, not lines changed.
- **Expert hours**: the time a competent engineer familiar with the repository would need to implement and verify the change without a coding agent, as a low, central and high estimate.

The default score weights them equally:

```text
work units = 0.5 × (complexity points / 3) + 0.5 × (expert hours / 4)
```

A task assessed at 3 points and 4 hours is one work unit; 8 points and 12 hours is 2.83. PRs are grouped into seven task sizes: `<0.5`, `0.5–<1`, `1–<2`, `2–<4`, `4–<8`, `8–<16` and `16+` work units.

Points are never converted into hours with a fixed multiplier, and neither estimate is a measurement of human time saved. Work units are a consistent yardstick for comparing models on similar work.

### Sizing PRs

Only the `project-guide-v1` assessor returns both numbers. It sends the complete available diff and linked issues in one schema-constrained request, with your repository's frozen estimation guide when you supply one and Blackbox's shared Fibonacci guide otherwise. Declared story points and time estimates are removed from the PR text first. The default `expert-hours-v1` assessor estimates hours only, so the PRs it assesses have no size.

```yaml
deliveries:
  assessor:
    rubric_mode: project-guide-v1
    # guide_bundle: ~/.blackbox/guides.json   # optional per-repository guides, checked by SHA-256
```

The dashboard compares priced and sized PRs by default. Set Cohort to **All linked PRs** to include unsized PRs; their cost counts and they add no work units.

The assessor separates missing evidence that blocks sizing (absent requirements or source) from ordinary uncertainty such as unrun tests or unmeasured rollout. Only blocking gaps make an assessment incomplete.

### Scoring configuration

```yaml
deliveries:
  efficiency:
    version: work-v1
    complexity_weight: 0.5   # the hours weight is 1 minus this
    complexity_anchor: 3
    hours_anchor: 4
    buckets: [0.5, 1, 2, 4, 8, 16]
```

Changing the formula needs no new assessments. Each profile is fingerprinted (`work-v1:<hash>`) and produces its own series; stored assessments are never rewritten.

### What the numbers divide by

| View | Calculation |
| --- | --- |
| Efficiency cards and timeline | Total compared PR cost / successful work units |
| Model rankings within a size bucket | Total attributed PR cost / successful PRs |

Both include the recorded cost of failed attempts and retries. Merged is the default success criterion. Verified clean requires trusted evidence about CI, testing, intervention and post-merge survival; its requirements are in [delivery economics](docs/delivery-economics.md).

Missing prices or unknown outcomes keep a candidate out of the qualifying rankings, and you can inspect those candidates below the list. Historical comparisons reflect the work assigned to each model and the telemetry available for those PRs; they are not randomized trials.

The `work units` counted by `scan` and `doctor` are different: they are commit-level deliveries in the local store, sized by diff volume for the legacy commit-point and parity commands. The dashboard does not use them.

## Calibration findings

The sizing method comes from live experiments on November 3, 2026: an assessor pilot and a 432-trial model and rubric sweep on frozen public Vite PRs, plus a transfer test against eight OBD2 issues with recorded estimates. They measure repeatability and agreement on small samples. None of them measures human time.

- **Repeatable is not the same as accurate.** In the fixed-evidence pilot, Qwen3-Coder-480B returned the same scope and reasoning labels on every repeat, but only 1 of its 18 central hour estimates fell inside the pre-trial review range, and it gave a 24-file test relocation 12 hours in all three trials. Unanchored, MiMo-V2.6-Pro repeated its points exactly while sizing consistently higher than the other models.
- **Diff size is not difficulty.** Adding 25 generated fixture files (1,000 lines) to a two-line fix raised Blackbox's legacy diff-size score from 1 to its 8-point cap. No assessor condition raised its points for the padding. Where estimates moved they went down, most sharply when DeepSeek-V3.2 under the decomposition prompt cut a padded test relocation from 2 points to 0.5–1; the plain guide prompt was the most stable. Work units therefore come from an assessor, not from file and line counts.
- **One structured request beats an autonomous tool loop.** The tool-using assessor completed 9 of 54 trials, failing on turn budgets, invalid JSON and diffs it never inspected. Given the complete patch in one schema-constrained request, the same three models produced 53 of 54 valid estimates. `project-guide-v1` uses that single-request design.
- **Ordinary uncertainty is not missing evidence.** Only 2 of 54 controlled trials reported nothing missing, mostly because of unrun tests. The rubric now keeps blocking gaps and uncertainties apart, and `scripts/adjudicate-sizing-uncertainties.ts` reclassifies older assessments whose only gaps were unmeasured verification results.
- **Guidance helps some models and hurts others.** With the shared Fibonacci guide, Qwen3-Coder's repeat agreement on points rose from 56% to 89%. MiMo's fell from 100% to 78%.
- **Project guides don't reproduce historical labels.** With the exact OBD2 guide, Qwen3-Coder matched 1 of 24 recorded issue estimates and DeepSeek-V3.2 matched 4 of 24, with 71–75% within one rung. Those labels are planning conventions, not ground truth. A constant rung correction generally made agreement worse. A monotone affine correction raised DeepSeek's held-out exact matches from 1 of 8 to 4 of 8, but it was chosen after looking at several conditions and needs a fresh validation set before use.
- **Serving settings decide which models are usable.** At low temperature, no reasoning, strict JSON and a 4,096-token output cap, GLM-5.3 Flash produced 3 valid outputs in 13 attempts, running out of output or time on the rest, and was screened out. That result applies to that configuration only.
- **Calibration is cheap.** Known usage for the 432-trial sweep came to about $0.84 at standard rates, and the pilot to about $0.71.

The first historical reassessment froze 7,506 git records, which matched 6,077 unique merged PRs across 21 repositories; the 1,325 unmatched records receive no PR credit. Reports, protocols and reproduction commands are in [pointing calibration](docs/pointing-calibration.md), the [model and rubric sweep](docs/assessor-calibration-results-2026-11-03.md), the [fixed-evidence pilot](docs/assessor-pilot-2026-11-03.md) and the [autonomous-tool pilot](docs/assessor-pilot-autonomous-2026-11-03.md).

## Models and model combinations

The Models tab uses PRs where the recorded work came from one model at one effort setting and provider. A PR that spans models, effort settings or providers belongs in Model combinations, where its full attributed cost and outcome count once. Retries and subagents contribute their usage to that same PR.

Combinations group the same models, efforts and providers across tools, regardless of their execution order. A combination can come from Aider's architect/editor setup, a parent agent and its subagents, or a custom harness. Explicitly registered, versioned workflows appear in a separate Workflows tab when present.

![Model combinations compared by task size and ranked by cost per success, using example data](assets/screenshots/model-combinations.png)

## Telemetry collection

| Tool or source | Collection |
| --- | --- |
| Claude Code | Native transcript collector, including nested subagent transcripts |
| Codex | Native rollout collector, including subagent rollouts and recorded model switches |
| Google Antigravity (`agy`) | Native collector over agy's conversation stores: interactive, print-mode, Skeleton Crew workflow sessions and agy's subagents. Orchestrators are priced as the model each one runs on. |
| Skeleton Crew | Read-only integration with the desktop app's store: workflow runs, their sessions, tags and merges. Workflow sessions link to the PRs their runs opened. |
| Aider and custom tools | A wrapper or exporter sends measured usage through the generic JSON contract |
| LiteLLM and LM Studio | Local usage-log adapters |
| GitHub | PR state, merge history and verification evidence |

Collectors stream their files, so very large transcripts and rollouts are read in full. `npm run blackbox -- doctor --json` lists any file a scan could not read, because its usage would otherwise be missing without notice.

For Aider and other tools without a native adapter, emit the [telemetry contract](docs/agent-loop-telemetry-v1.md) and import a batch locally:

```sh
npm run blackbox -- telemetry import --file batch.json --json
```

The same records can be sent over HTTP or OTLP. Include a PR reference and record each independently billed run once (a parent total that already includes its children must not be added again). [Tool integrations](docs/TOOL-INTEGRATIONS.md) includes an architect/editor example and the attribution rules.

Optional hooks record agent activity and tool outcomes. They classify events without saving prompt text, command arguments or tool output. Install them with `npm run blackbox -- hooks install`; the installer backs up the client configuration and preserves unrelated hooks.

You can run `npm run blackbox -- mcp` to let an agent check collection status, link its work to a PR or query the comparisons. Collectors and runtime usage records provide the metering. A running collector or delivery worker continues collecting when you close the dashboard or MCP session.

## Local setup

Use Node.js 22 or newer. From the checkout:

```sh
npm install
npm run blackbox -- doctor --json
npm run blackbox -- init --json     # First setup only; skip if config already exists
npm run blackbox -- scan --full
npm run blackbox -- efficiency refresh
npm run dev
```

Open [localhost:4002](http://localhost:4002). The first scan imports local usage. Populating the comparisons also requires GitHub PRs, usage linked to those PRs, and completed assessments.

Add the repositories you want to track to `~/.blackbox/config.yaml`, preserving the other settings:

```yaml
deliveries:
  repos:
    - owner/repository
  assessor:
    rubric_mode: project-guide-v1
```

Set `BLACKBOX_GITHUB_TOKEN` to a token with read access to those repositories, or map repositories to GitHub CLI accounts with `deliveries.github_accounts`. Open Settings in the dashboard to choose the assessor provider and model, supply its API key, and enable automatic assessment for new PRs. OpenAI, Anthropic, DeepInfra and OpenRouter have presets; other providers and local servers can use a compatible endpoint. Choose an assessor endpoint that can receive the selected repository content.

Then synchronize PR metadata and keep the workers running. Run each worker in its own terminal or under a service manager:

```sh
npm run blackbox -- deliveries sync --json
npm run blackbox -- deliveries worker --json
npm run blackbox -- efficiency worker
```

The delivery worker scans local sources, polls GitHub and processes assessment jobs. Post-merge survival is checked once per merged PR, after its survival window closes, against a local commits-only mirror of the delivery branch rather than repeated API calls. The efficiency worker rebuilds the cached dashboard summary. The page refreshes automatically while open.

Initial GitHub synchronization covers the last 30 days. Older PRs and paid historical assessments are separate steps; [historical reassessment](docs/delivery-economics.md#historical-pr-reassessment) documents preparation, budgets and resumable workers. Importing metadata does not automatically assess the entire history. After a historical import, `deliveries.sync_since` sets a collection boundary so that closed PRs older than it are not retried automatically.

[Setup reference](docs/SETUP.md) covers source paths and configuration options. [Delivery setup](docs/delivery-economics.md#configure-and-start) covers GitHub access and assessment configuration.

## Shared teams

A shared Blackbox instance collects authorized repository telemetry from developers' machines and compares the team's PR history. GitHub sign-in controls member access, and each machine has its own revocable credential. The macOS/Linux connector scans locally and forwards records through a durable queue.

Deploy the server using [Team setup](docs/TEAM.md), which covers Docker Compose, the GitHub App, repository access and invitations. Build the connector package with:

```sh
npm run pack:connector
```

Install the resulting package on each developer machine and connect it to your server:

```sh
npm install -g /path/to/blackbox-connector-0.4.0.tgz
blackbox connect https://blackbox.example.com
blackbox collector status --json
```

Connection setup installs hooks, registers MCP with supported installed clients, and starts the background collector. Connecting a machine preserves its local history. Uploading that history requires an explicit import for the repositories you choose.

## Configuration and pricing

Configuration lives in `~/.blackbox/config.yaml`. Environment variables take precedence over that file, followed by legacy split files and shipped defaults. The [example configuration](data/config.example.yaml) documents the settings; `npm run blackbox -- config --json` shows their effective values and where they came from.

Assessor settings apply to future assessments. Historical results retain their assessment version, and reassessment is explicit. Advanced assessor settings include custom endpoints, provider routing and assessment pricing.

API-equivalent costs use dated model rates, including when you want to value subscription usage at API prices. You can also select reported or marginal costs where the runtime has recorded them. Check prices with:

```sh
npm run blackbox -- rates --check --json
npm run blackbox -- rates --apply --json
```

Applying a rate change adds a dated entry so historical usage keeps its applicable price. Unpriced records remain visible as missing cost rather than becoming free, and so do Skeleton Crew usage packets that report all zeros because their meter query found nothing. [Delivery economics](docs/delivery-economics.md) describes the cost bases and evidence rules.

## Design

The dashboard is a dark flight-recorder terminal: near-black surfaces, 1px hairline borders, JetBrains Mono throughout, small uppercase letter-spaced section labels, and color reserved for data. The [design system](docs/design/system/README.md) has the usage rules, every token with a usage note, and a guideline and static preview for each dashboard component. Tokens are CSS custom properties in [`src/app/globals.css`](src/app/globals.css), named as in [`tokens.json`](docs/design/system/tokens.json); use a variable rather than a literal color. Component styles are in [`src/app/efficiency.css`](src/app/efficiency.css).

Chart colors carry meaning, so keep them when you add a view: `--series-merged` (blue) for merged spend, `--series-trend` (the same blue) for the cost trend, `--series-unmerged` (amber) for closed-unmerged spend, `--series-work` (green) for work units delivered, and `--size-1` to `--size-7` for task-size buckets. Show an unknown value as `—` or a gap, never as zero.

The mark is four spend bars on a shared baseline with the outlier lit. [`LedgerIcon`](src/components/ledger-icon.tsx) colors that bar by burn state: nominal, improving, elevated, over budget or no data.

## Development

Blackbox uses Next.js, TypeScript and SQLite through better-sqlite3. Its primary local store is `~/.blackbox/blackbox.db`. Team deployments and connectors keep their own server and queue state.

```sh
npm test
npm run typecheck
npm run lint
npm run build
npm run blackbox -- help
```

Tests use temporary databases. Legacy commit-point and parity commands remain available for existing integrations; the dashboard uses PR assessments. The telemetry APIs and CLI support collection, reconciliation and historical backfill independently of the UI.

## License

Apache-2.0.
