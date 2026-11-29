<p align="center">
  <img src="assets/blackbox-icon.svg" alt="Blackbox mark" width="140">
</p>

# Blackbox

Blackbox tracks how much your coding agents spend and how much work they deliver, then uses your PR history to compare the cost of tasks of similar size. You can pick a task-size bucket, set the success rate you need, and see the models ranked by the cost of completing that work.

The dashboard runs at [localhost:4002](http://localhost:4002). You can use it on your own machine or collect telemetry from a team on a shared server.

## Efficiency dashboard

The cards show cost per successful work unit, compared PR spend and fleet cost, along with assessed work and the merge rate. The timeline tracks cost per work unit over time. You can switch the timeline to PR spend or work delivered, with delivered work split by task size. Compared PR cost covers the work included in that comparison; fleet cost also includes usage that has not been linked to a PR.

Screenshots use synthetic data and illustrative model names.

![Efficiency cards, cost per work unit over time, and spend by merge outcome, using example data](assets/screenshots/efficiency-overview.png)

The cost-by-size chart plots every model that meets your filters. Hover over a point to see its model, effort and cost, or select a bucket to see all the qualifying models ranked by cost per success. You can compare newer and older models on similar amounts of work and follow their costs as tasks get larger.

![Models ranked by cost within a task-size bucket, with a model and effort hover tooltip, using example data](assets/screenshots/models-by-task-size.png)

Rankings start at a minimum 90% observed success rate and 10 known PR outcomes. Open Filters to change those thresholds or select a provider, model, reasoning effort or billing mode. Comparison filters update immediately. The time range stays visible above the dashboard, and its Filters button contains repository and outcome selection along with the other global controls.

Cost predictability shows median and 90th-percentile PR costs, with unsuccessful and unknown outcomes marked separately. The spend-by-outcome chart shows how much went into merged PRs and how much went into PRs closed without merging.

![Cost predictability with median, P90, and unsuccessful PR costs, using example data](assets/screenshots/cost-predictability.png)

## Work units and cost

Blackbox uses an independent assessor to estimate task complexity and the hours an experienced engineer would need to complete the work. The default score is:

```text
work units = 0.5 × (complexity points / 3) + 0.5 × (estimated expert hours / 4)
```

A task assessed at 3 points and 4 expert hours is one work unit. You can configure the weights and bucket boundaries, and each scoring configuration has its own version.

The timeline and model rankings use different denominators:

| View | Calculation |
| --- | --- |
| Efficiency cards and timeline | Total compared PR cost / successful work units |
| Model rankings within a size bucket | Total attributed PR cost / successful PRs |

Both include the recorded cost of failed attempts and retries. Merged is the default success criterion. Verified clean requires additional evidence about testing, intervention and post-merge survival; its requirements are in [delivery economics](docs/delivery-economics.md).

Missing prices or unknown outcomes keep a candidate out of the qualifying rankings, and you can inspect those candidates below the list. Historical comparisons reflect the work assigned to each model and the telemetry available for those PRs.

## Models and model combinations

The Models tab uses PRs where the recorded work came from one model at one effort setting and provider. A PR that spans models, effort settings or providers belongs in Model combinations, where its full attributed cost and outcome count once. Retries and subagents contribute their usage to that same PR.

Combinations group the same models, efforts and providers across tools, regardless of their execution order. A combination can come from Aider's architect/editor setup, a parent agent and its subagents, or a custom harness. Explicitly registered, versioned workflows appear in a separate Workflows tab when present.

![Model combinations compared by task size and ranked by cost per success, using example data](assets/screenshots/model-combinations.png)

## Telemetry collection

| Tool or source | Collection |
| --- | --- |
| Claude Code | Native transcript collector, including nested subagent transcripts |
| Codex | Native rollout collector, including subagent rollouts and recorded model switches |
| Google Antigravity (`agy`) | Native collector over agy's conversation stores: interactive, print-mode, Skeleton Crew workflow sessions and agy's subagents |
| Aider and custom tools | A wrapper or exporter sends measured usage through the generic JSON contract |
| LiteLLM and LM Studio | Local usage-log adapters |
| GitHub | PR state, merge history and verification evidence |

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
```

Set `BLACKBOX_GITHUB_TOKEN` to a token with read access to those repositories. Open Settings in the dashboard to choose the assessor provider and model, supply its API key, and enable automatic assessment for new PRs. OpenAI, Anthropic, DeepInfra and OpenRouter have presets; other providers and local servers can use a compatible endpoint. Choose an assessor endpoint that can receive the selected repository content.

Then synchronize PR metadata and keep the workers running. Run each worker in its own terminal or under a service manager:

```sh
npm run blackbox -- deliveries sync --json
npm run blackbox -- deliveries worker --json
npm run blackbox -- efficiency worker
```

The delivery worker scans local sources, polls GitHub and processes assessment jobs. The efficiency worker rebuilds the cached dashboard summary. The page refreshes automatically while open.

Initial GitHub synchronization covers the last 30 days. Older PRs and paid historical assessments are separate steps; [historical reassessment](docs/delivery-economics.md#historical-pr-reassessment) documents preparation, budgets and resumable workers. Importing metadata does not automatically assess the entire history.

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

Applying a rate change adds a dated entry so historical usage keeps its applicable price. Unpriced records remain visible as missing cost. [Delivery economics](docs/delivery-economics.md) describes the cost bases and evidence rules.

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
