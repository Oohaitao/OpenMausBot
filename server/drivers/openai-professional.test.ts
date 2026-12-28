import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatDriver } from "./openai-compat.ts";
import { openAIProfessionalInference } from "./openai-professional.ts";

const input = { model: "grok-4.6", messages: [{ role: "user" as const, content: "synthetic" }],
  responseSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  outputReserveTokens: 128, outputTokenParameter: "max_tokens" as const };
const reply = { model: input.model, choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
  usage: { prompt_tokens: 60, completion_tokens: 20 } };
afterEach(() => vi.unstubAllGlobals());

describe("direct professional inference", () => {
  it("rejects denied requests before fetch and quarantines a provider model switch", async () => {
    const fetcher = vi.fn(async () => Response.json({ ...reply, model: "gemini-4-carbon",
      choices: [{ finish_reason: "tool_calls", message: { content: "unsafe", tool_calls: [
        { id: "1", function: { name: "write", arguments: "{}" } },
      ] } }] }));
    vi.stubGlobal("fetch", fetcher);
    const infer = openAIProfessionalInference("https://fixture.invalid/v1", "fixture", 5000);
    expect((await infer({ ...input, model: "gpt-6-astra" })).error).toBe("forbidden_model");
    expect(fetcher).not.toHaveBeenCalled();
    const out = await infer({ ...input, actionStep: true, tools: [{ name: "write", description: "write", parameters: {} }] });
    expect(out).toMatchObject({ actualModel: "gemini-4-carbon", error: "professional_provider_model_mismatch", text: "" });
    expect(out.toolCalls).toBeUndefined();
  });
  it("sends exactly one tool-free native structured request, retaining actual model and usage", async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json(reply));
    vi.stubGlobal("fetch", fetcher);
    const out = await openAIProfessionalInference("https://fixture.invalid/v1", "fixture", 5000)(input);
    expect(out).toMatchObject({ actualModel: input.model, usage: { input: 60, output: 20 }, text: '{"ok":true}' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://fixture.invalid/v1/chat/completions");
    expect(init.redirect).toBe("error");
    const payload = JSON.parse(String(init.body));
    expect(payload).toMatchObject({ model: input.model, stream: false,
      response_format: { type: "json_schema", json_schema: { schema: input.responseSchema, strict: true } } });
    expect(payload).not.toHaveProperty("tools");
    expect(payload[input.outputTokenParameter]).toBe(input.outputReserveTokens);
    expect(payload.messages.at(-1)).toEqual(input.messages[0]);
  });
  it.each([
    [{cost_usd:0.012},0.012], [{cost:0.04,currency:"USD"},0.04], [{cost_usd:0},0],
    [{cost:-1,currency:"USD"},undefined], [{cost:0.04},undefined],
    [{cost_usd:"0.1"},undefined], [{cost_usd:0.4,currency:"EUR"},undefined],
    [{cost_usd:0.1,cost:2,currency:"USD"},undefined],
  ])("records only explicit unambiguous provider USD amounts %o",async (amount,expected)=>{
    vi.stubGlobal("fetch",vi.fn(async()=>Response.json({...reply,usage:{...reply.usage,...amount}})));
    const out=await openAIProfessionalInference("https://fixture.invalid/v1","fixture",5000)(input);
    expect(out.costUsd).toBe(expected);
  });
  it("uses the provider's existing reasoning mapping and refuses unsupported selections", async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json(reply));
    vi.stubGlobal("fetch", fetcher);
    const infer = openAIProfessionalInference("https://fixture.invalid/v1", "fixture", 5000,
      (_model, variant) => variant === "high" ? { reasoning_effort: variant } : {});
    expect(await infer({ ...input, reasoningEffort: "high" })).toMatchObject({ text: '{"ok":true}' });
    expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).toMatchObject({ reasoning_effort: "high" });
    expect(await infer({ ...input, reasoningEffort: "unsupported" })).toMatchObject({ error: "professional_effort_unavailable" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("accepts valid results beyond the accounting reserve", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...reply, usage: { prompt_tokens: 267, completion_tokens: 278 } })));
    const out = await openAIProfessionalInference("https://fixture.invalid/v1", "fixture", 5000)(input);
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ text: '{"ok":true}', usage: { input: 267, output: 278 } });
  });
  it.each([
    [{ ...reply, model: "another-model" }, "professional_provider_model_mismatch"],
    [{ ...reply, model: undefined }, "professional_provider_model_unreported"],
    [{ ...reply, choices: [{ ...reply.choices[0], finish_reason: "length" }] }, "professional_provider_incomplete"],
    [{ ...reply, choices: [{ finish_reason: "stop", message: { content: "{}", tool_calls: [{ id: "x" }] } }] }, "professional_provider_tool_call"],
  ])("refuses invalid terminal provider receipts without retry", async (body, error) => {
    const fetcher = vi.fn(async () => Response.json(body));
    vi.stubGlobal("fetch", fetcher);
    const out = await openAIProfessionalInference("https://fixture.invalid/v1", "fixture", 5000)(input);
    expect(out.error).toBe(error);
    expect(out.usage?.input).toBe(body.usage.prompt_tokens);
    expect(out.usage?.output).toBe(body.usage.completion_tokens);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("exposes direct inference for explicitly managed loopback gateway models", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(reply)));
    const instance = await OpenAICompatDriver.create({
      instanceId: "managed-fixture", displayName: "Fixture", enabled: true, environment: {},
      config: OpenAICompatDriver.decodeConfig({ url: "http://127.0.0.1:9999/v1", key: "fixture", managedModels: [input.model] }),
    });
    try {
      expect(instance.professionalInference).toBeTypeOf("function");
      expect(await instance.professionalInference!(input)).toMatchObject({ actualModel: input.model });
    } finally { await instance.dispose(); }
  });
  it("offers mandate functions on a remote gateway with a dynamic model catalog", async () => {
    const model = "gpt-6.3-astra";
    const tool = { name: "delegate", description: "Investigate", parameters: { type: "object" } };
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: model }] });
      expect(JSON.parse(String(init?.body))).toMatchObject({ model, tools: [{ type: "function", function: tool }] });
      return Response.json({ model, choices: [{ finish_reason: "tool_calls", message: {
        tool_calls: [{ id: "one", function: { name: tool.name, arguments: "{}" } }],
      } }] });
    });
    vi.stubGlobal("fetch", fetcher);
    const instance = await OpenAICompatDriver.create({
      instanceId: "openai-compat-test", displayName: "GPT · sub2api", enabled: true, environment: {},
      config: OpenAICompatDriver.decodeConfig({ url: "https://fixture.invalid/v1", key: "fixture" }),
    });
    try {
      await vi.waitFor(() => expect(instance.models.options.some(o => o.id === model)).toBe(true));
      expect(instance.professionalExecutionMode).toBe("direct");
      expect(await instance.professionalInference!({ ...input, model, actionStep: true, tools: [tool] }))
        .toMatchObject({ actualModel: model, toolCalls: [{ id: "one", name: "delegate" }] });
    } finally { await instance.dispose(); }
  });
  it.each([
    { url: "https://openrouter.ai/api/v1" },
    { url: "https://openrouter.ai/api/v1", managedModels: [input.model] },
    { url: "http://127.0.0.1:1234/v1", catalog: "lmstudio" },
    { url: "http://127.0.0.1:11434/v1", catalog: "ollama" },
  ])("excludes local catalogs and OpenRouter from direct inference ($url)", async config => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    const instance = await OpenAICompatDriver.create({
      instanceId: "excluded", displayName: "Fixture", enabled: true, environment: {},
      config: OpenAICompatDriver.decodeConfig({ ...config, key: "fixture" }),
    });
    try { expect(instance.professionalInference).toBeUndefined(); } finally { await instance.dispose(); }
  });
  it("does not invent missing token counts", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...reply, usage: { prompt_tokens: 60 } })));
    const out = await openAIProfessionalInference("https://fixture.invalid/v1", "fixture", 5000)(input);
    expect(out.usage).toBeUndefined();
    expect(out.error).toBe("professional_provider_usage_unreported");
  });
});
