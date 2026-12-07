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
    expect(payload).not.toHaveProperty("max_tokens");
    expect(payload).not.toHaveProperty("max_completion_tokens");
    expect(payload.messages.at(-1)).toEqual(input.messages[0]);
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
  it("does not invent missing token counts", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...reply, usage: { prompt_tokens: 60 } })));
    const out = await openAIProfessionalInference("https://fixture.invalid/v1", "fixture", 5000)(input);
    expect(out.usage).toBeUndefined();
    expect(out.error).toBe("professional_provider_usage_unreported");
  });
});
