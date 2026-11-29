# Coding-tool integrations

Blackbox compares the models used on a PR. A tool name, routing stage, or framework-specific workflow ID is not required to form a model combination.

| Tool | Collection path | PR attribution |
| --- | --- | --- |
| Claude Code | Native transcript collector, including nested subagent transcripts | Link the parent and subagent sessions to the same PR through recorded context, CLI, or MCP. |
| Codex | Native rollout collector, including subagent rollouts | Link the participating sessions to the same PR. Recorded model switches retain their own usage. |
| Google Antigravity (`agy`) | Native collector over `~/.gemini/antigravity-cli/conversations/*.db`, one row per model call (context compactions included) | A subagent's calls carry its parent conversation's session id, so linking the parent session links both. |
| Aider | A wrapper/exporter emits the generic JSON contract through CLI import or HTTP | Architect and editor runs carry the same PR reference, directly or inherited from task admission. No automatic Aider transcript adapter is installed. |
| Any other tool | Same JSON contract; canonical events can also travel over OTLP | Emit the GitHub repository ID and PR number. Tool/model/provider names are arbitrary strings. |

[Aider architect mode](https://aider.chat/docs/usage/modes.html) uses architect and editor models. [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) and [Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) can use different models. Blackbox does not depend on their orchestration semantics.

## Minimal integration

Emit one `agent_loop.run.completed` observation for each independent metered run, with a unique producer-prefixed `run_id`, exact provider/model/effort, runtime/tool name, and measured usage/cost. Failed runs and retries must be included. Every observation needs the standard envelope fields described in the [contract](agent-loop-telemetry-v1.md).

Attach `payload.github: {"repository_id":"123", "pull_request":42}` to each run, or emit one `agent_loop.task.admitted` with that reference and reuse its `task_id` and `episode_id`. All tools and subagents contributing to that PR then share one outcome and full-PR cost. If a session spans several PRs, use explicit request/run-level attribution; do not assign all its usage to each PR.

The [Aider architect/editor example](../contracts/agent-loop-telemetry/v1/examples/aider-architect-editor.json) is synthetic. Replace its IDs, timestamps, PR, exact models, and usage/costs with actual recorded values before importing:

```sh
blackbox telemetry import --file batch.json --json
# Or pipe the same JSON envelope to:
blackbox telemetry import --file - --json
```

Import works without a running dashboard. A connected machine forwards authorized repository records automatically. Explicit historical team import remains opt-in; the connector does not automatically upload events older than its connection time.

Alternatively POST the envelope to `/api/v1/observations/batch` with the configured standalone telemetry bearer token or a repository-scoped team telemetry credential. The request shape is `{"schema_version":"1.0","observations":[...]}`. Preserve stable IDs and content when retrying; inspect per-record acknowledgments. A successful HTTP response can contain individual rejections.

## Accounting rules

- Record each independently billed call/run once. Do not send a parent aggregate that already includes separately reported child usage. Do not sum cumulative token snapshots as independent runs.
- When exporting usage already captured by a native collector, either use just the native source or the contract's explicit complete-session replacement mechanism. Matching model names or totals are not enough to deduplicate two independent feeds.
- `input_tokens` and `output_tokens` are inclusive totals; cache and reasoning counters are subtypes. Missing prices or billing mode remain unknown. Subscription token valuation is not a claimed subscription invoice allocation.
- Model combinations are unordered sets of observed provider/model/effort identities. They do not establish an architect/editor sequence, agent count, or causal capability. The same combination groups together across tools.
- PR cost includes every linked retry, unsuccessful attempt, and contributing model. Each PR counts once. Mixed-model PRs do not give each participant independent single-model success credit.
- Explicit named workflows are optional. Only a registered ID, version, and configuration hash identifies a repeatable workflow; these appear separately when present.

The MCP server provides context linking and comparisons. It is not the usage meter; token counts and costs should come from the runtime or provider.
