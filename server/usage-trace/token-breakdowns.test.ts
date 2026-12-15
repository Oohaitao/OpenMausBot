import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { TraceTokens } from "../../shared/usage-trace.ts";
import { appendUsage, type UsageRow } from "../usage-ledger.ts";
import { createTraceRecorder, type LiveTurnView } from "./recorder.ts";
import { createTraceService } from "./service.ts";
import { flushSpans, type StepSpan } from "./spans.ts";
import { buildSystemPrompt, CREDENTIAL_PROMPT, layeredMemoryPart, THREADS_PROMPT, WIDGET_PROMPT } from "../system-prompt.ts";
import { codexCallUsage } from "../drivers/codex-usage.ts";
import { addPromptUsage, promptTokenUsage } from "../drivers/acp/prompt-usage.ts";
import { finishInput, traceInput } from "./input.ts";
import { computerSelectionPrompt, surfacePrompt } from "../surface.ts";

const AT = Date.UTC(2026, 9, 22, 9);
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await flushSpans(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

const baseTokens = { input: 100, cachedInput: 50, output: 40 };

it("compacts personal device directions while retaining the requested surface and current constraints", () => {
  const parts = [
    { id: "computer-selection", label: "", text: computerSelectionPrompt() },
    { id: "plan", label: "", text: surfacePrompt({ computer: null, browser: true }, {
      pinned: "vm", selectionRules: false, canSelect: true, note: " VM unavailable until reconnect.",
    }) },
  ];
  const result = buildSystemPrompt("Identity", "Role", parts, {}, { lean: true });
  expect(result.savedBytes.plan).toBeGreaterThan(400);
  expect(result.savedBytes["computer-selection"]).toBeGreaterThan(400);
  for (const word of ["pinned", "VM unavailable until reconnect.", "select_computer", "sign-in", "Never substitute the host"])
    expect(result.text).toContain(word);
});

it("keeps identity, corrections and tool access in the lean prompt, measures only removed text", () => {
  const parts = [
    { id: "credential", label: "", text: CREDENTIAL_PROMPT + "preserve-vault-reference" + THREADS_PROMPT + WIDGET_PROMPT },
    { id: "memory", label: "", text: "personal-correction" }, { id: "memory", label: "", text: "personal-correction" },
    { id: "quant-context", label: "", text: "account-scope" },
  ];
  const full = buildSystemPrompt("Identity", "Role", parts, {});
  const lean = buildSystemPrompt("Identity", "Role", parts, {}, { lean: true });
  expect(lean.text.split("personal-correction")).toHaveLength(2);
  for (const text of ["Identity", "Role", "request_credential", "preserve-vault-reference", "account-scope"]) expect(lean.text).toContain(text);
  expect(lean.savedBytes.memory).toBe(Buffer.byteLength("personal-correction"));
  expect(lean.savedBytes.credential! + lean.savedBytes["reply-habits"]!).toBe(Buffer.byteLength(full.text) - Buffer.byteLength(lean.text));
});

it("normalizes only exclusive caches and deduplicates Codex snapshots against its last call", () => {
  for (const invalid of ["10", -1, 1.2, {}, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    expect(promptTokenUsage({ usage: { inputTokens: invalid, outputTokens: 5 } })).toBeNull();
    expect(promptTokenUsage({ usage: { inputTokens: 5, outputTokens: invalid } })).toBeNull();
  }
  const reported = { usage: { inputTokens: 100, outputTokens: 40, cachedReadTokens: 50 } };
  expect(promptTokenUsage(reported)).toEqual(baseTokens);
  expect(promptTokenUsage(reported, true)).toEqual({ ...baseTokens, input: 150 });
  expect(promptTokenUsage({ usage: { inputTokens: 100, outputTokens: 5, cachedReadTokens: 0 } })).toEqual({ input: 100, output: 5, cachedInput: 0 });
  const fresh = promptTokenUsage({ usage: { inputTokens: 50, outputTokens: 40, cachedReadTokens: 50, totalTokens: 140 } })!;
  expect(fresh).toEqual(baseTokens);
  expect(addPromptUsage(fresh, { input: 0, output: 10 })).toEqual({ input: 100, output: 50 });
  const last = { inputTokens: 100, outputTokens: 40, cachedInputTokens: 50 };
  expect(codexCallUsage(undefined, fresh, last)).toEqual(baseTokens);
  expect(codexCallUsage(fresh, fresh, last)).toBeUndefined();
  expect(codexCallUsage(fresh, { input: 400, output: 80 }, last)).toBeUndefined();
});

it("measures the actual retry body once per send, retaining a signed estimate only for a comparable request", () => {
  const text = "private-message";
  const { driver, data } = traceInput({ threadId: "chat", text }, { sections: [], current: text, context: text, savedBytes: {} });
  const trace = driver.start();
  trace.send("http", [{ source: "prompt", text }]).failed = true;
  trace.send("http", [{ source: "prompt", text }]);
  trace.received({ input: 1, output: 1 }, "http");
  trace.send("http", [{ source: "prompt", text }], { attachments: 1 });
  trace.received({ input: 20, output: 1 }, "http");
  expect(trace.attempt.calls?.[0]?.estimatedGap).toBeLessThan(0);
  expect(trace.attempt.calls?.[0]?.send).toBe(2);
  expect(trace.attempt.calls?.[1]?.estimatedGap).toBeUndefined();
  expect(data.parts).toHaveLength(1);
  expect(trace.attempt.sends).toHaveLength(3);
});

it("separates loaded memory layers and withholds estimates after an unaligned first native reading", () => {
  const memory = layeredMemoryPart("owner", "", "shared");
  const { data, driver } = traceInput({ threadId: "chat", text: "go", system: memory.text },
    { sections: [memory], current: "go", context: "go", savedBytes: {} });
  expect(data.parts.map((part) => part.source)).toEqual(["memory-personal", "memory-shared", "current"]);
  expect(data.assembled).toEqual(data.driver);
  const trace = driver.start();
  trace.attempt.session = "new";
  trace.send("prompt", [{ source: "prompt", text: "go" }]);
  trace.received({ input: 200, output: 9 });
  trace.received(baseTokens, "delta");
  expect(trace.attempt.calls?.[0]?.estimatedGap).toBeUndefined();
});

it("retains zero HTTP usage without an end receipt and skips gaps for opaque replay", () => {
  const { data, driver } = traceInput({ threadId: "chat", text: "go" },
    { sections: [], current: "go", context: "go", savedBytes: {} });
  const trace = driver.start();
  trace.send("http", [{ source: "prompt", text: "go" }], { opaqueReasoning: true });
  trace.received({ input: 0, output: 0, cachedInput: 0 }, "http");
  finishInput(data, "ok", 50);
  expect(data).toMatchObject({ usage: { input: 0, output: 0, cachedInput: 0 }, usageStatus: "complete" });
  expect(trace.attempt.calls?.[0]?.estimatedGap).toBeUndefined();
});

it("keeps the measured HTTP subtotal partial after a send without a receipt", () => {
  const { data, driver } = traceInput({ threadId: "chat", text: "go" },
    { sections: [], current: "go", context: "go", savedBytes: {} });
  const trace = driver.start();
  trace.send("http", [{ source: "prompt", text: "go" }]);
  trace.received(baseTokens, "http");
  trace.send("http", [{ source: "prompt", text: "go" }]);
  finishInput(data, "ok", 50);
  expect(data).toMatchObject({ usage: baseTokens, usageStatus: "partial" });
  expect(trace.attempt.sends.map((send) => send.usageStatus)).toEqual(["complete", "unavailable"]);
});

it("persists one redacted input trace across an ACP retry, MCP initialization and a valid zero", async () => {
  const { dataDir, service } = fixture();
  let time = AT;
  const recorder = createTraceRecorder({ dataDir, now: () => time });
  const observe = (ms: number, body: object) => {
    time = AT + ms;
    recorder.observe({ eventId: String(ms), provider: "antigravityAgent", threadId: "chat", turnId: "turn",
      createdAt: new Date(time).toISOString(), ...body } as RuntimeEvent);
  };
  const system = "私有身份", current = "private-current", context = "prior-note " + current;
  const input = recorder.measure({ threadId: "chat", text: context, system }, {
    sections: [{ id: "persona", label: "", text: system }], current, context, savedBytes: {},
  });
  const first = input.inputTrace!.start();
  observe(1, { type: "turn.started" });
  first.status("private-server", "failed");
  observe(10, { type: "thread.token-usage.updated", input: 0, output: 0, contextOnly: true, contextTokens: 40 });
  const second = input.inputTrace!.start();
  second.cli("runtime/1.2.3");
  second.send("setup", [{ source: "instructions", text: system }]);
  recorder.agentsMount("chat", "initialize", AT + 12);
  recorder.agentsMount("chat", "tools/list", AT + 15, 3, 250);
  observe(20, { type: "content.delta", streamKind: "reasoning_text", delta: "private-thought" });
  second.send("prompt", [{ source: "prompt", text: context }]);
  observe(50, { type: "content.delta", streamKind: "assistant_text", delta: "private-answer" });
  const usage = { input: 0, output: 0, cachedInput: 0 };
  observe(70, { type: "turn.completed", ok: true, usage });
  const fields = recorder.settle("chat");
  expect(fields).toMatchObject({ usageStatus: "complete", contextTokens: 40 });
  await appendUsage(dataDir, row(0, { ...usage, ...fields }));
  await flushSpans(dataDir);
  const detail = await service.detail("chat~turn", AT, () => true);
  const step = detail!.turns[0]!.children.find((node) => node.kind === "step");
  const trace = step?.inputTrace;
  expect(trace).toMatchObject({ firstTextMs: 50, elapsedMs: 70, usage });
  expect(trace?.assembled).toEqual(trace?.driver);
  expect(trace?.attempts[0]).toMatchObject({ outcome: "retried", mcp: [{ failures: 1 }] });
  expect(trace?.attempts[0]?.usage).toBeUndefined();
  expect(trace?.attempts[1]).toMatchObject({ version: "1.2.3", outcome: "ok", usage,
    mcp: [{ initializedMs: 12, listedMs: 15, tools: 3, definitionBytes: 250 }] });
  expect(trace?.attempts[1]?.calls).toBeUndefined();
  expect(JSON.stringify(trace)).not.toMatch(/private-|prior-note|私有身份/);
});
type Breakdown = Pick<TraceTokens, "cacheWrite" | "reasoning">;
const cases: Array<{ name: string; values: Breakdown[]; expected: Breakdown }> = [
  { name: "adds both reported breakdowns", values: [{ cacheWrite: 10, reasoning: 4 }, { cacheWrite: 20, reasoning: 6 }], expected: { cacheWrite: 30, reasoning: 10 } },
  { name: "keeps fields first reported later", values: [{}, { cacheWrite: 20, reasoning: 6 }], expected: { cacheWrite: 20, reasoning: 6 } },
  { name: "keeps earlier fields when a later record omits them", values: [{ cacheWrite: 10, reasoning: 4 }, {}], expected: { cacheWrite: 10, reasoning: 4 } },
  { name: "does not turn unknown breakdowns into zero", values: [{}, {}], expected: {} },
  { name: "retains explicitly reported zero", values: [{ cacheWrite: 0, reasoning: 0 }, {}], expected: { cacheWrite: 0, reasoning: 0 } },
  { name: "ignores nonfinite optional values", values: [{ cacheWrite: 10, reasoning: 4 }, { cacheWrite: Number.NaN, reasoning: Number.POSITIVE_INFINITY }], expected: { cacheWrite: 10, reasoning: 4 } },
];

function fixture(liveTurns: () => LiveTurnView[] = () => []) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-trace-breakdowns-"));
  dirs.push(dataDir);
  const service = createTraceService({
    dataDir, recorder: { liveTurns }, now: () => AT + 10_000,
    liveBot: () => ({ botId: "bot", botName: "Bot", model: "fixture", driverKind: "claude" }),
    messages: () => [],
  });
  return { dataDir, service };
}

function row(index: number, extra: Partial<UsageRow> = {}): UsageRow {
  return {
    at: new Date(AT + (index + 1) * 1_000).toISOString(), threadId: "chat", turnId: "turn",
    botId: "bot", botName: "Bot", instanceId: "fixture", driverKind: "claude", model: "fixture",
    ...baseTokens, costUsd: 0.25, trigger: { kind: "owner" }, usageStatus: "complete",
    startedAt: new Date(AT).toISOString(), endedAt: new Date(AT + (index + 1) * 1_000).toISOString(), ...extra,
  };
}

describe.each(["booked", "live"] as const)("%s trace token breakdowns", (source) => {
  it.each(cases)("$name", async ({ values, expected }) => {
    const spans: StepSpan[] = values.map((value, index) => ({
      kind: "step", id: `step-${index}`, threadId: "chat", turnId: "turn",
      startedAt: AT + index * 1_000, endedAt: AT + (index + 1) * 1_000,
      tokens: Object.freeze({ ...baseTokens, ...value }),
    }));
    const live: LiveTurnView = { threadId: "chat", turnId: "turn", provider: "claude", startedAt: AT, spans };
    const { dataDir, service } = fixture(() => source === "live" ? [live] : []);
    if (source === "booked") {
      for (const [index, value] of values.entries()) expect(await appendUsage(dataDir, row(index, value))).toBe(true);
    }
    const detail = await service.detail("chat~turn", AT, () => true);
    expect(detail!.turns[0]!.tokens).toEqual({ input: 200, cachedInput: 100, output: 80, ...expected });
    expect(detail!.root).toMatchObject({ input: 200, cachedInput: 100, output: 80, tokens: 280 });
    expect(detail!.turns).toHaveLength(1);
    if (source === "booked") expect(detail!.turns[0]!.costUsd).toBe(0.5);
    else expect(spans.map((span) => span.tokens)).toEqual(values.map((value) => ({ ...baseTokens, ...value })));
  });
});

it.each(["claude", "codex"])("keeps %s runtime breakdowns visible before and after booking", async (provider) => {
  let recorder!: ReturnType<typeof createTraceRecorder>;
  const { dataDir, service } = fixture(() => recorder.liveTurns());
  recorder = createTraceRecorder({ dataDir, now: () => AT + 10_000 });
  const observe = (ms: number, body: object) => recorder.observe({
    eventId: `event-${ms}`, provider, threadId: "chat", turnId: "turn", createdAt: new Date(AT + ms).toISOString(), ...body,
  } as RuntimeEvent);
  observe(0, { type: "turn.started" });
  if (provider === "claude") {
    observe(100, { type: "thread.token-usage.updated", itemId: "first", input: 100, cachedInput: 50, output: 40, contextTokens: 130, reasoning: 3 });
    observe(200, { type: "thread.token-usage.updated", itemId: "second", input: 200, cachedInput: 70, output: 60, contextTokens: 250, reasoning: 7 });
  } else {
    observe(100, { type: "thread.token-usage.updated", input: 0, cachedInput: 0, output: 0, reasoning: 0 });
    observe(200, { type: "thread.token-usage.updated", input: 300, cachedInput: 120, output: 100, reasoning: 10 });
  }
  const expected = { input: 300, cachedInput: 120, output: 100, reasoning: 10, ...(provider === "claude" ? { cacheWrite: 80 } : {}) };
  const before = await service.detail("chat~turn", AT, () => true);
  expect(before!.turns[0]!.tokens).toEqual(expected);
  expect(before!.turns[0]!.running).toBe(true);
  observe(1_000, { type: "turn.completed", ok: true, usage: { input: 300, cachedInput: 120, output: 100 } });
  const fields = recorder.settle("chat");
  expect(await appendUsage(dataDir, row(0, { input: expected.input, cachedInput: expected.cachedInput, output: expected.output, ...fields }))).toBe(true);
  await flushSpans(dataDir);
  const after = await service.detail("chat~turn", AT, () => true);
  expect(after!.turns[0]!.tokens).toEqual(expected);
  expect(after!.turns[0]!.running).toBeUndefined();
  expect(after!.root).toMatchObject({ input: 300, cachedInput: 120, output: 100, tokens: 400 });
});
