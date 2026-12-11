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

export interface ProfessionalInferenceInput {
  model: string;
  messages: ProfessionalRequest["messages"];
  responseSchema: ProfessionalRequest["response_schema"];
  outputReserveTokens: number;
  outputTokenParameter: "max_tokens" | "max_completion_tokens";
  reasoningEffort?: string;
}

export interface ProfessionalInferenceResult {
  text: string;
  actualModel?: string;
  finishReason?: string;
  usage?: { input: number; output: number; cachedInput?: number };
  usageScope?: "provider_reported_request" | "provider_reported_terminal_turn";
  providerTurnCount?: number;
  error?: string;
}

export interface ProfessionalTaskRecord {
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
  };
  error?: string;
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
    literal.replace(/[<\[\u007f-\u009f\u00ad\u034f\u061c\u115f\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\u3164\ufeff\ufe00-\ufe0f［【〔〖〘〚⟦⁅⦋]/g,
      ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")).replace(/[\u{e0000}-\u{e007f}]/gu,
      ch => ch.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join("")));
}

export function prepareProfessionalTask(request: ProfessionalRequest, binding: ProfessionalBindings[string] | undefined) {
  if (!binding || binding.role !== request.role) refusal("professional_role_not_bound", 403);
  if ((binding.market_type ?? "CRYPTO") !== (request.scope?.market_type ?? "CRYPTO")) {
    refusal("professional_market_mismatch", 403);
  }
  const model = binding[request.complexity];
  if (request.expected_model !== model.model) refusal("professional_model_mismatch", 409);
  if (request.output_reserve_tokens > model.max_output_tokens) refusal("professional_output_reserve_exceeded");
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
    promptJson(request),
  ].join("\n");
  const inputBytes = Buffer.byteLength(prompt, "utf8");
  // Byte count is a conservative estimate for caller-supplied text, not a provider tokenizer.
  // The operator's explicit overhead reserve covers the host's own context.
  const estimatedInputTokens = inputBytes;
  if (estimatedInputTokens + model.context_overhead_tokens + request.output_reserve_tokens > model.context_limit_tokens) {
    refusal("professional_context_budget_exceeded", 413);
  }
  let validate: ReturnType<Ajv["compile"]>;
  try {
    validate = new Ajv({ strict: false, validateFormats: false }).compile(request.response_schema);
  } catch {
    refusal("professional_invalid_response_schema");
  }
  const selection = professionalModelSelection(model);
  if (request.expected_selection && (request.expected_selection.instance_id !== selection.instanceId ||
      request.expected_selection.effort !== (selection.effort ?? null) ||
      request.expected_selection.variant !== (selection.variant ?? null)))
    refusal("professional_selection_changed", 409);
  const record: ProfessionalTaskRecord = {
    taskId: request.task_id, digest: professionalDigest(request), role: request.role,
    complexity: request.complexity, selection, state: "running", executionMode: model.execution_mode ?? "bot_turn",
    ...(request.business_ref ? { businessRef: request.business_ref } : {}),
    ...(request.scope ? { scope: request.scope } : {}),
    ...(request.research_input ? { researchInput: request.research_input } : {}),
    budget: { inputBytes, estimatedInputTokens, contextLimitTokens: model.context_limit_tokens,
      contextOverheadTokens: model.context_overhead_tokens, outputReserveTokens: request.output_reserve_tokens },
  };
  return { prompt, record, validateReply(text: string): JsonValue {
    let value: JsonValue;
    try { value = JSON.parse(text); } catch { return refusal("professional_invalid_json", 502); }
    if (!validate(value)) refusal("professional_schema_mismatch", 502);
    return value;
  } };
}

export function professionalReceipt(record: ProfessionalTaskRecord, threadId: string, state: string = record.state) {
  return {
    protocol: PROFESSIONAL_TASK_PROTOCOL, task_id: record.taskId, thread: threadId,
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
      provider_output_limit_enforced: false, provider_native_schema: false,
      provider_native_schema_requested: record.executionMode === "direct" || record.executionMode === "native",
      provider_output_limit_requested: false },
    ...(record.state === "completed" ? { result: record.result ?? null } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}
