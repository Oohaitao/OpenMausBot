export interface QuantClassicBinding {
  id: number;
  name: string;
  program_id: number;
  exchange: string | null;
  scheduled_trigger_enabled: boolean;
  trigger_interval: number | null;
  signal_pool_ids: number[];
}

export interface QuantClassicBacktestSummary {
  id: number;
  binding_id: number;
  start_time: string | null;
  end_time: string | null;
  status: string;
  error_message: string | null;
  exchange: string;
  initial_balance: number;
  final_equity: number | null;
  total_pnl: number | null;
  total_pnl_percent: number | null;
  max_drawdown: number | null;
  max_drawdown_percent: number | null;
  total_triggers: number | null;
  total_trades: number | null;
  winning_trades: number | null;
  losing_trades: number | null;
  win_rate: number | null;
  profit_factor: number | null;
  sharpe_ratio: number | null;
  created_at: string | null;
  completed_at: string | null;
  execution_time_ms: number | null;
  evidence_kind: "CLASSIC_PROGRAM_REPLAY";
  out_of_sample: false;
}

export interface QuantClassicTriggerLog {
  id: number;
  trigger_index: number;
  trigger_type: string;
  trigger_time: string | null;
  symbol: string | null;
  decision_action: string | null;
  decision_side: string | null;
  decision_size: number | null;
  decision_reason: string | null;
  realized_pnl: number | null;
  equity_after: number | null;
  execution_error: string | null;
}

export interface QuantClassicBacktestDetail {
  state: "AVAILABLE";
  item: QuantClassicBacktestSummary & {
    config: Record<string, unknown> | null;
    equity_curve: Array<{ timestamp: number; equity: number; balance: number; trigger_type: string }> | null;
  };
  items: QuantClassicTriggerLog[];
  total: number;
}
