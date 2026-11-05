import { observationSchema } from "../agent-loop/contract";
/** Only metering/context fields cross the team boundary; arbitrary OTLP attributes never do. */
export function cleanObservation(raw: unknown) {
  const o = observationSchema.parse(raw);
  const take = (v: unknown, keys: string[]) => {
    const obj =
      v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    return Object.fromEntries(
      keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]),
    );
  };
  const arm = (v: unknown) =>
    take(v, [
      "arm_id",
      "model",
      "provider",
      "effort",
      "agent",
      "runtime",
      "scaffold_version",
      "prompt_profile_version",
      "tool_profile_version",
      "policy_version",
      "billing_plan_id",
      "billing_mode",
    ]);
  const payload = take(o.payload, [
    "status",
    "success",
    "verdict",
    "github",
    "workflow",
    "human_intervention",
    "replaces_local_sessions",
  ]);
  if (o.payload.github)
    payload.github = take(o.payload.github, ["repository_id", "pull_request"]);
  if (o.payload.workflow)
    payload.workflow = take(o.payload.workflow, [
      "id",
      "version",
      "configuration_hash",
    ]);
  if (o.payload.human_intervention)
    payload.human_intervention = take(o.payload.human_intervention, [
      "level",
      "minutes",
    ]);
  if (o.payload.replaces_local_sessions)
    payload.replaces_local_sessions = o.payload.replaces_local_sessions.map(
      (s) => take(s, ["source", "session_id"]),
    );
  if (o.payload.usage)
    payload.usage = take(o.payload.usage, [
      "total_tokens",
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_write_tokens",
      "cache_write_1h_tokens",
      "reasoning_tokens",
      "tool_calls",
    ]);
  if (o.payload.costs)
    payload.costs = take(o.payload.costs, [
      "charged_usd",
      "marginal_usd",
      "api_equivalent_usd",
      "currency",
      "billing_plan_id",
      "billing_mode",
      "price_book_version",
    ]);
  for (const k of ["arm", "selected"])
    if (o.payload[k]) payload[k] = arm(o.payload[k]);
  return observationSchema.parse({
    ...take(o, [
      "schema_version",
      "event_id",
      "event_name",
      "occurred_at",
      "task_id",
      "episode_id",
      "attempt_id",
      "run_id",
      "stage",
      "trace_id",
      "span_id",
    ]),
    producer: take(o.producer, ["name", "version", "environment"]),
    loop: take(o.loop, ["name", "version"]),
    attributes: {},
    payload,
  });
}
