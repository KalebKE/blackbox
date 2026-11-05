import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { clearConfigCache } from "@/lib/config";
import { ASSESSOR_PROVIDERS, deliveryConfig,assessorExecution,publicAssessor } from "@/lib/deliveries/config";
import { providerCompletion, providerRequest } from "@/lib/deliveries/providers";
import { assessGroup } from "@/lib/deliveries/assessor";
import {assessorConfiguration} from '@/lib/deliveries/assessor';
import { saveSnapshot } from "@/lib/deliveries/ledger";
import { assessment, cfg, pr } from "./fixtures";

let temp: ReturnType<typeof tmpDir>;
beforeEach(() => { temp = tmpDir("delivery-providers"); });
afterEach(() => { vi.unstubAllEnvs(); clearConfigCache(); temp.cleanup(); });
const tools = [{ type: "function", function: { name: "read_diff", description: "Read evidence", parameters: { type: "object" } } }];

describe("assessor providers", () => {
  it('loads a protected route key and preserves the calibrated model identity',()=>{
    const keyFile=path.join(temp.dir,'key');fs.writeFileSync(keyFile,'route-secret\n',{mode:0o600});
    const assessor={...cfg.assessor,provider:'deepinfra' as const,route:{provider:'openrouter' as const,model:'qwen/alias',canonical_model:cfg.assessor.model!,key_file:keyFile,input_per_million:.3,output_per_million:1,provider_only:['deepinfra']}};
    const wire=assessorExecution(assessor);expect(wire).toMatchObject({provider:'openrouter',model:'qwen/alias',key:'route-secret',url:ASSESSOR_PROVIDERS.openrouter.url});
    expect(assessorConfiguration({...cfg,assessor})).toBe(assessorConfiguration({...cfg,assessor:{...assessor,route:undefined}}));
    expect(providerRequest(wire,[],[]).body).toMatchObject({provider:{only:['deepinfra'],allow_fallbacks:false}});
    expect(()=>assessorExecution({...assessor,route:{...assessor.route,canonical_model:'different-model'}})).toThrow('canonical model');
    expect(JSON.stringify(publicAssessor({...assessor,key:'base-secret',route:{...assessor.route,key:'route-secret'}}))).not.toContain('secret');
  });
  it.each(["openai", "anthropic", "openrouter", "deepinfra"] as const)("resolves %s preset without pinning a model", provider => {
    const file = path.join(temp.dir, "config.json"); fs.writeFileSync(file, JSON.stringify({ deliveries: { assessor: { provider, model: "user-selected-model" } } }));
    vi.stubEnv("BLACKBOX_CONFIG", file); clearConfigCache();
    expect(deliveryConfig().assessor).toMatchObject({ provider, model: "user-selected-model", url: ASSESSOR_PROVIDERS[provider].url });
  });
  it("honors explicit endpoint/model/key overrides without leaking keys in configuration identity", () => {
    vi.stubEnv("BLACKBOX_ASSESSOR_PROVIDER", "openrouter"); vi.stubEnv("BLACKBOX_ASSESSOR_URL", "https://private.example/chat/completions");
    vi.stubEnv("BLACKBOX_ASSESSOR_MODEL", "custom-model"); vi.stubEnv("BLACKBOX_ASSESSOR_KEY", "custom-key");
    expect(deliveryConfig().assessor).toMatchObject({ provider: "openrouter", url: "https://private.example/chat/completions", model: "custom-model", key: "custom-key" });
  });
  it("uses OpenAI's completion-token budget and keeps compatible providers portable", () => {
    const openai = providerRequest({ ...cfg.assessor, provider: "openai" }, [{ role: "system", content: "rubric" }], tools);
    expect(openai.body).toMatchObject({ max_completion_tokens: 4096, store: false }); expect(openai.body).not.toHaveProperty("max_tokens");
    const compatible = providerRequest({ ...cfg.assessor, provider: "deepinfra" }, [], tools);
    expect(compatible.body).toHaveProperty("max_tokens", 4096);
  });
  it("preserves Anthropic content blocks and puts parallel tool results immediately after their calls", () => {
    const a = { ...cfg.assessor, provider: "anthropic" as const, key: "secret" };
    const native = [{ type: "thinking", thinking: "private", signature: "signed" }, { type: "tool_use", id: "a", name: "read_diff", input: {} }, { type: "tool_use", id: "b", name: "read_diff", input: {} }];
    const normalized = providerCompletion(a, { content: native, usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 } });
    expect(normalized.usage).toMatchObject({ prompt_tokens: 35, completion_tokens: 3 });
    const request = providerRequest(a, [{ role: "system", content: "rubric" }, { role: "user", content: "PR" }, { role: "assistant", ...normalized.choices![0].message }, { role: "tool", tool_call_id: "a", content: "first" }, { role: "tool", tool_call_id: "b", content: "second" }], tools);
    expect(request.headers).toMatchObject({ "x-api-key": "secret", "anthropic-version": "2026-10-21" });
    const body = request.body as { messages: { role: string; content: unknown[] }[] };
    expect(body.messages).toHaveLength(3); expect(body.messages[1].content).toEqual(native);
    expect(body.messages[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "first" }, { type: "tool_result", tool_use_id: "b", content: "second" }] });
  });
  it("completes a native Anthropic assessment through the same ledger and rubric", async () => {
    const store = path.join(temp.dir, "store.db"); saveSnapshot(pr(), store);
    const anthro = { ...cfg, assessor: { ...cfg.assessor, provider: "anthropic" as const, url: ASSESSOR_PROVIDERS.anthropic.url } };
    let calls = 0;
    const result = await assessGroup(pr().id, { cfg: anthro, storePath: store, fetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body)); calls++;
      expect(body).toHaveProperty("system"); expect(body.tools[0]).toHaveProperty("input_schema");
      return Response.json({ content: calls === 1 ? [{ type: "tool_use", id: "read", name: "read_diff", input: { member: 0, path: "src/cache.ts" } }] : [{ type: "text", text: JSON.stringify(assessment) }], usage: { input_tokens: 100, output_tokens: 20 } });
    } });
    expect(result.status).toBe("complete"); expect(result.configuration).toContain("anthropic"); expect(calls).toBe(2);
  });
});
