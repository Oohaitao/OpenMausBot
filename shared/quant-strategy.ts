export interface QuantStrategyTemplate {
  code: string;
  name: string;
  family: string;
  source_type: "builtin_template";
  status: "RESEARCH_ONLY";
}

export interface QuantStrategyVersion {
  id: string;
  template_id: string;
  version: number;
  definition: { name: string; family: string; [key: string]: unknown };
  definition_hash: string;
  state: string;
  evaluation_id: string | null;
  created_at: string;
  approved_at: string | null;
}

export type QuantStrategyDraftResult =
  | { state: "SAVED"; item: QuantStrategyVersion }
  | { state: "UNAVAILABLE"; reason: string; issues?: Array<{ field: string; message: string }> };

export interface QuantStrategyInitialization {
  id: string;
  status: string;
  native: boolean | null;
  target_template_count: number;
  completed_template_count: number;
  configuration_revision: string;
  failure_code: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface QuantStrategyInitializationDetail extends QuantStrategyInitialization {
  batches: Array<{
    id: string;
    batch_number: number;
    status: string;
    requested_count: number;
    completed_count: number;
    metrics?: { accepted?: unknown[]; rejected?: unknown[]; not_counted_over_target?: unknown[]; job_state?: string | null; error_code?: string | null } | null;
    jobs: Array<{
      id: string;
      symbol: string | null;
      research_mode?: string | null;
      state: string;
      phase: string | null;
      conclusion: string | null;
      error_code: string | null;
    }>;
  }>;
}

export interface QuantStrategyResearchJob {
  id: string;
  kind: string;
  research_mode?: string | null;
  state: string;
  symbol: string | null;
  market_source: string | null;
  phase: string | null;
  conclusion: string | null;
  error_code: string | null;
  created_at: string;
  native: boolean | null;
}

export interface QuantStrategyResearchDetail extends QuantStrategyResearchJob {
  next_action?: string | null;
  reflection?: { question: string; counter_evidence?: string[]; event_id: string; training_cutoff: number;
    source_hash: string; experiment_key: string; next?: string; independent_validation?: boolean;
    holdout?: { end?: number; state: string; job_id?: string; reason?: string } | null;
    evidence: { job_id: string; evaluation_id: string; window: [number, number]; state: string; strategy_version_id: string }[] } | null;
  training_comparisons?: Array<{ combination_id: string; kind: string | null; state: string | null;
    gate_state: string | null; error_code: string | null; math_evidence?: QuantStrategyResearchDetail["math_evidence"] }>;
  research_quality?: { scope: string; attempted: number; completed: number; failed: number; multiple_testing_adjusted: boolean;
    independent_oos: boolean; limitations: string[]; comparable_pairs: Array<{kind:string;left:string;right:string;
      change:{factor:string;period:string;field?:string;left_value?:number;right_value?:number};left_events:number|null;right_events:number|null; observed_net_return_delta?:number|null;observed_expectancy_delta?:number|null;evidence_refs?:Array<string|null>}> } | null;
  bot_origin?: {bot_id:string;thread_id:string}|null;
  metrics: { net_return: number; net_pnl: number; max_drawdown: number; trade_count: number; fees: number; funding: number } | null;
  math_evidence?: {
    qualified?: boolean | null; qualification_blockers?: string[]; evaluator_version?: string | null;
    validation_plan_hash?: string | null;
    causal_coverage?: { decision_count: number; late_closes: number;
      required_factors: Array<{ name: string; period: string; missing_decisions: number }> } | null;
    independent_oos?: boolean; period?: string; psr?: number | null; dsr?: number | null; mintrl?: number | null;
    observations?: number; reason?: string | null; trials?: number; effective_trials?: number; dsr_reason?: string | null;
    costs?: { funding_available: boolean; funding_applied: boolean; fee_applied: boolean; slippage_applied: boolean } | null;
    funding_evidence?: string; funding_basis?: string; funding_valuation?: string;
    cost_model_hash?: string; cost_basis?: string;
    cash_flow?: { currency?: string; fees?: number; funding?: number; slippage_cost?: number; gross_pnl?: number;
      net_pnl?: number; initial_equity?: number; ending_equity?: number };
    metrics?: { trade_count?: number; net_return?: number; max_drawdown?: number };
    funding_checks: Record<string, number>; dataset_hash?: string; strategy_hash?: string; source?: string; symbol?: string;
    library?: string; window?: number[];
  } | null;
  gate_reasons: string[] | null;
  replay_hash: string | null;
  out_of_sample?: boolean | null;
  validation_independence?: { independent: boolean; selection_consumed?: boolean; prior_exposure_ids?: string[]; exposure_count?: number; exposure_id?: string; state?: string } | null;
  funding_status: string | null;
  revision_parent_job_id?: string | null;
  review_research?: { state: string; validation_jobs?: Record<string,string>; review_ids?: string[];
    outcomes?: Record<string,{ state: string; review_id?: string; reasons?: string[] }>; rejected?: unknown[] } | null;
  resume?: { available: boolean; reason: string | null; remaining_runtime_seconds?: number } | null;
  usage?: { calls: number; budget_tokens_charged: number; unconfirmed: boolean } | null;
  token_budget?: number | null;
  research_efficiency?: { completed_experiments: number; executed_capabilities: number; accounted_tokens: number | null;
    usage_confirmed: boolean; tokens_per_completed_experiment: number | null; tokens_per_executed_capability: number | null };
  dataset_hash?: string | null;
  classic_backtest?: {
    evidence_kind: string;
    out_of_sample: false;
    run_id: number;
    final_equity: number;
    total_pnl: number;
    total_pnl_percent: number;
    max_drawdown_percent: number;
    total_triggers: number;
    total_trades: number;
    win_rate: number;
    decision_errors: number;
  } | null;
  steps: Array<{ id: string; seq: number; step_type: string; status: string; error_code: string | null;
    task_id?: string | null; selected_model?: string | null; experiment_id?: string | null; charged_tokens?: string | null }>;
  experiments: Array<{ id: string; state: string; strategy_version_id: string | null; error_code: string | null;
    code_sha256: string; dataset_sha256: string; parent_experiment_id?: string | null;
    capability_id?: string | null; capability_version?: string | null; execution_level?: string | null; source_mode?: string | null;
    source_experiment_id?: string | null; source_execution?: { engine?: string | null; difficulty?: string | null;
      selected_model?: string | null; actual_model?: string | null; effort?: string | null;
      charged_tokens?: number | null; usage_accounting?: string | null } | null }>;
  candidates: Array<{ math_evidence?: QuantStrategyResearchDetail["math_evidence"]; strategy_version_id: string | null; evaluation_id: string | null;
    status: string | null; state: string | null }>;
}

export interface QuantPythonExperiment {
  id: string;
  job_id: string;
  state: string;
  created_at: string;
  wall_seconds: number | null;
  error_code: string | null;
  job_state: string;
  symbol: string | null;
  title: string | null;
  description: string | null;
}

export interface QuantPythonHistory {
  items: QuantPythonExperiment[];
  total: number;
  counts: Record<"ALL" | "RUNNING" | "COMPLETED" | "FAILED", number>;
  next_offset: number | null;
  pending_research_count: number;
}

export interface QuantPythonDetail {
  id: string;
  job_id: string;
  state: string;
  parent_experiment_id: string | null;
  code_sha256: string;
  dataset_sha256: string;
  python_runtime_hash: string;
  error_code: string | null;
  wall_seconds: number | null;
  exit_code: number | null;
  result_summary_json: Record<string, unknown>;
  context: Record<string, unknown>;
  previews: Record<string, string | null>;
  artifact_manifest_json: { artifacts?: Array<{ name: string; sha256: string; bytes: number }>; capability?: {capability_id?: string; schema_version: string; market_type: string; input_signature: string} };
}
