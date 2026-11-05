import type { DeliveryConfig } from "./config";

export type Message = Record<string, unknown>;
export interface ToolCall { id: string; type: string; function: { name: string; arguments: string } }
export interface ModelMessage { content?: string | null; tool_calls?: ToolCall[]; native_content?: unknown[]; reasoning_details?: unknown; reasoning_content?: unknown }
export interface Completion {
  choices?: { message?: ModelMessage }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cache_read_tokens?: number; cache_write_tokens?: number };
}
export interface FunctionTool { type: string; function: { name: string; description: string; parameters: unknown } }
type Block = Record<string, unknown>;

export function providerRequest(a: DeliveryConfig["assessor"], messages: Message[], tools: FunctionTool[]): { headers: Record<string, string>; body: unknown } {
  if (a.provider !== "anthropic") return {
    headers: { "content-type": "application/json", ...(a.key ? { authorization: `Bearer ${a.key}` } : {}) },
    body: { model: a.model, messages: messages.map(m => { const wire = { ...m }; delete wire.native_content; return wire; }), tools,
      ...(a.provider==='openrouter'&&a.provider_only?.length?{provider:{only:a.provider_only,allow_fallbacks:false}}:{}),
      ...(a.provider === "openai" ? { max_completion_tokens: a.max_output_tokens, store: false } : { max_tokens: a.max_output_tokens }) },
  };
  const translated: { role: string; content: Block[] }[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.tool_call_id, content: m.content };
      const previous = translated.at(-1);
      if (previous?.role === "user" && previous.content.every(b => b.type === "tool_result")) previous.content.push(block);
      else translated.push({ role: "user", content: [block] });
    } else if (m.role === "assistant") {
      const content = Array.isArray(m.native_content) ? m.native_content as Block[] : [
        ...(typeof m.content === "string" && m.content ? [{ type: "text", text: m.content }] : []),
        ...((m.tool_calls as ToolCall[] | undefined) ?? []).map(c => ({ type: "tool_use", id: c.id, name: c.function.name, input: JSON.parse(c.function.arguments) })),
      ];
      translated.push({ role: "assistant", content });
    } else translated.push({ role: "user", content: [{ type: "text", text: m.content }] });
  }
  return { headers: { "content-type": "application/json", "anthropic-version": a.anthropic_version, ...(a.key ? { "x-api-key": a.key } : {}) },
    body: { model: a.model, max_tokens: a.max_output_tokens,
      system: messages.filter(m => m.role === "system").map(m => m.content).join("\n"), messages: translated,
      tools: tools.map(t => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters })) } };
}

export function providerCompletion(a: DeliveryConfig["assessor"], raw: unknown): Completion {
  if (a.provider !== "anthropic") return raw as Completion;
  const data = raw as { content?: Block[]; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
  if (!Array.isArray(data.content)) throw new Error("invalid Anthropic message");
  const calls = data.content.filter(b => b.type === "tool_use").map(b => ({ id: String(b.id), type: "function", function: { name: String(b.name), arguments: JSON.stringify(b.input) } }));
  return { choices: [{ message: { content: data.content.filter(b => b.type === "text").map(b => String(b.text)).join("\n"),
    tool_calls: calls, native_content: data.content } }],
    usage: data.usage ? { prompt_tokens: typeof data.usage.input_tokens === "number" ? data.usage.input_tokens + (data.usage.cache_read_input_tokens ?? 0) + (data.usage.cache_creation_input_tokens ?? 0) : undefined,
      completion_tokens: data.usage.output_tokens, cache_read_tokens: data.usage.cache_read_input_tokens, cache_write_tokens: data.usage.cache_creation_input_tokens } : undefined };
}
