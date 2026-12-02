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
    jobs: Array<{
      id: string;
      symbol: string | null;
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
  metrics: { net_return: number; net_pnl: number; max_drawdown: number; trade_count: number; fees: number; funding: number } | null;
  gate_reasons: string[] | null;
  replay_hash: string | null;
  funding_status: string | null;
  steps: Array<{ id: string; seq: number; step_type: string; status: string; error_code: string | null }>;
  experiments: Array<{ id: string; state: string; strategy_version_id: string | null; error_code: string | null;
    code_sha256: string; dataset_sha256: string }>;
  candidates: Array<{ strategy_version_id: string | null; evaluation_id: string | null;
    status: string | null; state: string | null }>;
}
