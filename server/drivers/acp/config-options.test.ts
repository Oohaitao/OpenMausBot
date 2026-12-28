import { describe, expect, it } from "vitest";
import { acpModelOption, acpPromptModel, acpReportedModels, acpVariantOption, assertAcpReportedModels, offeredModels } from "./config-options.ts";

describe("ACP model and reasoning options", () => {
  it("uses current session metadata before a local default or an unconfirmed override", () => {
    const selected = { configured: "gpt-6-luna", initial: "gemini-4-neon" };
    for (const session of [
      { configOptions: [{ id: "model", currentValue: "gpt-6-astra" }] },
      { configOptions: [{ id: "route", type: "select", category: "model", currentValue: "gpt-6-astra" }] },
      { models: { currentModelId: "gpt-6-astra" } },
    ]) expect(() => acpPromptModel(session, selected)).toThrow(/禁用/);
    expect(() => acpPromptModel({}, { initial: "gpt-6-astra", configured: "gpt-6-luna" })).toThrow(/禁用/);
    expect(acpPromptModel({ configOptions: [{ id: "model", currentValue: "gpt-6-luna" }] },
      { initial: "gpt-6-astra" })).toBe("gpt-6-luna");
    expect(acpPromptModel({}, { confirmed: "gpt-6-luna", initial: "gpt-6-astra" })).toBe("gpt-6-luna");
  });
  it("checks an explicit wire model even without variant controls and preserves comparable session ids", () => {
    const pin = { requested: "gpt-6-luna", configured: "gpt-6-luna" };
    for (const session of [
      { configOptions: [{ id: "model", currentValue: "gemini-4-neon" }] },
      { models: { currentModelId: "gemini-4-neon" } },
      { _meta: { modelState: { currentModelId: "gemini-4-neon" } } },
    ]) expect(() => acpPromptModel(session, pin)).toThrow(/路由异常/);
    expect(acpPromptModel({ models: { currentModelId: "openai/gpt-6-luna-2026-12-25" } }, pin))
      .toBe("openai/gpt-6-luna-2026-12-25");
    expect(acpPromptModel({}, { ...pin, initial: "startup-default" })).toBe("gpt-6-luna");
    expect(() => acpPromptModel({}, { ...pin, initial: "gemini-4-carbon" })).toThrow(/禁用/);
  });

  it("checks every prompt receipt and retains the provider's model for accounting", () => {
    const expected = "gpt-6-luna";
    const actual = "openai/gpt-6-luna-2026-12-25";
    const receipts = acpReportedModels({ usage: { model: actual }, _meta: { model: expected } });
    expect(receipts).toEqual([actual, expected]);
    expect(() => assertAcpReportedModels(expected, receipts)).not.toThrow();
    expect(acpReportedModels({ usage: { inputTokens: 1 }, _meta: { model: " " } })).toEqual([]);
    for (const result of [
      { usage: { model: "gemini-4-neon" } },
      { usage: { model: expected }, _meta: { model: "gemini-4-carbon" } },
      { _meta: { modelId: "gemini-4-neon" } },
      { _meta: { usage: { model: "gemini-4-neon" } } },
      { _meta: { modelState: { currentModelId: "gemini-4-neon" } } },
    ]) expect(() => assertAcpReportedModels(expected, acpReportedModels(result))).toThrow(/路由异常/);
    expect(() => assertAcpReportedModels(undefined, ["gemini-4-carbon"])).toThrow(/路由异常/);
  });
  it("preserves grouped model labels and providers and ignores duplicate or malformed IDs", () => {
    const result = { configOptions: [{ type: "select", id: "route", category: "model", currentValue: "zai/flash", options: [
      { name: "Z.ai", options: [{ value: "zai/flash", name: "GLM Flash" }, { value: "zai/max", name: "GLM" }] },
      { value: "zai/flash", name: "Duplicate" }, { value: "" }, null,
    ] }] };
    expect(acpModelOption(result)).toEqual({ configId: "route", currentValue: "zai/flash", options: [
      { id: "zai/flash", label: "GLM Flash", provider: "Z.ai" }, { id: "zai/max", label: "GLM", provider: "Z.ai" },
    ] });
    expect(offeredModels(result, "route")).toEqual(["zai/flash", "zai/max"]);
  });

  it("supports legacy model metadata without claiming a config setter", () => {
    expect(acpModelOption({ models: { currentModelId: "fast", availableModels: [
      { modelId: "fast", name: "Fast", provider: "local" }, { modelId: "deep" }, { modelId: "fast" }, {},
    ] } })).toEqual({ currentValue: "fast", options: [
      { id: "fast", label: "Fast", provider: "local" }, { id: "deep", label: "deep" },
    ] });
    expect(acpModelOption({})).toBeUndefined();
  });

  it.each(["effort", "reasoning_effort", "thought_level"])("preserves %s native values", (id) => {
    expect(acpVariantOption({ configOptions: [{ type: "select", id, currentValue: "enabled", options: [
      { value: "enabled", name: "Model default" }, { name: "Thinking", options: [{ value: "max", name: "Maximum" }] },
      { value: "disabled", name: "Off" },
    ] }] })).toEqual({ configId: id, currentValue: "enabled", options: [
      { id: "enabled", label: "Model default" }, { id: "max", label: "Maximum" }, { id: "disabled", label: "Off" },
    ] });
  });

  it("recognises the thinking category Vibe's ACP agent emits", () => {
    expect(acpVariantOption({ configOptions: [{ type: "select", id: "thinking", category: "thinking", currentValue: "max", options: [
      { value: "off", name: "Off" }, { value: "low", name: "Low" }, { value: "high", name: "High" },
      { value: "xhigh", name: "Extra high" }, { value: "max", name: "Maximum" },
    ] }] })).toEqual({ configId: "thinking", currentValue: "max", options: [
      { id: "off", label: "Off" }, { id: "low", label: "Low" }, { id: "high", label: "High" },
      { id: "xhigh", label: "Extra high" }, { id: "max", label: "Maximum" },
    ] });
  });

  it("does not invent reasoning options for a model without them", () => {
    expect(acpVariantOption({ configOptions: [{ type: "select", id: "model", options: [{ value: "fast" }] }] })).toBeUndefined();
    expect(acpVariantOption({ configOptions: [{ type: "boolean", id: "effort", currentValue: true }] })).toBeUndefined();
  });
});
