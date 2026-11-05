export const billingModes = [
  "metered",
  "subscription",
  "local",
  "mixed",
  "unknown",
] as const;
export type BillingMode = (typeof billingModes)[number];
export const billingLabels: Record<BillingMode, string> = {
  metered: "API",
  subscription: "Subscription",
  local: "Local",
  mixed: "Mixed",
  unknown: "Unknown",
};
export function billingMode(value: unknown): BillingMode {
  return billingModes.includes(value as BillingMode)
    ? (value as BillingMode)
    : "unknown";
}
/** Unknown records cannot establish that a whole PR used one billing mode. */
export function combinedBilling(
  modes: (BillingMode | undefined)[],
): BillingMode {
  if (!modes.length || modes.some((m) => !m || m === "unknown"))
    return "unknown";
  const distinct = new Set(modes);
  return distinct.size === 1 ? modes[0]! : "mixed";
}
export interface ModelDimensions {
  key: string;
  label: string;
  provider: string;
  model: string;
  effort: string;
}
/** Native historical keys omit the serving provider; fall back to the model vendor. */
export function modelDimensions(value: {
  key: string;
  label: string;
}): ModelDimensions {
  let provider: unknown, model: unknown, effort: unknown;
  try {
    const key: unknown = JSON.parse(value.key);
    if (Array.isArray(key)) [provider, model, effort] = key;
  } catch {
    /* Legacy opaque identities remain selectable. */
  }
  const name = typeof model === "string" ? model : value.key;
  const vendor = /^(?:gpt-|o[134](?:-|$)|chatgpt-)/i.test(name)
    ? "openai"
    : /^claude-/i.test(name)
      ? "anthropic"
      : /^gemini-/i.test(name)
        ? "google"
        : /^(?:qwen[\d/-]|qwen\/)/i.test(name)
          ? "qwen"
          : /^deepseek/i.test(name)
            ? "deepseek"
            : "unknown";
  return {
    key: value.key,
    label: value.label,
    provider: typeof provider === "string" && provider ? provider : vendor,
    model: name,
    effort: typeof effort === "string" && effort ? effort : "unknown",
  };
}
export const providerLabel = (value: string) =>
  ({
    openai: "OpenAI",
    anthropic: "Anthropic",
    google: "Google",
    qwen: "Qwen",
    deepseek: "DeepSeek",
    openrouter: "OpenRouter",
    deepinfra: "DeepInfra",
    unknown: "Unknown",
  })[value] ?? value;

/** An unordered set of observed models and efforts, independent of tool, stage, or workflow naming. */
export function modelCombination(
  models: { key: string; label: string }[],
  unknownModel = false,
) {
  if (unknownModel) return null;
  const members = [
    ...new Map(
      models.map((value) => {
        const m = modelDimensions(value);
        return [JSON.stringify([m.provider, m.model, m.effort]), m] as const;
      }),
    ).entries(),
  ].sort(([a], [b]) => a.localeCompare(b));
  if (members.length < 2) return null;
  return {
    key: JSON.stringify([
      "combination",
      members.map(([key]) => JSON.parse(key)),
    ]),
    label: members
      .map(([, m]) =>
        [
          m.provider === "unknown" ? null : m.provider,
          m.model,
          m.effort === "unknown" ? null : m.effort,
        ]
          .filter(Boolean)
          .join(" / "),
      )
      .join(" + "),
    observed: true,
  };
}
