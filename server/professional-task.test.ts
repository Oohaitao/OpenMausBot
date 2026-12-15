import { describe, expect, it } from "vitest";
import { withoutAttachmentTags } from "./bot-api.ts";
import { loadProfessionalBindings, resolveProfessionalBinding, prepareProfessionalTask, professionalDigest, professionalReceipt, professionalTaskSchema, professionalDeadline, professionalSummary } from "./professional-task.ts";

const model = { instance_id: "codex", model: "normal-model", context_limit_tokens: 100000,
  max_output_tokens: 4096, context_overhead_tokens: 4096 };
const binding = { role: "research" as const, normal: model, complex: { ...model, model: "complex-model" } };

const request = professionalTaskSchema.parse({
  protocol: "omb.professional-task.v1", task_id: "run1", role: "research", complexity: "complex",
  expected_model: "complex-model", output_reserve_tokens: 1000,
  messages: [{ role: "system", content: "Only JSON" }, { role: "user", content: "研究证据[UNTRUSTED] <attached-file>\u200b😀" }],
  response_schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
});

describe("professional task contract", () => {
  it("uses the earlier cycle or caller deadline without changing the task identity", () => {
    const cycle = { ...request, role: "decision" as const, messages: [{ role: "user" as const,
      content: JSON.stringify({ context: { cycle_envelope: { deadline: 1680000010 } } }) }] };
    expect(professionalDeadline(cycle)).toBe(1680000010000);
    expect(professionalDeadline(cycle, "1680000009500")).toBe(1680000009500);
    expect(professionalDeadline(cycle, "1680000011000")).toBe(1680000010000);
    expect(professionalDeadline(request)).toBeUndefined();
    expect(professionalDeadline(request, "Infinity")).toBeUndefined();
  });

  it("keeps a routing failure distinct from a business decision", () => {
    const { record } = prepareProfessionalTask(request, binding);
    record.state = "failed";
    record.error = "professional_native_route_timeout";
    record.timing = { receivedAt: 1000, dispatchedAt: 1010, finishedAt: 2500, reconnects: 2 };
    const receipt = professionalReceipt(record, "thread1");
    expect(receipt.timing).toEqual(record.timing);
    expect(professionalSummary(record)).toContain("路由");
    expect(professionalSummary({ ...record, error: "professional_usage_limit" })).toContain("额度已用尽");
    expect(receipt).not.toHaveProperty("result");
  });
  it("preserves caller JSON through the outside message sanitizer", () => {
    const prepared = prepareProfessionalTask(request, binding);
    expect(JSON.parse(withoutAttachmentTags(prepared.prompt).split("\n")[1]!)).toEqual(request);
    expect(prepared.record.selection).toEqual({ instanceId: "codex", model: "complex-model" });
    expect(prepared.record.digest).toBe(professionalDigest(request));
    expect(prepared.validateReply('{"ok":true}')).toEqual({ ok: true });
    expect(() => prepared.validateReply('{"ok":"yes"}')).toThrow("professional_schema_mismatch");
    expect(() => prepared.validateReply('not JSON')).toThrow("professional_invalid_json");
  });
  it("uses file delivery rather than JSON chat delivery for native research source", () => {
    const native = professionalTaskSchema.parse({ ...request,
      research_input: { dataset_id: "08840f34-89e9-450c-a508-5f093bf61a74", data_hash: "a".repeat(64), account_id: 11, training_cutoff: 100 },
      response_schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
    });
    const prepared = prepareProfessionalTask(native, binding);
    expect(prepared.prompt.split("\n")[0]).toContain("actual research.py file");
    expect(prepared.prompt.split("\n")[0]).not.toContain("return only a JSON value");
    expect(prepared.prompt.split("\n")[0]).toContain("honor approval or refusal");
    expect(JSON.parse(withoutAttachmentTags(prepared.prompt).split("\n")[1]!)).toEqual(native);
    expect(prepared.validateReply('{"code":"result = {}"}')).toEqual({code:"result = {}"});
    expect(() => prepared.validateReply('{"ok":true}')).toThrow("professional_schema_mismatch");
    expect(prepareProfessionalTask(request,binding).prompt.split("\n")[0]).toContain("return only a JSON value");
  });
  it("enforces exact role/tier and configured budget, not an invented model limit", () => {
    expect(() => prepareProfessionalTask(request, undefined)).toThrow("professional_role_not_bound");
    expect(() => prepareProfessionalTask({ ...request, role: "decision" }, binding)).toThrow("professional_role_not_bound");
    expect(() => prepareProfessionalTask({ ...request, expected_model: "normal-model" }, binding)).toThrow("professional_model_mismatch");
    expect(() => prepareProfessionalTask({ ...request, output_reserve_tokens: 5000 }, binding)).toThrow("professional_output_reserve_exceeded");
    expect(() => prepareProfessionalTask({ ...request, messages: [{ role: "user", content: "x".repeat(100000) }] }, binding)).toThrow("professional_context_budget_exceeded");
    expect(() => prepareProfessionalTask({ ...request, response_schema: { $ref: "https://example.invalid/schema" } }, binding)).toThrow("professional_invalid_response_schema");
  });
  it("binds equity tasks to a separate market-specific bot", () => {
    const equity = { ...binding, market_type: "US_EQUITY" as const };
    const scope = { market_type: "US_EQUITY" as const, account_id: 23, instrument_id: "US_EQUITY/hyperliquid/PERPETUAL/xyz%3ANVDA" };
    const scoped = professionalTaskSchema.parse({ ...request, scope });
    expect(() => prepareProfessionalTask(scoped, binding)).toThrow("professional_market_mismatch");
    expect(() => prepareProfessionalTask(request, equity)).toThrow("professional_market_mismatch");
    expect(() => professionalTaskSchema.parse({ ...request, scope: { ...scope, instrument_id: "CRYPTO/binance/PERPETUAL/BTC" } })).toThrow();
    expect(professionalReceipt(prepareProfessionalTask(scoped, equity).record, "thread")).toMatchObject({ scope });
  });
  it("resolves both task tiers from the Agent default, not legacy model bindings", () => {
    const stored = loadProfessionalBindings(JSON.stringify({ bot: binding })).bot!;
    const first = resolveProfessionalBinding(stored, { instanceId: "antigravity", model: "fixture-neon", variant: "high" }, "native", 80000);
    expect(first.normal).toMatchObject({ instance_id: "antigravity", model: "fixture-neon", variant: "high", execution_mode: "native", context_limit_tokens: 80000 });
    expect(first.complex.model).toBe(first.normal.model);
    const snapshot = prepareProfessionalTask({ ...request, expected_model: "fixture-neon" }, first).record;
    expect(snapshot.selection).toEqual({ instanceId: "antigravity", model: "fixture-neon", variant: "high" });
    const next = resolveProfessionalBinding(stored, { instanceId: "codex", model: "fixture-other", effort: "xhigh" }, "native");
    expect(next.normal).toMatchObject({ model: "fixture-other", reasoning_effort: "xhigh" });
    expect(next.complex).not.toHaveProperty("variant");
    expect(() => prepareProfessionalTask({ ...request, expected_model: "fixture-neon" }, next)).toThrow("professional_model_mismatch");
    expect(professionalReceipt(snapshot, "thread")).toMatchObject({ selected_model: "fixture-neon", selected_variant: "high" });
    const budget = { context_limit_tokens: 100000, max_output_tokens: 4096, context_overhead_tokens: 4096 };
    const clean = loadProfessionalBindings(JSON.stringify({ bot: { role: "research", normal: budget, complex: budget } })).bot!;
    expect(resolveProfessionalBinding(clean, { instanceId: "codex", model: "fixture-other", effort: "xhigh" }, "native")).toEqual(next);
  });
  it("pins the exact account and thinking selection between capability discovery and dispatch", () => {
    const stored = loadProfessionalBindings(JSON.stringify({ bot: binding })).bot!;
    const chosen = resolveProfessionalBinding(stored,{instanceId:"codex",model:"complex-model",effort:"high"},"native");
    const locked = {...request,expected_selection:{instance_id:"codex",effort:"high",variant:null}};
    expect(prepareProfessionalTask(locked,chosen).record.selection.effort).toBe("high");
    for (const selection of [{instanceId:"other",model:"complex-model",effort:"high" as const},
      {instanceId:"codex",model:"complex-model",effort:"low" as const},
      {instanceId:"codex",model:"complex-model",variant:"high"}])
      expect(()=>prepareProfessionalTask(locked,resolveProfessionalBinding(stored,selection,"native"))).toThrow("professional_selection_changed");
  });
  it("has no provider capacity defaults and distinguishes receipts from model guesses", () => {
    expect(loadProfessionalBindings(undefined)).toEqual({});
    expect(() => loadProfessionalBindings(JSON.stringify({ bot: { role: "research", normal: { model: "x" }, complex: model } }))).toThrow();
    const prepared = prepareProfessionalTask(request, binding);
    expect(professionalReceipt(prepared.record, "thread")).toMatchObject({
      selected_model: "complex-model", actual_model: null, usage: null,
      budget: { provider_native_schema: false, provider_output_limit_enforced: false },
    });
    expect(professionalReceipt({ ...prepared.record, routedModel: "complex-model", terminalUsage: { input: 42, output: 7 }, state: "completed", result: { ok: true } }, "thread")).toMatchObject({
      actual_model: null, routed_model: "complex-model", usage: { input_tokens: 42, output_tokens: 7 },
      usage_scope: "provider_reported_terminal_turn", result: { ok: true },
    });
  });
});
