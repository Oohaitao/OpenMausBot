import { z } from "zod";
import { modelAllowed } from "./agency/model-policy.ts";
import { CLI_PLATFORMS, CLI_DIFFICULTIES, CLI_ENGINES, CLI_TASK_TYPES, cliEngineForDriver, type CliDifficulty, type CliEngine, type CliExecutionConfig } from "../shared/agent-cli-config.ts";
import { offeredEffortLevels } from "../shared/wire.ts";
import { listWorkflowSkills, findWorkflowSkill } from "./skill-burger/store.ts";
import { librarySkillOptOuts } from "./skill-library.ts";
import type { RunHistory } from "./skill-burger/history.ts";
import type { ModelSelection, ProviderInstance, ProviderSnapshot } from "./contracts.ts";

// Facts supplied by the business caller or Agent's planning step, not keyword guesses from the prompt.
export const executionIntentSchema = z.strictObject({
  taskType: z.enum(CLI_TASK_TYPES).optional(),
  difficulty: z.enum(CLI_DIFFICULTIES).optional(),
  scope: z.enum(["small", "multiple_files", "cross_module"]).optional(),
  novelMethod: z.boolean().optional(),
  independentReview: z.boolean().optional(),
  needsJudgment: z.boolean().optional(),
  needsCode: z.boolean().optional(),
  capability: z.strictObject({ name: z.string().min(1), version: z.string().min(1), inputsComplete: z.boolean(), needsJudgment: z.boolean().optional() }).optional(),
  failure: z.enum(["missing_data", "configuration", "service", "network", "quota", "login", "code_defect", "method_insufficient"]).optional(),
  engine: z.enum(CLI_ENGINES).optional(),
});
export type ExecutionIntent = z.infer<typeof executionIntentSchema>;
export type ExecutionLevel = "L0" | "L1" | "L2" | "L3";
type Engine = Pick<ProviderInstance, "instanceId" | "driverKind" | "enabled" | "models" | "modelsUnconfirmed" | "modelsUnreadable" | "adapter">;
export type ExecutionPlan = {
  level: ExecutionLevel;
  difficulty: CliDifficulty;
  reason: string;
  agentSelection: ModelSelection;
  selection?: ModelSelection;
  engine?: CliEngine;
  preferredEngine?: CliEngine;
  fallbackFrom?: CliEngine;
  allowFallback?: boolean;
  fallbackSelection?: ModelSelection;
  revisionOf?: string;
  escalationUsed?: boolean;
  escalatedFrom?: CliDifficulty;
  capability?: { name: string; version: string };
  blocked?: string;
};

export function executionDifficulty(intent: ExecutionIntent): CliDifficulty {
  if (intent.difficulty) return intent.difficulty;
  if (intent.scope === "cross_module" || intent.novelMethod || intent.independentReview || intent.failure === "method_insufficient") return "complex";
  if (intent.scope === "multiple_files") return "medium";
  return "normal";
}

type RouterDeps = {
  config: CliExecutionConfig;
  instance(id: string): Engine | null | undefined;
  snapshot(id: string): ProviderSnapshot | undefined;
  unavailable?(selection: ModelSelection): string | undefined;
  /** Check the actual existing capability/validation record, never a model's claim of validation. */
  verifiedCapability?(capability: NonNullable<ExecutionIntent["capability"]>): boolean;
};

function cliUnavailable(engine: CliEngine, selection: ModelSelection | null, deps: RouterDeps): string | undefined {
  if (!selection) return "cli_tier_not_configured";
  if (!modelAllowed(selection.model)) return "forbidden_model";
  const instance = deps.instance(selection.instanceId);
  if (!instance?.enabled || cliEngineForDriver(instance.driverKind) !== engine) return "cli_instance_unavailable";
  if (instance.modelsUnconfirmed || instance.modelsUnreadable) return "cli_catalog_unconfirmed";
  const model = instance.models.options.find(m => m.id === selection.model);
  if (!model || model.orgBlocked || model.needsCliUpdate) return "cli_model_unavailable";
  if (selection.variant !== undefined && !model.variants?.some(v => v.id === selection.variant)) return "cli_variant_unavailable";
  if (selection.effort !== undefined && !offeredEffortLevels(instance, selection.model).includes(selection.effort)) return "cli_effort_unavailable";
  const snapshot = deps.snapshot(selection.instanceId);
  if (!snapshot || snapshot.unverified || snapshot.busy) return "cli_status_unknown";
  if (snapshot.state !== "available" || snapshot.authenticated === false || snapshot.installing) return "cli_account_unavailable";
  if (CLI_PLATFORMS[engine].requireNativeProbe && snapshot.nativeCli !== true) return "cli_native_runtime_required";
  return deps.unavailable?.(selection);
}

export function resolveExecutionPlan(agentSelection: ModelSelection, intent: ExecutionIntent, deps: RouterDeps): ExecutionPlan {
  const difficulty = executionDifficulty(intent);
  const base = { agentSelection: structuredClone(agentSelection), difficulty };
  if (intent.failure && !["code_defect", "method_insufficient"].includes(intent.failure)) {
    return { ...base, level: "L1", reason: "resolve_operational_blocker", blocked: intent.failure };
  }
  const reusable = intent.capability && deps.verifiedCapability?.(intent.capability) === true ? intent.capability : undefined;
  const code = intent.needsCode === true || intent.engine !== undefined;
  if (!code && !intent.independentReview && reusable?.inputsComplete && !intent.needsJudgment && !reusable.needsJudgment) {
    return { ...base, level: "L0", reason: "verified_capability_reuse", capability: { name: reusable.name, version: reusable.version } };
  }
  if (!code) {
    if (!modelAllowed(agentSelection.model)) return { ...base, level: "L1", reason: "agent_judgment", blocked: "forbidden_model" };
    return { ...base, level: "L1", reason: reusable ? "select_capability_parameters" : "agent_judgment", selection: structuredClone(agentSelection),
      ...(reusable ? { capability: { name: reusable.name, version: reusable.version } } : {}) };
  }
  const level = intent.independentReview ? "L3" : "L2";
  const preferred = intent.engine ?? deps.config.defaultEngine;
  if (!preferred) return { ...base, level, reason: "explicit_cli_required", blocked: "cli_engine_not_selected" };
  const reason = intent.independentReview ? "independent_review" : "explicit_execution";
  const selected = deps.config.engines[preferred]?.[difficulty] ?? null;
  const problem = cliUnavailable(preferred, selected, deps);
  if (problem || !selected) return { ...base, level, reason, preferredEngine: preferred, blocked: problem ?? "cli_tier_not_configured" };
  return { ...base, level, reason, preferredEngine: preferred, engine: preferred, selection: structuredClone(selected) };
}

/** Correct a confirmed source defect using the prior attempt's identity.
 * At most one automatic tier upgrade per revision chain; all resources come from saved configuration. */
export function resolveResearchRevision(previous: ExecutionPlan, previousTask: string, deps: RouterDeps): ExecutionPlan {
  const engine = previous.engine;
  const base: ExecutionPlan = { level: "L2", agentSelection: structuredClone(previous.agentSelection),
    difficulty: previous.difficulty, reason: "research_source_revision", revisionOf: previousTask,
    escalationUsed: previous.escalationUsed === true, preferredEngine: engine };
  if (!engine || !previous.selection) return { ...base, blocked: "cli_previous_selection_unavailable" };
  const sameSelection = (selection: ModelSelection) => selection.instanceId === previous.selection!.instanceId &&
    selection.model === previous.selection!.model && selection.effort === previous.selection!.effort && selection.variant === previous.selection!.variant;
  const select = (difficulty: CliDifficulty, upgrade: boolean): ExecutionPlan | undefined => {
    const selection = deps.config.engines[engine]?.[difficulty];
    if (!selection || cliUnavailable(engine, selection, deps) || (upgrade && sameSelection(selection))) return undefined;
    return { ...base, difficulty, engine, selection: structuredClone(selection),
      ...(upgrade ? { reason: "confirmed_source_defect_escalation", escalatedFrom: previous.difficulty, escalationUsed: true } : {}) };
  };
  if (deps.config.escalation && !base.escalationUsed) {
    for (const difficulty of CLI_DIFFICULTIES.slice(CLI_DIFFICULTIES.indexOf(previous.difficulty) + 1)) {
      const next = select(difficulty, true);
      if (next) return next;
    }
  }
  return select(previous.difficulty, false) ??
    { ...base, blocked: cliUnavailable(engine, deps.config.engines[engine]?.[previous.difficulty] ?? null, deps) ?? "cli_revision_resource_unavailable" };
}

/** A saved instruction alone is not evidence. Require a current, enabled, deterministic workflow
 * and a successful execution of its exact content revision in the same Agent's existing history. */
export function deterministicWorkflow(workflow: import("../shared/skill-burger/format.ts").Workflow): boolean {
  return !workflow.steps.some(step => step.kind === "ai" || step.kind === "delegate" || step.kind === "computer" ||
    step.where === "yourComputer" || (step.kind === "decide" && (!step.rules?.length || !step.otherwise)) ||
    (step.check && (step.check === true || !step.check.rule)));
}

export function verifiedWorkflowCapability(botId: string, capability: NonNullable<ExecutionIntent["capability"]>, history: Pick<RunHistory, "list">, root?: string): boolean {
  if (librarySkillOptOuts(botId).has(capability.name)) return false;
  const listed = listWorkflowSkills(root).find(skill => skill.name === capability.name && skill.sha256 === capability.version);
  const found = listed && findWorkflowSkill(botId, capability.name, root);
  if (!found || found.sha256 !== capability.version) return false;
  if (!deterministicWorkflow(found.workflow)) return false;
  const records = history.list(capability.name, new Set([botId]));
  const revision = records.find(run => run.revisedTo === capability.version);
  if (revision && !records.some(run => run.verifiedRevision === capability.version && run.sha256 === capability.version &&
    run.threadId !== revision.threadId && run.status === "ok" && run.at >= revision.at)) return false;
  const latest = records.find(run =>
    run.sha256 === capability.version && (run.status === "ok" || run.status === "failed"));
  // A real failure of the current revision suspends L0 eligibility until it succeeds again.
  // Cancellation and paused runs do not establish or invalidate a completed verification.
  return latest?.status === "ok" && latest.steps.length === found.workflow.steps.length &&
    latest.steps.some(step=>step.state==="done") &&
    latest.steps.every((step,index) => step.id === found.workflow.steps[index]?.id &&
      ["done", "skipped", "not_taken"].includes(step.state));
}
