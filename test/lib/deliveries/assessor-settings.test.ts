import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { clearConfigCache } from "@/lib/config";
import {
  ASSESSOR_PROVIDERS,
  assessorExecution,
  deliveryConfig,
} from "@/lib/deliveries/config";
import { assessorConfiguration } from "@/lib/deliveries/assessor";
import {
  readAssessorSettings,
  saveAssessorSettings,
  type AssessorSettingsInput,
} from "@/lib/deliveries/assessor-settings";

let tmp: ReturnType<typeof tmpDir>, file: string;
const envs = [
  "BLACKBOX_ASSESSOR_KEY",
  "BLACKBOX_ASSESSOR_ROUTE_KEY",
  "BLACKBOX_ASSESSOR_PROVIDER",
  "BLACKBOX_ASSESSOR_MODEL",
  "BLACKBOX_ASSESSOR_URL",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPINFRA_API_KEY",
  "DEEPINFRA_TOKEN",
];
beforeEach(() => {
  tmp = tmpDir("assessor-settings");
  file = path.join(tmp.dir, "config.yaml");
  vi.stubEnv("BLACKBOX_CONFIG", file);
  for (const key of envs) vi.stubEnv(key, undefined);
  clearConfigCache();
});
afterEach(() => {
  clearConfigCache();
  vi.unstubAllEnvs();
  tmp.cleanup();
});
function seed(assessor: Record<string, unknown> = {}) {
  fs.writeFileSync(
    file,
    yaml.dump({
      sources: { claude: { enabled: true, root: "/custom/transcripts" } },
      custom: { keep: "untouched" },
      deliveries: {
        repos: ["acme/app"],
        automatic_assessor: true,
        assessor: {
          enabled: true,
          provider: "compatible",
          model: "local-model",
          url: "http://localhost:1234/v1/chat/completions",
          max_turns: 9,
          ...assessor,
        },
      },
    }),
  );
  clearConfigCache();
}
function input(
  patch: Partial<AssessorSettingsInput> = {},
): AssessorSettingsInput {
  const {
    revision,
    enabled,
    provider,
    model,
    url,
    provider_only,
    input_per_million,
    output_per_million,
  } = readAssessorSettings();
  return {
    revision,
    enabled,
    provider,
    model,
    url,
    provider_only,
    input_per_million,
    output_per_million,
    ...patch,
  };
}
function doc() {
  return yaml.load(fs.readFileSync(file, "utf8")) as {
    custom: unknown;
    sources: unknown;
    deliveries: {
      repos: string[];
      automatic_assessor: boolean;
      assessor: Record<string, unknown>;
    };
  };
}
function seedRoute() {
  const deep = path.join(tmp.dir, "deep.key"),
    router = path.join(tmp.dir, "router.key");
  fs.writeFileSync(deep, "deep-private");
  fs.writeFileSync(router, "router-private");
  seed({
    provider: "deepinfra",
    model: "canonical-qwen",
    url: ASSESSOR_PROVIDERS.deepinfra.url,
    key_file: deep,
    route: {
      provider: "openrouter",
      model: "qwen/alias",
      canonical_model: "canonical-qwen",
      provider_only: ["deepinfra"],
      key_file: router,
      input_per_million: 0.3,
      output_per_million: 1,
    },
  });
  return { deep, router };
}

describe("assessor settings persistence", () => {
  it("exposes the actual routed model without credential values or file paths", () => {
    seedRoute();
    const settings = readAssessorSettings();
    expect(settings).toMatchObject({
      provider: "openrouter",
      model: "qwen/alias",
      provider_only: ["deepinfra"],
    });
    expect(
      settings.providers.find((p) => p.id === "openrouter")?.credential
        .configured,
    ).toBe(true);
    expect(JSON.stringify(settings)).not.toMatch(/private|\.key|key_file/);
  });
  it("preserves calibrated identity and routing when saving the current model", () => {
    seedRoute();
    const identity = assessorConfiguration(deliveryConfig());
    const saved = saveAssessorSettings(input());
    expect(saved.model).toBe("qwen/alias");
    expect(assessorConfiguration(deliveryConfig())).toBe(identity);
    expect(assessorExecution(deliveryConfig().assessor)).toMatchObject({
      key: "router-private",
      provider_only: ["deepinfra"],
    });
    expect(doc()).toMatchObject({
      custom: { keep: "untouched" },
      sources: { claude: { root: "/custom/transcripts" } },
      deliveries: {
        repos: ["acme/app"],
        automatic_assessor: true,
        assessor: { max_turns: 9 },
      },
    });
  });
  it("switches providers, removes stale routing, protects the new key and reuses saved provider keys", () => {
    const original = seedRoute();
    const saved = saveAssessorSettings(
      input({
        provider: "anthropic",
        model: "chosen-model",
        url: ASSESSOR_PROVIDERS.anthropic.url,
        api_key: "new-private-key",
        provider_only: [],
        input_per_million: null,
        output_per_million: null,
      }),
    );
    const a = deliveryConfig().assessor;
    expect(a).toMatchObject({
      provider: "anthropic",
      model: "chosen-model",
      key: "new-private-key",
    });
    expect(a.route).toBeUndefined();
    expect(fs.statSync(a.key_file!).mode & 0o777).toBe(0o600);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(saved)).not.toContain("new-private-key");
    expect(fs.readFileSync(file, "utf8")).not.toContain("new-private-key");
    expect(fs.readFileSync(original.router, "utf8")).toBe("router-private");
    saveAssessorSettings(
      input({
        provider: "openrouter",
        model: "qwen/alias",
        url: ASSESSOR_PROVIDERS.openrouter.url,
        provider_only: ["deepinfra"],
        input_per_million: 0.3,
        output_per_million: 1,
      }),
    );
    expect(deliveryConfig().assessor.key).toBe("router-private");
  });
  it("does not carry one provider key to an unrelated compatible endpoint", () => {
    seedRoute();
    saveAssessorSettings(
      input({
        provider: "compatible",
        model: "local",
        url: "http://localhost:1234/v1/chat/completions",
        provider_only: [],
        input_per_million: 0,
        output_per_million: 0,
      }),
    );
    expect(deliveryConfig().assessor.key).toBeUndefined();
  });
  it("rejects stale editors without overwriting changes", () => {
    seed();
    const first = input(),
      stale = input();
    saveAssessorSettings({ ...first, model: "first" });
    expect(() => saveAssessorSettings({ ...stale, model: "second" })).toThrow(
      "Settings changed",
    );
    expect(readAssessorSettings().model).toBe("first");
  });
  it("honors model and credential environment overrides explicitly", () => {
    seed({ provider: "openai", url: ASSESSOR_PROVIDERS.openai.url });
    vi.stubEnv("BLACKBOX_ASSESSOR_MODEL", "managed-model");
    vi.stubEnv("BLACKBOX_ASSESSOR_KEY", "managed-secret");
    expect(readAssessorSettings()).toMatchObject({
      model: "managed-model",
      environment_fields: ["model"],
    });
    expect(() =>
      saveAssessorSettings(input({ model: "ignored-change" })),
    ).toThrow("environment");
    expect(() =>
      saveAssessorSettings(input({ api_key: "ignored-key" })),
    ).toThrow("environment");
    expect(JSON.stringify(readAssessorSettings())).not.toContain(
      "managed-secret",
    );
  });
  it("lets users repair a missing key file without loading the broken credential", () => {
    seed({
      provider: "openai",
      url: ASSESSOR_PROVIDERS.openai.url,
      key_file: path.join(tmp.dir, "missing.key"),
    });
    expect(
      readAssessorSettings().providers.find((p) => p.id === "openai")
        ?.credential.configured,
    ).toBe(false);
    expect(() => saveAssessorSettings(input())).toThrow("Add an API key");
    saveAssessorSettings(input({ api_key: "replacement-key" }));
    expect(deliveryConfig().assessor.key).toBe("replacement-key");
  });
  it("validates before writing and leaves existing configuration intact", () => {
    seed();
    const before = fs.readFileSync(file, "utf8");
    for (const patch of [
      { model: "" },
      { url: "not-a-url" },
      { url: "file:///etc/passwd" },
      { url: "https://user:password@example.test/v1" },
      { input_per_million: -1 },
      { key_file: "/arbitrary/write" },
      { api_key: "two\nlines" },
    ])
      expect(() => saveAssessorSettings({ ...input(), ...patch })).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
  it("refuses to replace invalid YAML and cleans up new secrets after a failed save", () => {
    seedRoute();
    const before = fs.readFileSync(file, "utf8");
    expect(() =>
      saveAssessorSettings(
        input({ api_key: "not-persisted", input_per_million: null }),
      ),
    ).toThrow("both pricing");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.readdirSync(path.join(tmp.dir, "secrets"))).toEqual([]);
    fs.writeFileSync(file, "deliveries: [invalid");
    expect(() => readAssessorSettings()).toThrow("invalid config.yaml");
    expect(fs.readFileSync(file, "utf8")).toBe("deliveries: [invalid");
  });
  it("creates a first configuration and follows existing config symlinks", () => {
    const empty = readAssessorSettings();
    saveAssessorSettings({ ...draftForEmpty(empty.revision), enabled: false });
    const target = path.join(tmp.dir, "actual.yaml");
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
    saveAssessorSettings(input({ model: "next-model" }));
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readAssessorSettings().model).toBe("next-model");
  });
});
function draftForEmpty(revision: string): AssessorSettingsInput {
  return {
    revision,
    enabled: true,
    provider: "compatible",
    model: "local",
    url: "http://localhost:1234/v1/chat/completions",
    provider_only: [],
    input_per_million: null,
    output_per_million: null,
  };
}

describe("shared assessor credentials", () => {
  it("uses the same provider fallback in the editor and routed execution", () => {
    vi.stubEnv("DEEPINFRA_TOKEN", "fallback-private");
    seed({
      provider: "compatible",
      model: "canonical",
      route: {
        provider: "deepinfra",
        model: "routed",
        canonical_model: "canonical",
        input_per_million: 1,
        output_per_million: 2,
      },
    });
    expect(
      readAssessorSettings().providers.find((p) => p.id === "deepinfra"),
    ).toMatchObject({
      label: "DeepInfra",
      credential: { configured: true, source: "environment", locked: false },
    });
    expect(assessorExecution(deliveryConfig().assessor).key).toBe(
      "fallback-private",
    );
    vi.stubEnv("BLACKBOX_ASSESSOR_ROUTE_KEY", "override-private");
    expect(
      readAssessorSettings().providers.find((p) => p.id === "deepinfra")
        ?.credential.locked,
    ).toBe(true);
    expect(assessorExecution(deliveryConfig().assessor).key).toBe(
      "override-private",
    );
    expect(JSON.stringify(readAssessorSettings())).not.toContain("private");
  });
  it("does not advertise an empty environment credential as configured", () => {
    seed({ provider: "openai", model: "chosen-model" });
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(
      readAssessorSettings().providers.find((p) => p.id === "openai")
        ?.credential.configured,
    ).toBe(false);
  });
});
