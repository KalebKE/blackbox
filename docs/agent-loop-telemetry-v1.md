# Agent Loop Telemetry Contract v1

This contract lets an orchestrator emit durable facts without importing
Blackbox code or sharing Blackbox's database. Blackbox can be absent, upgraded,
or redeployed independently; a producer only needs the versioned JSON contract
and HTTP boundary.

The language-neutral artifacts are:

- [`schema.json`](../contracts/agent-loop-telemetry/v1/schema.json) — one observation
- [`openapi.yaml`](../contracts/agent-loop-telemetry/v1/openapi.yaml) — ingestion and evidence APIs
- [`fixtures/batch-valid.json`](../contracts/agent-loop-telemetry/v1/fixtures/batch-valid.json) — full lifecycle, including additive fields
- [`fixtures/batch-duplicate.json`](../contracts/agent-loop-telemetry/v1/fixtures/batch-duplicate.json) — idempotent replay
- [`fixtures/batch-invalid.json`](../contracts/agent-loop-telemetry/v1/fixtures/batch-invalid.json) — representative validation failures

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
filters. Evidence and schema reads support `ETag`/`If-None-Match`.

The generic `/agent-loops` dashboard reads the same projections directly. It
shows data health, policy-attributed arm economics and frontiers, execution
ownership, route-decision audits, and failed episodes that consumed at least
80% of an emitted cost cap. It has no producer-specific naming or database
dependency.

Set `BLACKBOX_AGENT_LOOP_TOKEN`, or `agent_loop.bearer_token` in
`~/.blackbox/config.yaml`, for Bearer authentication. Authentication is
required by default, including on loopback. A localhost-bound development
server may explicitly set `BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK=1` or
`agent_loop.allow_loopback_unauthenticated: true`. Hostname is not proof of the
network peer, so never enable that bypass behind a proxy or on a public
listener. Non-loopback requests always require a configured matching token.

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

## OpenTelemetry mapping

The contract is transport-neutral. A producer can also emit OTel spans using
the envelope's `trace_id`, `span_id`, event name, and IDs. Token buckets map to
the OpenTelemetry GenAI usage attributes; cost valuations and routing identity
remain contract attributes until vendor-neutral semantic conventions cover
them. This release accepts JSON/HTTP. Native OTLP protobuf ingestion is a
deliberate later adapter and does not change the v1 observation vocabulary.
