import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as yaml from "../yaml";
import { z } from "zod";
import { clearConfigCache, configPath, validateConfigFile } from "../config";
import {
  ASSESSOR_PROVIDERS,
  assessorCredential,
  assessorProviderSchema,
  assessorExecution,
  deliveryConfig,
  deliveryConfigSchema,
  type DeliveryConfig,
} from "./config";

type Assessor = DeliveryConfig["assessor"];
type Provider = Assessor["provider"];
type ObjectMap = Record<string, unknown>;
const endpoint = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }, "Use an HTTP(S) endpoint without credentials or query parameters.");
export const assessorSettingsInput = z
  .object({
    revision: z.string().length(64),
    enabled: z.boolean(),
    provider: assessorProviderSchema,
    model: z
      .string()
      .trim()
      .min(1)
      .max(250)
      .refine((s) => !/[\r\n]/.test(s)),
    url: endpoint,
    api_key: z
      .string()
      .trim()
      .max(8192)
      .refine((s) => !/[\r\n]/.test(s))
      .optional(),
    provider_only: z.array(z.string().trim().min(1).max(100)).max(20),
    input_per_million: z.number().finite().nonnegative().nullable(),
    output_per_million: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export type AssessorSettingsInput = z.infer<typeof assessorSettingsInput>;
export class SettingsError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
function object(value: unknown): ObjectMap {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value))
    throw new SettingsError("Configuration must contain YAML objects.");
  return value as ObjectMap;
}
function document() {
  const configured = configPath();
  const file = fs.existsSync(configured)
    ? fs.realpathSync(configured)
    : configured;
  if (!validateConfigFile(file).valid)
    throw new SettingsError(
      "Fix the invalid config.yaml before saving settings.",
    );
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  let doc: ObjectMap;
  try {
    doc = object(yaml.load(text));
  } catch {
    throw new SettingsError(
      "Fix the invalid config.yaml before saving settings.",
    );
  }
  const deliveries = object(doc.deliveries),
    assessor = object(deliveries.assessor);
  if (!deliveryConfigSchema.safeParse(deliveries).success)
    throw new SettingsError(
      "Fix the invalid deliveries configuration before saving settings.",
    );
  // Include overrides so an environment change also invalidates an open editor.
  const overrides = Object.fromEntries(
    Object.entries(process.env)
      .filter(([key]) => key.startsWith("BLACKBOX_ASSESSOR_"))
      .sort(),
  );
  const revision = crypto
    .createHash("sha256")
    .update(text)
    .update(JSON.stringify(overrides))
    .digest("hex");
  return { file, text, doc, deliveries, assessor, revision };
}
export function readAssessorSettings() {
  const current = document();
  const raw = deliveryConfigSchema.parse(current.deliveries).assessor;
  const effective = deliveryConfig(false).assessor;
  const execution = assessorExecution(effective, false);
  const providers = (Object.keys(ASSESSOR_PROVIDERS) as Provider[]).map(
    (id) => ({
      id,
      label: ASSESSOR_PROVIDERS[id].label,
      endpoint: ASSESSOR_PROVIDERS[id].url ?? "",
      credential: assessorCredential(raw, id).status,
    }),
  );
  return {
    revision: current.revision,
    enabled: execution.enabled,
    provider: execution.provider,
    model: execution.model ?? "",
    url: execution.url ?? "",
    provider_only: execution.provider_only ?? [],
    input_per_million: execution.input_per_million ?? null,
    output_per_million: execution.output_per_million ?? null,
    providers,
    environment_fields: ["PROVIDER", "MODEL", "URL"]
      .filter((key) => process.env[`BLACKBOX_ASSESSOR_${key}`] !== undefined)
      .map((key) => key.toLowerCase()),
  };
}
export type AssessorSettings = ReturnType<typeof readAssessorSettings>;

/** Atomic settings-only write. Assessment queues, history, and budgets are untouched. */
export function saveAssessorSettings(value: unknown): AssessorSettings {
  const parsed = assessorSettingsInput.safeParse(value);
  if (!parsed.success)
    throw new SettingsError(
      "Check the provider, model, endpoint, and nonnegative pricing fields.",
    );
  const input = parsed.data,
    current = document();
  if (current.revision !== input.revision)
    throw new SettingsError(
      "Settings changed since this panel opened. Reload them and try again.",
      409,
    );
  const before = readAssessorSettings();
  const changedIdentity =
    input.provider !== before.provider ||
    input.model !== before.model ||
    input.url !== before.url;
  if (changedIdentity && before.environment_fields.length)
    throw new SettingsError(
      "Provider, model, or endpoint is set by environment variables. Update those overrides first.",
      409,
    );
  if (
    input.api_key &&
    before.providers.find((p) => p.id === input.provider)?.credential.locked
  )
    throw new SettingsError(
      "The API key is set by an environment override. Update that override first.",
      409,
    );
  if (
    input.enabled &&
    input.provider !== "compatible" &&
    !input.api_key &&
    !before.providers.find((p) => p.id === input.provider)?.credential
      .configured
  )
    throw new SettingsError("Add an API key before enabling this provider.");
  if (input.provider !== "openrouter" && input.provider_only.length)
    throw new SettingsError(
      "Provider routing is only supported for OpenRouter.",
    );

  const a = { ...current.assessor } as ObjectMap;
  const prior = deliveryConfigSchema.parse(current.deliveries).assessor;
  const credentials = { ...prior.credentials };
  const created: string[] = [];
  let tmp: string | undefined;
  try {
    const writeKey = (provider: Provider, key: string) => {
      const dir = path.join(path.dirname(current.file), "secrets");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(
        dir,
        `assessor-${provider}-${crypto.randomUUID()}.key`,
      );
      fs.writeFileSync(file, key + "\n", { mode: 0o600, flag: "wx" });
      created.push(file);
      return file;
    };
    const retainKey = (
      provider: Provider,
      source: { key?: string; key_file?: string },
    ) => {
      if (source.key)
        credentials[provider] = { key_file: writeKey(provider, source.key) };
      else if (source.key_file)
        credentials[provider] = { key_file: source.key_file };
    };
    retainKey(prior.provider, prior);
    if (prior.route) retainKey(prior.route.provider, prior.route);
    if (input.api_key)
      credentials[input.provider] = {
        key_file: writeKey(input.provider, input.api_key),
      };
    const keepRoute = !!prior.route && !changedIdentity;
    if (keepRoute && prior.key) {
      delete a.key;
      a.key_file = credentials[prior.provider].key_file;
    }
    const target: ObjectMap = keepRoute ? { ...object(a.route) } : a;
    if (!keepRoute) {
      delete a.route;
      delete a.key;
      delete a.key_file;
      a.provider = input.provider;
      a.model = input.model;
      a.url = input.url;
    }
    a.enabled = input.enabled;
    a.credentials = credentials;
    delete target.key;
    if (credentials[input.provider])
      target.key_file = credentials[input.provider].key_file;
    if (input.provider === "openrouter" && input.provider_only.length)
      target.provider_only = input.provider_only;
    else delete target.provider_only;
    // An alias route needs known rates for bounded history runs; leave its required values intact.
    if (
      keepRoute &&
      (input.input_per_million === null || input.output_per_million === null)
    )
      throw new SettingsError(
        "Enter both pricing rates for the existing routed assessor.",
      );
    for (const name of ["input_per_million", "output_per_million"] as const) {
      if (input[name] === null) delete target[name];
      else target[name] = input[name];
    }
    if (keepRoute) a.route = target;
    const deliveries = { ...current.deliveries, assessor: a };
    const candidate = deliveryConfigSchema.safeParse(deliveries);
    if (!candidate.success)
      throw new SettingsError("The assessor settings are invalid.");
    if (
      input.enabled &&
      input.provider !== "compatible" &&
      !assessorCredential(candidate.data.assessor, input.provider).status
        .configured
    )
      throw new SettingsError(
        "Add a provider API key before changing this routed assessor.",
      );
    const text = yaml.dump(
      { ...current.doc, deliveries },
      { lineWidth: -1, noRefs: true },
    );
    fs.mkdirSync(path.dirname(current.file), { recursive: true, mode: 0o700 });
    tmp = `${current.file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    if (document().revision !== input.revision)
      throw new SettingsError(
        "Configuration changed during the save. Reload settings and try again.",
        409,
      );
    fs.renameSync(tmp, current.file);
    tmp = undefined;
    clearConfigCache();
  } catch (error) {
    if (tmp) fs.rmSync(tmp, { force: true });
    for (const file of created) fs.rmSync(file, { force: true });
    if (error instanceof SettingsError) throw error;
    throw new SettingsError(
      "Could not save assessor settings. Check config directory permissions.",
      500,
    );
  }
  return readAssessorSettings();
}
