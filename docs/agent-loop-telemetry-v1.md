# Agent Loop Telemetry Contract v1

This contract lets any coding tool, wrapper, or orchestrator emit durable facts without importing
Blackbox code or sharing Blackbox's database. Blackbox can be absent, upgraded,
or redeployed independently; a producer only needs the versioned JSON contract
and HTTP boundary.

The language-neutral artifacts are:

- [`schema.json`](../contracts/agent-loop-telemetry/v1/schema.json) — one observation
- [`openapi.yaml`](../contracts/agent-loop-telemetry/v1/openapi.yaml) — ingestion and evidence APIs
- [`fixtures/batch-valid.json`](../contracts/agent-loop-telemetry/v1/fixtures/batch-valid.json) — full lifecycle, including additive fields
- [`fixtures/batch-duplicate.json`](../contracts/agent-loop-telemetry/v1/fixtures/batch-duplicate.json) — idempotent replay
- [`fixtures/batch-invalid.json`](../contracts/agent-loop-telemetry/v1/fixtures/batch-invalid.json) — representative validation failures
- [`fixtures/otlp-opaque-identities.json`](../contracts/agent-loop-telemetry/v1/fixtures/otlp-opaque-identities.json) — allowlist-free OTLP provider/model/runtime fixture

## Producer contract

Every observation has `schema_version: "1.0"`, a stable `event_id`, the event
and UTC occurrence time, producer and loop identities, task and episode IDs,
optional attempt/run/stage/trace/span IDs, and open `attributes` and `payload`
objects. Unknown additive fields survive validation and are stored with the
raw envelope.

For task cohort filters, an admission may provide `repo` in its payload or
attributes. Blackbox also accepts the common additive alias `repo_id`; this
keeps producer-native repository identifiers available without changing the
generic envelope.

The seven v1 events are:

1. `agent_loop.task.admitted`
2. `agent_loop.route.decided`
3. `agent_loop.run.started`
4. `agent_loop.run.completed`
5. `agent_loop.evaluation.recorded`
6. `agent_loop.task.completed`
7. `agent_loop.quality.updated`

Routing and run events identify an arm with required `arm_id` and `model`.
Provider, effort, agent/runtime, scaffold, prompt/tool profile, policy, and
billing identity are named fields so an arm means the same thing over time.

Optional delivery-economics fields under `payload` are `github` (string
`repository_id` and integer `pull_request`), `human_intervention` (nullable
`level` 0–3 and optional nullable `minutes`), and `replaces_local_sessions`
(an array of `source`/`session_id` pairs for complete native-session replacement).
No sizing or self-grading is required from producers. Intervention telemetry is
not trusted verification. See [delivery economics](delivery-economics.md) for
independent assessment, attribution, separate verifier authentication, and APIs.

Token buckets live under `payload.usage`. `input_tokens` and `output_tokens`
are inclusive normalized totals. Cache read/write buckets are input subtypes,
and `reasoning_tokens` is an output subtype, so total tokens is exactly input
plus output; adding the subtype buckets would double count. Valuations remain separate under
`payload.costs`: `charged_usd` is the amount assigned to the account,
`marginal_usd` is the incremental bill impact, and `api_equivalent_usd` is the
price-book value of the same usage. Do not collapse these into one ambiguous
cost. `billing_mode: mixed` is valid for task/episode rollups; an individual
run should normally report one concrete mode.

## HTTP boundary

`POST /api/v1/observations/batch` accepts 1–500 observations. A valid envelope
returns `202`, even if individual observations were rejected, with accepted
and duplicate counts plus `rejected` item details. An exact replay of an
`event_id` and content is a duplicate. Reusing that ID for different content
is an immutable-ID rejection. Malformed JSON/envelopes return `400`; an
unsupported schema major returns `422`.

`GET /api/v1/observations/schema` returns contract metadata and the embedded
JSON Schema. `GET /api/v1/evidence/arms` returns the versioned routing-evidence
snapshot and supports `window`, `repo`, `task_type`, `loop`, and `stage`
filters, plus exact opaque `provider`, `model`, `runtime`, and `transport`
filters. No vendor/model prefix allowlist is applied. Evidence and schema reads
support `ETag`/`If-None-Match`.

Standard OTLP/HTTP clients may instead export to `POST /v1/logs` and
`POST /v1/traces`. Both endpoints accept `application/json` (OTLP lowerCamelCase
JSON) and `application/x-protobuf`, with optional `Content-Encoding: gzip`, and
respond in the request format. OTLP success is `200`; valid exports containing
bad candidate Agent Loop log bodies return OTLP `partialSuccess`. Malformed,
unsupported, or over-limit bodies return an OTLP Status error. The default
compressed and decompressed body ceiling is 64 MiB and can be changed with
`BLACKBOX_OTLP_MAX_BODY_BYTES` or `agent_loop.otlp_max_body_bytes`.

A canonical v1 envelope belongs in the OTLP `LogRecord.body`, either as a
KeyValueList/object or a JSON-object string. Unrelated logs and every span are
accepted as opaque transport/health records; a generic structured log is not
mistaken for an Agent Loop event. Exact replays converge in the same immutable
ledger as the JSON batch fallback. `schemaUrl` is optional. Producers should
pin their semantic-convention version using `crew.semconv.version` (Skeleton
Crew currently emits `1.42.0`) rather than inventing a GenAI schema URL.

The telemetry projections remain available through the authenticated evidence API.
Efficiency is the only dashboard route and uses the shared ingestion and cost records.

Set `BLACKBOX_AGENT_LOOP_TOKEN`, or `agent_loop.bearer_token` in
`~/.blackbox/config.yaml`, for Bearer authentication. Authentication is
required by default, including on loopback. A localhost-bound development
server may explicitly set `BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK=1` or
`agent_loop.allow_loopback_unauthenticated: true`. Hostname is not proof of the
network peer, so never enable that bypass behind a proxy or on a public
listener. Non-loopback requests always require a configured matching token.

Collector/resource health attributes are optional for direct clients. When
present, Blackbox records these exact opaque values:

- `service.name`, `service.instance.id`
- `crew.telemetry.gateway.name`, `.version`, `.instance`
- `crew.telemetry.replay.cursor`, `.lag_events`
- `crew.telemetry.outbox.pending`, `.oldest_age_ms`
- `crew.telemetry.quarantine.pending`
- `gen_ai.provider.name`, `gen_ai.request.model` / `gen_ai.response.model`
- `crew.runtime.name`, `crew.arm.id`, `crew.model.effort`, `crew.agent.name`

Replay lag is an event count. Timestamp lag remains independently derivable
from observed and received times.

## Evidence semantics

Routing evidence is attributed to an episode's initial `route.decided` arm.
All runs in that episode—including retries and escalations—contribute their
tokens, time, and three cost valuations to that initial arm. The terminal task
outcome, first-pass gate evidence, and delayed quality evidence follow the same
policy attribution. `execution_arms` separately preserves which arms actually
ran and which owned the final run for drill-down.

When a historical episode has no route decision, the earliest run provides a
fallback identity and the row is explicitly marked `observational`; it is not
presented as randomized routing evidence. Frontier membership also requires a
minimum evidence count and uses success rate against failure-inclusive cost per
successful task.

## Storage and rebuilds

`agent_loop_observations` is the append-only source of truth. The task,
decision, run, evaluation, and outcome tables are disposable projections. They
can be deleted and deterministically rebuilt from the raw envelopes, so a new
projection does not require producers to replay data or adopt Blackbox's
private schema.

OTLP receipt and log provenance is immutable. Raw trace-class transport rows
are deliberately retained for seven days and then purged; their compact health
rollups remain. This cleanup never deletes canonical observations or their
evidence projections. Quarantined canonical candidates remain inspectable so
outbox/replay failures are data health rather than silent loss. Legacy
`nil`/`unknown` arm identities are reported as health debt and excluded from
economics and Pareto frontiers.

## OpenTelemetry mapping

The contract is transport-neutral. A producer can also emit OTel spans using
the envelope's `trace_id`, `span_id`, event name, and IDs. Token buckets map to
the OpenTelemetry GenAI usage attributes; cost valuations and routing identity
remain contract attributes until vendor-neutral semantic conventions cover
them. OTLP/HTTP is an adapter around the same v1 parser and does not change the
observation vocabulary.

Optional `payload.workflow` identifies the whole execution configuration: `{ "id": "coding-pipeline", "version": "1", "configuration_hash": "<canonical SHA256>" }`. Emit at admission for inheritance, or on each run. See [delivery economics](delivery-economics.md#efficiency-homepage) for complete definitions and shared model-credit semantics. Existing v1 producers remain compatible; missing configuration remains explicitly incomplete.


## Local import and model combinations

`blackbox telemetry import --file batch.json --json` accepts the same batch envelope offline. Use `--file -` for standard input. It returns per-record acknowledgments and exits nonzero on rejection. Files are bounded to 8 MiB and batches to 500 observations. Use producer-prefixed, stable event/task/episode/run IDs; a replay must preserve both ID and content. The connected machine collector forwards these records when the repository is authorized and PR identity is present.

No workflow registration is required to compare model combinations. All attributed runs on the same GitHub PR contribute to one full-PR cost, irrespective of producer or run order. Aider architect/editor runs, Claude Code or Codex subagents, sequential model switches, and manual tool handoffs use the same rule. Task/run self-reported success is not independent PR verification. See [tool integrations](TOOL-INTEGRATIONS.md).
