import { researchInputSchema, type ResearchInput } from "./research-cli-workspace.ts";
import type { ExecutionPlan } from "./agent-execution.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv } from "ajv";
import { z } from "zod";
import { isEffortLevel } from "../shared/wire.ts";
import { QUANT_MARKET_TYPES } from "../shared/quant-market.ts";
import type { ModelSelection } from "./contracts.ts";
import type { JsonValue } from "./schema.ts";

export const PROFESSIONAL_TASK_PROTOCOL = "omb.professional-task.v1";
export const PROFESSIONAL_TASK_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const PROFESSIONAL_ROLES = ["analysis", "decision", "reflection", "news", "research", "approval"] as const;
const roleSchema = z.enum(PROFESSIONAL_ROLES);
const tierSchema = z.enum(["normal", "complex"]);
const modelBindingSchema = z.strictObject({
  instance_id: z.string().min(1),
  model: z.string().min(1),
  context_limit_tokens: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  context_overhead_tokens: z.number().int().nonnegative(),
  execution_mode: z.enum(["bot_turn", "direct", "native"]).optional(),
  output_token_parameter: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
  reasoning_effort: z.string().min(1).optional(),
  variant: z.string().min(1).optional(),
});
const scopeSchema = z.strictObject({
  market_type: z.literal("US_EQUITY"),
  account_id: z.number().int().min(1).max(2_147_483_647),
  instrument_id: z.string().startsWith("US_EQUITY/").max(512).optional(),
});

const bindingsSchema = z.record(z.string(), z.strictObject({
  role: roleSchema,
  market_type: z.enum(QUANT_MARKET_TYPES).optional(),
  normal: modelBindingSchema,
  complex: modelBindingSchema,
}));
export type ProfessionalBindings = z.infer<typeof bindingsSchema>;
const storedTierSchema = modelBindingSchema.partial({
  instance_id: true, model: true, execution_mode: true, reasoning_effort: true,
  variant: true, output_token_parameter: true,
});
const storedBindingsSchema = z.record(z.string(), z.strictObject({
  role: roleSchema,
  market_type: z.enum(QUANT_MARKET_TYPES).optional(),
  normal: storedTierSchema,
  complex: storedTierSchema,
}));
export type StoredProfessionalBindings = z.infer<typeof storedBindingsSchema>;

/** Stored role budgets are independent of the Agent's selected model. */
export function resolveProfessionalBinding(
  stored: StoredProfessionalBindings[string],
  selection: ModelSelection,
  executionMode: "bot_turn" | "direct" | "native",
  contextWindow?: number,
): ProfessionalBindings[string] {
  const tier = (budget: StoredProfessionalBindings[string]["normal"]): ProfessionalBinding => ({
    instance_id: selection.instanceId, model: selection.model,
    context_limit_tokens: contextWindow && contextWindow > 0 ? Math.min(contextWindow, budget.context_limit_tokens) : budget.context_limit_tokens,
    max_output_tokens: budget.max_output_tokens,
    context_overhead_tokens: budget.context_overhead_tokens,
    execution_mode: executionMode,
    ...(selection.effort !== undefined ? { reasoning_effort: selection.effort } : {}),
    ...(selection.variant !== undefined ? { variant: selection.variant } : {}),
  });
  return { role: stored.role, ...(stored.market_type ? { market_type: stored.market_type } : {}),
    normal: tier(stored.normal), complex: tier(stored.complex) };
}

export function professionalModelSelection(model: ProfessionalBinding): ModelSelection {
  return { instanceId: model.instance_id, model: model.model,
    ...(model.variant !== undefined ? { variant: model.variant } :
      isEffortLevel(model.reasoning_effort) ? { effort: model.reasoning_effort } : {}) };
}
export type ProfessionalBinding = z.infer<typeof modelBindingSchema>;

export const professionalTaskSchema = z.strictObject({
  protocol: z.literal(PROFESSIONAL_TASK_PROTOCOL),
  task_id: z.string().regex(/^[\w-]{1,128}$/),
  role: roleSchema,
  complexity: tierSchema,
  scope: scopeSchema.optional(),
  expected_model: z.string().min(1),
  expected_selection: z.strictObject({
    instance_id: z.string().min(1), effort: z.string().nullable(), variant: z.string().nullable(),
  }).optional(),
  research_input: researchInputSchema.optional(),
  messages: z.array(z.strictObject({
    role: z.enum(["system", "user", "assistant"]),
    content: z.string(),
  })).min(1),
  response_schema: z.record(z.string(), z.json()),
  output_reserve_tokens: z.number().int().positive(),
  business_ref: z.strictObject({
    module: z.literal("quant"),
    kind: z.enum(["research_job", "research_campaign", "strategy_review", "shadow_outcome", "trading_cycle", "delegated_cognition", "classic_reflection","signal_report","attribution_report"]),
    id: z.uuid(),
  }).optional(),
});
export type ProfessionalRequest = z.infer<typeof professionalTaskSchema>;

// Legacy SHADOW scheduler compatibility adapter. Its OpenAI client sends a
// schema and frozen cycle, but no task id. Translate only that analysis call.
const shadowAnalysisSchema = z.strictObject({
  model: z.string().min(1), max_tokens: z.number().int().positive(),
  reasoning_effort: z.literal("low").optional(), // Legacy default. The Agent selects its own variant.
  messages: z.tuple([
    z.strictObject({ role: z.literal("system"), content: z.string() }),
    z.strictObject({ role: z.literal("user"), content: z.string() }),
  ]),
  response_format: z.strictObject({
    type: z.literal("json_schema"), json_schema: z.strictObject({
      name: z.enum(["PoolSelection", "ThesisUpdate"]), strict: z.literal(true),
      schema: professionalTaskSchema.shape.response_schema,
    }),
  }),
});
const shadowContext = z.object({
  adaptive_contract_version: z.literal("research_execution_v21"),
  execution_mode: z.literal("SHADOW").optional(),
  snapshot_id: z.string().min(1), symbol: z.string().regex(/^[A-Z0-9]{1,20}$/),
  entry_candidate_pool: z.object({ account_id: z.number().int().positive() }),
  cycle_envelope: z.object({
    account_id: z.number().int().positive(), execution_mode: z.literal("SHADOW"), capital_identity: z.string(),
    symbol: z.string(), snapshot_id: z.string(), execution_exchange: z.enum(["binance", "hyperliquid"]),
    deadline: z.number().int().positive(),
  }),
});

// Legacy UUIDv5 URL namespace seed; exact bytes MUST stay unchanged to preserve imported account/role bot IDs.
const LEGACY_SHADOW_ANALYSIS_UUID_SEED = "https://github.com/Oohaitao/Alpha-X/account/";

// The usual Bot API bearer check already ran before this scope comparison.
function importedAnalysisBot(account: number): string {
  const bytes = createHash("sha1").update(Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex"))
    .update(LEGACY_SHADOW_ANALYSIS_UUID_SEED + account + "/analysis").digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 80;
  bytes[8] = (bytes[8]! & 63) | 128;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

export function shadowAnalysisRequest(botId: string, body: unknown) {
  const input = shadowAnalysisSchema.parse(body);
  const context = shadowContext.parse(JSON.parse(input.messages[1].content).context);
  const cycle = context.cycle_envelope;
  if (cycle.account_id !== context.entry_candidate_pool.account_id || botId !== importedAnalysisBot(cycle.account_id) ||
      cycle.capital_identity !== "SHADOW:" + cycle.account_id || cycle.snapshot_id !== context.snapshot_id ||
      cycle.symbol !== context.symbol) refusal("professional_shadow_scope_mismatch", 403);
  const deadline = cycle.deadline * 1000;
  if (deadline <= Date.now() || deadline > Date.now() + 3600_000) refusal("professional_shadow_deadline_invalid", 409);
  // A changed snapshot in the same window must conflict, never reuse an old result or bill another turn.
  const task_id = ["shadow", cycle.execution_exchange, cycle.symbol, cycle.deadline].join("-");
  const request = professionalTaskSchema.parse({
    protocol: PROFESSIONAL_TASK_PROTOCOL, task_id, role: "analysis", complexity: "normal",
    expected_model: input.model, messages: input.messages, response_schema: input.response_format.json_schema.schema,
    output_reserve_tokens: input.max_tokens,
  });
  return { request, deadline };
}

export function professionalDeadline(request: ProfessionalRequest, caller?: string): number | undefined {
  const ms = Number(caller);
  const limit = Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  if (request.role !== "analysis" && request.role !== "decision") return limit;
  const message = request.messages.findLast(m => m.role === "user");
  if (!message?.content.trimStart().startsWith("{")) return limit;
  try {
    const facts = JSON.parse(message.content);
    const deadline = (facts?.context ?? facts)?.cycle_envelope?.deadline;
    if (Number.isSafeInteger(deadline) && Number.isSafeInteger(deadline * 1000))
      return Math.min(limit ?? Infinity, deadline * 1000);
  } catch { /* Unstructured prompts have no cycle envelope. */ }
  return limit;
}

export type ProfessionalTiming = {
  receivedAt: number;
  dispatchedAt?: number;
  deadlineAt?: number;
  spawnedAt?: number;
  firstEventAt?: number;
  firstResponseAt?: number;
  limitResetsAt?: number;
  finishedAt?: number;
  reconciledAt?: number;
  reconnects?: number;
};

export interface ProfessionalInferenceInput {
  /** One step of an open-ended mandate. Tools are dispatched by the host. */
  actionStep?: boolean;
  /** Functions offered by this mandate, independent of CLI and the chat tool set. */
  tools?: { name: string; description: string; parameters: Record<string, unknown> }[];
  timing?: ProfessionalTiming;
  model: string;
  messages: ProfessionalRequest["messages"];
  responseSchema: ProfessionalRequest["response_schema"];
  outputReserveTokens: number;
  outputTokenParameter: "max_tokens" | "max_completion_tokens";
  reasoningEffort?: string;
}

export interface ProfessionalInferenceResult {
  /** Provider-reported charge in USD for this request. */
  costUsd?: number;
  retryAt?:number;
  requestId?: string;
  toolCalls?: { id: string; name: string; arguments: string }[];
  text: string;
  limit?: "engine" | "model";
  limitResetsAt?: number;
  actualModel?: string;
  finishReason?: string;
  usage?: { input: number; output: number; cachedInput?: number; reasoning?:number };
  usageScope?: "provider_reported_request" | "provider_reported_terminal_turn";
  providerTurnCount?: number;
  error?: string;
  errorDetail?: string;
}

export interface ProfessionalTaskRecord {
  requestSha256?: string;
  omittedStaleLiquidation?: boolean;
  marketSnapshotId?: string;
  timing?: ProfessionalTiming;
  taskId: string;
  digest: string;
  role: ProfessionalRequest["role"];
  complexity: ProfessionalRequest["complexity"];
  selection: ModelSelection;
  state: "running" | "completed" | "failed";
  budget: {
    inputBytes: number;
    estimatedInputTokens: number;
    contextLimitTokens: number;
    contextOverheadTokens: number;
    outputReserveTokens: number;
    schemaHash?: string;
    historySamples?: number;
    requestedOutputTokens?: number;
  };
  error?: string;
  errorDetail?: string;
  result?: JsonValue;
  routedModel?: string;
  actualModel?: string;
  executionMode?: "bot_turn" | "direct" | "native";
  researchInput?: ResearchInput;
  researchService?: true;
  executionPlan?: ExecutionPlan;
  businessRef?: ProfessionalRequest["business_ref"];
  scope?: ProfessionalRequest["scope"];
  finishReason?: string;
  terminalUsage?: { input: number; output: number; cachedInput?: number };
  usageScope?: ProfessionalInferenceResult["usageScope"];
  providerTurnCount?: number;
}

export function loadProfessionalBindings(raw: string | undefined): StoredProfessionalBindings {
  return raw ? storedBindingsSchema.parse(JSON.parse(raw)) : {};
}

export function readProfessionalBindings(dataDir: string): StoredProfessionalBindings {
  try {
    return loadProfessionalBindings(readFileSync(join(dataDir, "professional-task-bindings.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/** Migration strips only obsolete selection fields; role, market and accounting limits survive. */
export function roleBudgetBindings(bindings: StoredProfessionalBindings): StoredProfessionalBindings {
  const budget = ({ context_limit_tokens, max_output_tokens, context_overhead_tokens }: StoredProfessionalBindings[string]["normal"]) =>
    ({ context_limit_tokens, max_output_tokens, context_overhead_tokens });
  return Object.fromEntries(Object.entries(bindings).map(([id, binding]) => [id, {
    role: binding.role, ...(binding.market_type ? { market_type: binding.market_type } : {}),
    normal: budget(binding.normal), complex: budget(binding.complex),
  }]));
}

export function professionalDigest(request: ProfessionalRequest): string {
  return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

function refusal(code: string, status = 400): never {
  throw Object.assign(new Error(code), { status, professionalCode: code });
}

function promptJson(request: ProfessionalRequest): string {
  // Preserve values that the outside-message marker sanitiser would otherwise
  // rewrite. Escape only inside JSON strings; keep the document parseable.
  return JSON.stringify(request).replace(/"(?:\\.|[^"\\])*"/g, literal =>
    literal.replace(/\u034f|[\ufe00-\ufe0f]|[<[\u007f-\u009f\u00ad\u061c\u115f\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\u3164\ufeff［【〔〖〘〚⟦⁅⦋]/g,
      ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")).replace(/[\u{e0000}-\u{e007f}]/gu,
      ch => ch.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join("")));
}

function directOutputBudget(request: ProfessionalRequest, selection: ModelSelection, inputBytes: number,
  history: readonly ProfessionalTaskRecord[]) {
  const schemaHash = createHash("sha256").update(JSON.stringify(request.response_schema)).digest("hex");
  const requestedOutputTokens = request.output_reserve_tokens;
  const recent = history.filter(row => row.role === request.role && row.complexity === request.complexity &&
    row.budget.schemaHash === schemaHash && row.executionMode === "direct" &&
    row.selection.instanceId === selection.instanceId && row.selection.model === selection.model &&
    row.selection.effort === selection.effort && row.selection.variant === selection.variant &&
    row.scope?.market_type === request.scope?.market_type && row.scope?.account_id === request.scope?.account_id &&
    row.budget.inputBytes >= inputBytes / 2 && row.budget.inputBytes <= inputBytes * 2).slice(0, 24);
  const lengths = recent.flatMap(row => row.state === "completed" && row.finishReason === "stop" && row.terminalUsage?.output
    ? [row.terminalUsage.output] : []).sort((a, b) => a - b);
  const truncated = recent.some(row => row.finishReason === "length" || row.finishReason === "max_tokens");
  const p95 = lengths[Math.ceil(lengths.length * 0.95) - 1];
  const outputReserveTokens = !truncated && p95 && lengths.length >= 8
    ? Math.min(requestedOutputTokens, Math.ceil(p95 * 1.5) + 256) : requestedOutputTokens;
  return { schemaHash, historySamples: lengths.length, requestedOutputTokens, outputReserveTokens };
}

// Legacy callers can send the original liquidation levels even when they mark them stale.
// Keep the caller's digest for retry identity and use only the projected message for inference.
function marketInput(request: ProfessionalRequest) {
  if (!["analysis", "decision", "research"].includes(request.role)) return { messages: request.messages };
  let marketSnapshotId: string | undefined;
  let omittedStaleLiquidation = false;
  const messages = request.messages.map(message => {
    if (message.role !== "user" || !message.content.trimStart().startsWith("{")) return message;
    try {
      const input = JSON.parse(message.content);
      const facts = input?.context ?? input;
      const raw = facts?.market;
      const market = raw?.market_context ?? raw;
      const id = facts?.cycle_envelope?.snapshot_id ?? raw?.snapshot_id;
      if (typeof id === "string" && id === facts?.snapshot_id) marketSnapshotId = id;
      const item = market?.liquidation;
      let changed = false;
      if (item?.freshness?.status === "STALE") {
        const { symbol, source, source_window, snapshot_time, created_at, snapshot_key, freshness } = item;
        market.liquidation = { symbol, source, source_window, snapshot_time, created_at, snapshot_key, freshness,
          available: false, reason: "liquidation_stale" };
        changed = true;
      }
      if (Array.isArray(facts?.evidence_responses)) {
        for (const response of facts.evidence_responses) {
          if (response?.type !== "liquidation_detail" || !response.data || response.data.freshness?.status === "FRESH") continue;
          response.data = null;
          response.availability = "unavailable";
          response.reason = "liquidation_not_fresh";
          response.quality = { ...response.quality, returned_count: 0, missing_count: 1 };
          changed = true;
        }
      }
      if (!changed) return message;
      omittedStaleLiquidation = true;
      return { ...message, content: JSON.stringify(input) };
    } catch { return message; }
  });
  return { messages, marketSnapshotId, omittedStaleLiquidation };
}

export function prepareProfessionalTask(request: ProfessionalRequest, binding: ProfessionalBindings[string] | undefined,
  history: readonly ProfessionalTaskRecord[] = []) {
  if (!binding || binding.role !== request.role) refusal("professional_role_not_bound", 403);
  if ((binding.market_type ?? "CRYPTO") !== (request.scope?.market_type ?? "CRYPTO")) {
    refusal("professional_market_mismatch", 403);
  }
  const model = binding[request.complexity];
  if (request.expected_model !== model.model) refusal("professional_model_mismatch", 409);
  if (request.output_reserve_tokens > model.max_output_tokens) refusal("professional_output_reserve_exceeded");
  const { messages, marketSnapshotId, omittedStaleLiquidation } = marketInput(request);
  const prompt = [
    request.research_input
      ? [
          "Write the actual research.py file in the task workspace using the CLI shell or file editing tool. When using the shell, write the file and run python3 to check its syntax in the same command. The platform runs the experiment independently. Use the documented fields directly. Let the runner check values and coverage.",
          "The Python runner injects dataset and experiment_id. Assign the module-level result dict. Read research_start and training_cutoff from dataset at runtime and use those bounds for observation selection and training_window. Keep timestamp, identifier and hash values out of source constants. Avoid reading or exporting data from the script.",
          "Bars use timestamp (period start, seconds) and OHLCV keys. Factor rows are at dataset.factor_snapshot.rows and carry period, timestamp, available_at and value.",
          request.scope?.market_type === "US_EQUITY"
            ? "Equity factor rows use name. Use dataset.bars, a list of records, and costs in dataset.configured_costs."
            : "Crypto factor rows use factor_name. The runner decodes the on-disk columnar bars to lists of records. Use dataset.bars for the selected period or dataset.periods[period].bars.",
          "Use the frozen training window and honor approval or refusal. The task contract contains the fields needed for authoring. Keep the complete script compact and avoid extra discovery or test commands. Report completion or the blocker briefly.",
        ].join(" ")
      : "Execute the professional task from the JSON data below. Follow the business contract and return only a JSON value conforming to response_schema. Return typed business tool actions as data; do not execute business actions here.",
    promptJson({ ...request, messages }),
  ].join("\n");
  const inputBytes = Buffer.byteLength(prompt, "utf8");
  // Byte count is a conservative estimate for caller-supplied text, not a provider tokenizer.
  // The operator's explicit overhead reserve covers the host's own context.
  const estimatedInputTokens = inputBytes;
  const selection = professionalModelSelection(model);
  const output = model.execution_mode === "direct" && !request.research_input
    ? directOutputBudget(request, selection, inputBytes, history)
    : { outputReserveTokens: request.output_reserve_tokens };
  if (estimatedInputTokens + model.context_overhead_tokens + output.outputReserveTokens > model.context_limit_tokens) {
    refusal("professional_context_budget_exceeded", 413);
  }
  let validate: ReturnType<Ajv["compile"]>;
  try {
    validate = new Ajv({ strict: false, validateFormats: false }).compile(request.response_schema);
  } catch {
    refusal("professional_invalid_response_schema");
  }
  if (request.expected_selection && (request.expected_selection.instance_id !== selection.instanceId ||
      request.expected_selection.effort !== (selection.effort ?? null) ||
      request.expected_selection.variant !== (selection.variant ?? null)))
    refusal("professional_selection_changed", 409);
  const record: ProfessionalTaskRecord = {
    taskId: request.task_id, digest: professionalDigest(request), role: request.role,
    ...(marketSnapshotId ? { marketSnapshotId } : {}),
    ...(omittedStaleLiquidation ? { omittedStaleLiquidation } : {}),
    complexity: request.complexity, selection, state: "running", executionMode: model.execution_mode ?? "bot_turn",
    ...(request.business_ref ? { businessRef: request.business_ref } : {}),
    ...(request.scope ? { scope: request.scope } : {}),
    ...(request.research_input ? { researchInput: request.research_input } : {}),
    budget: { inputBytes, estimatedInputTokens, contextLimitTokens: model.context_limit_tokens,
      contextOverheadTokens: model.context_overhead_tokens, ...output },
  };
  return { prompt, record, messages, validateReply(text: string): JsonValue {
    let value: JsonValue;
    try { value = JSON.parse(text); } catch { return refusal("professional_invalid_json", 502); }
    if (!validate(value)) refusal("professional_schema_mismatch", 502);
    return value;
  } };
}

const taskNames: Record<ProfessionalRequest["role"], string> = {
  analysis: "市场分析", decision: "交易判断", news: "新闻分析", reflection: "复盘", approval: "策略评审", research: "因子策略研究",
};

export function professionalTitle(request: ProfessionalRequest): string {
  return [taskNames[request.role], request.scope?.instrument_id, request.scope?.market_type === "US_EQUITY" ? "美股代币" : ""].filter(Boolean).join(" · ");
}

/** Chat shows a short business projection. The verified JSON remains available through the original receipt. */
export function professionalSummary(record: ProfessionalTaskRecord): string {
  const name = taskNames[record.role];
  if (record.error === "professional_usage_limit") {
    const reset = record.timing?.limitResetsAt;
    const expected = reset ? "，预计 " + new Date(reset).toLocaleString("zh-CN", {
      timeZone: "Asia/Singapore", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
    }) + "（UTC+8）恢复" : "";
    return name + "未完成 · 模型额度已用尽" + expected + "。只处理新任务，不补跑本次判断。";
  }
  if (record.error === "professional_execution_unconfirmed") return name + "结果未确认 · 执行已中断，未重新派发。";
  if (record.error === "professional_native_route_timeout") return name + "未完成 · 模型服务路由连接超时，未取得判断。";
  if (record.error === "professional_deadline_exceeded") return name + "未完成 · 已超过本轮截止时间，不采用迟到结果。";
  if (record.error === "professional_native_timeout") return name + "未完成 · 模型调用超时，未取得有效结果。";
  if (record.error) return name + "未完成 · " + (record.errorDetail || record.error);
  const fields: Record<string, string> = { summary: "", lesson: "经验", conclusion: "结论", finding: "发现", rationale: "依据", reason: "原因",
    thesis: "判断", plan_action: "动作", decision: "决策", risk_outlook: "风险展望", counter_evidence: "反证",
    proposed_research: "后续研究", invalidation: "失效条件", wait_conditions: "等待条件", review: "评审" };
  const lines = new Set<string>();
  const collect = (value: unknown, depth = 0): void => {
    if (depth > 3 || !value || typeof value !== "object" || Array.isArray(value)) return;
    const row = value as Record<string, unknown>;
    for (const [key, label] of Object.entries(fields)) {
      const item = row[key];
      const result = typeof item === "string" ? item.trim() : Array.isArray(item) ? item.filter(v => typeof v === "string").slice(0, 5).join("、") : "";
      if (result) lines.add(label ? label + " · " + result : result);
      else if (item) collect(item, depth + 1);
    }
    for (const key of ["digest", "reflection", "analysis", "intent", "report", "macro"]) collect(row[key], depth + 1);
    for (const [key, label] of [["classifications", "条新闻分类"], ["events", "个主题事件"], ["factors", "项因子"]] as const) {
      const items = row[key];
      if (Array.isArray(items) && items.length) lines.add(String(items.length) + " " + label);
    }
  };
  collect(record.result);
  return [...lines].join("\n\n").slice(0, 4000) || name + "已完成，详细结果请查看对应业务记录。";
}

export function professionalReceipt(record: ProfessionalTaskRecord, threadId: string, state: string = record.state) {
  return {
    protocol: PROFESSIONAL_TASK_PROTOCOL, task_id: record.taskId, thread: threadId,
    ...(record.timing ? { timing: record.timing } : {}),
    ...(record.omittedStaleLiquidation ? { omitted_stale_liquidation: true } : {}),
    role: record.role, complexity: record.complexity, state,
    ...(record.businessRef ? { business_ref: record.businessRef } : {}),
    ...(record.scope ? { scope: record.scope } : {}),
    ...(record.researchInput ? { research_input: record.researchInput, execution_plan: JSON.parse(JSON.stringify(record.executionPlan ?? null)) as JsonValue } : {}),
    selected_model: record.selection.model, selected_instance_id: record.selection.instanceId,
    selected_effort: record.selection.effort ?? null, selected_variant: record.selection.variant ?? null,
    routed_model: record.routedModel ?? null,
    actual_model: record.actualModel ?? null,
    model_identity_status: record.actualModel ? "provider_reported" : "configured_selection",
    execution_mode: record.executionMode ?? "bot_turn",
    finish_reason: record.finishReason ?? null,
    usage: record.terminalUsage ? {
      input_tokens: record.terminalUsage.input, output_tokens: record.terminalUsage.output,
      ...(record.terminalUsage.cachedInput === undefined ? {} : { cached_input_tokens: record.terminalUsage.cachedInput }),
    } : null,
    usage_scope: record.terminalUsage ? record.usageScope ?? "provider_reported_terminal_turn" : "unknown",
    provider_turn_count: record.providerTurnCount ?? null,
    budget: { input_bytes: record.budget.inputBytes, estimated_input_tokens: record.budget.estimatedInputTokens,
      estimate_method: "utf8_bytes_upper_estimate", context_limit_tokens: record.budget.contextLimitTokens,
      context_overhead_tokens: record.budget.contextOverheadTokens, output_reserve_tokens: record.budget.outputReserveTokens,
      ...(record.budget.historySamples !== undefined ? { output_history_samples: record.budget.historySamples,
        requested_output_tokens: record.budget.requestedOutputTokens } : {}),
      provider_output_limit_enforced: false, provider_native_schema: false,
      provider_native_schema_requested: record.executionMode === "direct" || record.executionMode === "native",
      provider_output_limit_requested: record.executionMode === "direct" },
    ...(record.state === "completed" ? { result: record.result ?? null } : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(record.errorDetail ? { error_detail: record.errorDetail } : {}),
  };
}
