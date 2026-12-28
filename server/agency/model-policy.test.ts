import { describe, expect, it, vi } from "vitest";
import type { ModelCatalog, ProviderInstance, SendTurnInput, TextGenerationOptions } from "../contracts.ts";
import { selectDefaultModelSelection } from "../default-model-selection.ts";
import { chosenBackups, startupBackups } from "../automatic-recovery.ts";
import { routineThreadModel } from "../routine-input.ts";
import { codexBackgroundRoute, runCodexBackgroundRoute } from "../drivers/codex-background-text.ts";
import { drillSelection } from "./drill-controller.ts";
import { allowedCatalog, modelAllowed, modelMismatch, verifiedInference, withModelPolicy } from "./model-policy.ts";

const blocked = { instanceId: "gateway", model: "vendor::GPT-6.2-ASTRA+priority" };
const allowed = { instanceId: "gateway", model: "gpt-6.3-astra" };
const catalog = (): ModelCatalog => ({
  default: blocked.model,
  options: [blocked.model, "models/gemini-4-carbon-high", allowed.model].map(id => ({ id, label: id })),
});

describe("model policy", () => {
  it.each(["", " ", " gPt-6-aStRa ", "GPT-6.2 Astra MAX", "Gpt_6_2_Astra", blocked.model,
    "openai/gpt-6-astra:free", "openai:gpt-6-astra", "models/gemini-4-carbon-high", "Gemini 4 Carbon (High)",
    "global.openai.gpt-6-astra", "us.openai.gpt-6-astra", "openai-gpt-6-astra", "openai/gpt-latest",
    "duo-chat-gpt-6-astra", "gateway::openai/gpt-latest:free", "global.openai.gpt-6.2-astra",
    "openai-gpt-6-astra-pro", "gemini-4-carbon-2026-10-01", "ＧＰＴ－６．２－Ａｓｔｒａ"])("blocks %j", model => {
    expect(modelAllowed(model)).toBe(false);
  });
  it.each(["gpt-6-luna", "gemini-4-hydrogen", "grok-4.7", allowed.model, "GPT-6.3 Astra MAX",
    "gpt-6.2-sol", "gemini-4-neon", "vendor/other-model", "gpt-latest", "vendor/gpt-latest",
    "us.openai.gpt-6.3-astra", "duo-chat-gpt-6-luna"])("preserves %j", model => {
    expect(modelAllowed(model)).toBe(true);
  });
  it("accepts a dated receipt for the requested model without relaxing pinned dates", () => {
    expect(modelMismatch("claude-haiku-5-5", "claude-haiku-5-5-20261221[1m]")).toBe(false);
    expect(modelMismatch("gpt-6-luna", "gpt-6-luna-2026-12-21")).toBe(false);
    expect(modelMismatch("claude-haiku-5-5-20261221", "claude-haiku-5-5-20261222")).toBe(true);
    expect(modelMismatch("claude-haiku-5-5", "claude-haiku-4-5-20251001")).toBe(true);
    expect(modelMismatch("gpt-latest", "openai/gpt-latest")).toBe(true);
  });
  it("filters catalogs without mutating them or replacing a saved binding", () => {
    const models = catalog();
    const engine = { instanceId: "gateway", driverKind: "openai-compat", models, snapshot: { state: "available" as const } };
    expect(allowedCatalog(models)).toEqual({ default: allowed.model, options: [models.options[2]] });
    expect(selectDefaultModelSelection([engine])).toEqual(allowed);
    expect(selectDefaultModelSelection([engine], blocked)).toEqual({ instanceId: "", model: "" });
    expect(models).toEqual(catalog());
    expect(allowedCatalog({ ...models, options: models.options.slice(0, 2) })).toEqual({ default: "", options: [] });
  });
  it("excludes blocked fallback and saved routine or drill selections", () => {
    const bot = { fallback: [blocked, allowed] };
    const backup = { enabled: true, backup: blocked };
    expect(startupBackups(bot, backup)).toEqual([allowed]);
    expect(chosenBackups(bot, backup)).toEqual([allowed]);
    expect(startupBackups({}, backup)).toEqual([]);
    expect(routineThreadModel({ botId: "a", modelSelection: blocked }, {
      bot: () => undefined, engineSwitchNeedsAsk: () => false,
    })).toBeUndefined();
    expect(drillSelection({ id: "a", model: blocked }, { agent: "a" }, () => true)).toBeUndefined();
    expect(bot.fallback).toEqual([blocked, allowed]);
  });
  it("checks the resolved Codex default and the retry immediately before sending", async () => {
    expect(codexBackgroundRoute(catalog(), false)).toEqual({ model: allowed.model });
    const send = vi.fn(async () => { throw new Error("400 invalid model " + allowed.model); });
    await expect(runCodexBackgroundRoute({ model: allowed.model, retry: blocked.model }, send)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    await expect(runCodexBackgroundRoute({ model: blocked.model }, send)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("guards late dispatch on the live provider, including refreshed catalogs and background jobs", async () => {
    let models = catalog();
    const sendTurn = vi.fn(async () => ({ turnId: "ok" }));
    const write = vi.fn(async () => "ok");
    const instance = withModelPolicy({
      get models() { return models; }, adapter: { sendTurn }, generateText: write, generateMemoryText: write,
    } as unknown as ProviderInstance);
    const turn = { threadId: "t", model: blocked.model } as SendTurnInput;
    expect(instance.models.default).toBe(allowed.model);
    await expect(instance.adapter.sendTurn(turn)).rejects.toMatchObject({ code: "forbidden_model" });
    await expect(instance.generateText!("text", { model: blocked.model })).rejects.toThrow();
    await expect(instance.generateMemoryText!("text", { fallback: {
      model: blocked.model, refused: new Set(), onRefused() {},
    } })).rejects.toThrow();
    expect(sendTurn).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    await instance.adapter.sendTurn({ ...turn, model: allowed.model });
    expect(sendTurn).toHaveBeenCalledTimes(1);
    models = { ...models, options: models.options.slice(0, 2) };
    expect(instance.models.options).toEqual([]);
    await expect(instance.adapter.sendTurn({ ...turn, model: undefined })).rejects.toThrow();
    expect(sendTurn).toHaveBeenCalledTimes(1);
  });
  it("keeps prototype accessors live and checks helper receipts even without usage listeners", async () => {
    class Provider {
      #models = catalog();
      get models() { return this.#models; }
      adapter = { sendTurn: vi.fn(async () => ({ turnId: "ok" })) };
      async refreshModels() { this.#models = { default: allowed.model, options: [] }; }
      async generateText(prompt: string, options?: TextGenerationOptions) {
        options?.onUsage?.({ model: prompt, input: 1, output: 2 });
        return "answer";
      }
    }
    const provider = withModelPolicy(new Provider() as unknown as ProviderInstance);
    await expect(provider.generateText!("unused")).rejects.toMatchObject({ code: "forbidden_model" });
    await provider.refreshModels!();
    expect(provider.models).toEqual({ default: allowed.model, options: [] });
    await expect(provider.generateText!(blocked.model)).rejects.toMatchObject({ code: "provider_model_mismatch" });
    const onUsage = vi.fn();
    await expect(provider.generateText!("gpt-6-luna", { model: allowed.model, onUsage })).rejects.toMatchObject({ code: "provider_model_mismatch" });
    expect(onUsage).toHaveBeenCalledWith({ model: "gpt-6-luna", input: 1, output: 2 });
    await expect(provider.generateText!("gpt-6-luna", { fallback: {
      model: allowed.model, refused: new Set(), onRefused() {},
    } })).resolves.toBe("answer");
  });
  it("retains accounting evidence but quarantines text and actions on routing anomalies", () => {
    const usage = { input: 2, output: 5 };
    const reply = { text: "answer", usage, toolCalls: [{ id: "x", name: "write", arguments: "{}" }] };
    for (const actualModel of [blocked.model, "gpt-6-luna"]) {
      const result = verifiedInference(allowed.model, { ...reply, actualModel });
      expect(result).toMatchObject({ text: "", usage, actualModel, error: "professional_provider_model_mismatch" });
      expect(result.toolCalls).toBeUndefined();
    }
    expect(verifiedInference(allowed.model, reply)).toEqual(reply);
    expect(verifiedInference(allowed.model, { ...reply, actualModel: "GPT-6.3 Astra" }).text).toBe("answer");
  });
});
