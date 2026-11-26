import { teamMode } from "../team/config";
import { teamRepos } from "../team/db";
import { z } from "zod";
import { expandHome, loadConfig } from "../config";
import fs from "node:fs";

export const ASSESSOR_PROVIDERS = {
  openai: {
    label: "OpenAI",
    url: "https://api.openai.com/v1/chat/completions",
    key_env: "OPENAI_API_KEY",
  },
  anthropic: {
    label: "Anthropic",
    url: "https://api.anthropic.com/v1/messages",
    key_env: "ANTHROPIC_API_KEY",
  },
  openrouter: {
    label: "OpenRouter",
    url: "https://openrouter.ai/api/v1/chat/completions",
    key_env: "OPENROUTER_API_KEY",
  },
  deepinfra: {
    label: "DeepInfra",
    url: "https://api.deepinfra.com/v1/openai/chat/completions",
    key_env: "DEEPINFRA_API_KEY",
    fallback_key_env: "DEEPINFRA_TOKEN",
  },
  compatible: {
    label: "OpenAI-compatible endpoint",
    url: undefined,
    key_env: "BLACKBOX_ASSESSOR_KEY",
  },
} as const;

type AssessorProvider = keyof typeof ASSESSOR_PROVIDERS;
export const assessorProviderSchema = z.enum(
  Object.keys(ASSESSOR_PROVIDERS) as AssessorProvider[],
);

export const deliveryConfigSchema = z
  .object({
    efficiency: z.record(z.string(), z.unknown()).optional(),
    workflows: z
      .array(
        z.object({
          id: z.string().min(1),
          name: z.string().min(1),
          version: z.string().min(1),
          configuration: z.record(z.string(), z.unknown()),
        }),
      )
      .default([]),
    github_token: z.string().optional(),
    github_accounts: z.record(z.string(), z.string().min(1)).optional(),
    webhook_secret: z.string().optional(),
    verifier_token: z.string().optional(),
    admin_token: z.string().optional(),
    repos: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/)).default([]),
    branches: z.record(z.string(), z.string()).default({}),
    survival_days: z.number().int().min(1).max(90).default(7),
    hourly_rate_usd: z.number().nonnegative().nullable().default(null),
    poll_seconds: z.number().int().min(30).default(300),
    sync_since: z.string().datetime({ offset: true }).optional(),
    assessor: z
      .object({
        enabled: z.boolean().default(false),
        rubric_mode: z
          .enum(["expert-hours-v1", "project-guide-v1"])
          .default("expert-hours-v1"),
        guide_bundle: z.string().optional(),
        temperature: z.number().min(0).max(2).optional(),
        reasoning_effort: z.enum(["none", "low", "medium", "high"]).optional(),
        provider: assessorProviderSchema.default("compatible"),
        anthropic_version: z.string().default("2026-10-21"),
        url: z.string().url().optional(),
        key: z.string().optional(),
        key_file: z.string().optional(),
        credentials: z
          .record(z.string(), z.object({ key_file: z.string() }))
          .optional(),
        provider_only: z.array(z.string().min(1)).optional(),
        route: z
          .object({
            provider: assessorProviderSchema,
            model: z.string().min(1),
            canonical_model: z.string().min(1),
            url: z.string().url().optional(),
            key: z.string().optional(),
            key_file: z.string().optional(),
            provider_only: z.array(z.string().min(1)).optional(),
            input_per_million: z.number().nonnegative(),
            output_per_million: z.number().nonnegative(),
          })
          .optional(),
        model: z.string().min(1).optional(),
        max_turns: z.number().int().min(1).max(50).default(12),
        max_output_tokens: z.number().int().min(128).max(32768).default(4096),
        max_context_chars: z
          .number()
          .int()
          .min(1000)
          .max(1000000)
          .default(120000),
        timeout_seconds: z.number().int().min(1).max(900).default(180),
        input_per_million: z.number().nonnegative().optional(),
        output_per_million: z.number().nonnegative().optional(),
      })
      .prefault({}),
  })
  .prefault({});

export type DeliveryConfig = z.infer<typeof deliveryConfigSchema>;

/** One precedence rule for the worker and the settings editor. Status reads never read key files. */
export function assessorCredential(
  a: DeliveryConfig["assessor"],
  provider: AssessorProvider,
  readKey = false,
) {
  const source =
    a.route?.provider === provider
      ? a.route
      : a.provider === provider
        ? a
        : undefined;
  const override =
    a.route?.provider === provider
      ? "BLACKBOX_ASSESSOR_ROUTE_KEY"
      : "BLACKBOX_ASSESSOR_KEY";
  const result = (
    key: string | undefined,
    source: "environment" | "saved" | "missing",
    locked = false,
    configured = !!key,
  ) => ({
    key: readKey ? key : undefined,
    status: { configured, source, locked },
  });
  if (process.env[override] !== undefined)
    return result(process.env[override], "environment", true);
  if (source?.key !== undefined) return result(source.key, "saved");
  const file = source?.key_file ?? a.credentials?.[provider]?.key_file;
  if (file) {
    // Execution must fail on a broken explicit key file. The editor must still open so it can be repaired.
    if (readKey)
      return result(fs.readFileSync(expandHome(file), "utf8").trim(), "saved");
    try {
      if (fs.statSync(expandHome(file)).isFile())
        return result(undefined, "saved", false, true);
    } catch {}
  }
  const preset = ASSESSOR_PROVIDERS[provider];
  for (const name of [
    preset.key_env,
    ...("fallback_key_env" in preset ? [preset.fallback_key_env] : []),
  ]) {
    if (process.env[name] !== undefined)
      return result(process.env[name], "environment");
  }
  return result(undefined, "missing");
}
/** An explicitly declared provider alias changes transport, not the assessed model/rubric. */
export function assessorExecution(
  a: DeliveryConfig["assessor"],
  readKeys = true,
): DeliveryConfig["assessor"] {
  const r = a.route;
  if (!r) return a;
  if (r.canonical_model !== a.model)
    throw new Error("Assessor route must declare the existing canonical model");
  const preset = ASSESSOR_PROVIDERS[r.provider];
  return {
    ...a,
    ...r,
    url: r.url ?? preset.url,
    key: readKeys ? assessorCredential(a, r.provider, true).key : undefined,
    route: undefined,
  };
}
export function publicAssessor(a: DeliveryConfig["assessor"]) {
  const settings = { ...a };
  delete settings.key;
  if (settings.route) {
    settings.route = { ...settings.route };
    delete settings.route.key;
  }
  return settings;
}

export function deliveryConfig(readKeys = true): DeliveryConfig {
  const raw = deliveryConfigSchema.parse(loadConfig().deliveries ?? {});
  if (teamMode()) raw.repos = teamRepos().map(r => r.name);
  raw.github_token = process.env.BLACKBOX_GITHUB_TOKEN ?? raw.github_token;
  raw.webhook_secret =
    process.env.BLACKBOX_GITHUB_WEBHOOK_SECRET ?? raw.webhook_secret;
  raw.verifier_token =
    process.env.BLACKBOX_DELIVERY_VERIFIER_TOKEN ?? raw.verifier_token;
  raw.admin_token =
    process.env.BLACKBOX_DELIVERY_ADMIN_TOKEN ?? raw.admin_token;
  raw.assessor.url = process.env.BLACKBOX_ASSESSOR_URL ?? raw.assessor.url;
  raw.assessor.provider = assessorProviderSchema.parse(
    process.env.BLACKBOX_ASSESSOR_PROVIDER ?? raw.assessor.provider,
  );
  const preset = ASSESSOR_PROVIDERS[raw.assessor.provider];
  raw.assessor.url ??= preset.url;
  raw.assessor.key = readKeys
    ? assessorCredential(
        { ...raw.assessor, route: undefined },
        raw.assessor.provider,
        true,
      ).key
    : undefined;
  raw.assessor.model =
    process.env.BLACKBOX_ASSESSOR_MODEL ?? raw.assessor.model;
  return raw;
}
