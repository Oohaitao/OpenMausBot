import type { QuantSource, QuantMarketType, QuantInstrumentType } from "./quant-market.ts";

type Money = string | number | null;
export type SnapshotAvailability = "available" | "not_configured" | "unavailable";
export type PortfolioSource = QuantSource | "ledger";
export type PositionCoverage = Partial<Record<QuantSource, "available" | "partial" | "not_configured" | "unavailable">>;

export interface TradingPosition {
  market_type?: QuantMarketType;
  instrument_id?: string;
  instrument_type?: QuantInstrumentType;
  id: number | string;
  symbol: string;
  side: "long" | "short";
  source: QuantSource | null;
  basis: "historical_snapshot" | "account_ledger" | "exchange_observation";
  quantity: Money;
  entry_price: Money;
  mark_price?: Money;
  liquidation_price?: Money;
  unrealized_pnl?: Money;
  observed_at: string | null;
}

export interface TradingEquity {
  observed_at: string;
  equity: Money;
  available_balance: Money;
  used_margin?: Money;
  maintenance_margin?: Money;
  position_value?: Money;
  unrealized_pnl?: Money;
}

export interface TradingOrder {
  market_type?: QuantMarketType;
  instrument_id?: string;
  instrument_type?: QuantInstrumentType;
  id: number;
  order_no: string;
  symbol: string;
  side: string;
  order_type: string;
  price: Money;
  quantity: Money;
  filled_quantity: Money;
  state: string;
  observed_at: string | null;
}

export interface ObservedTradingOrder {
  market_type?: QuantMarketType;
  instrument_id?: string;
  instrument_type?: QuantInstrumentType;
  id: string;
  order_id: string;
  source: QuantSource;
  symbol: string;
  side: string;
  order_type: string;
  quantity: Money;
  price: Money;
  trigger_price: Money;
  reduce_only: boolean;
  observed_at: string | null;
}

export interface TradingFill {
  market_type?: QuantMarketType;
  instrument_id?: string;
  instrument_type?: QuantInstrumentType;
  id: number;
  order_id: number | string | null;
  symbol: string;
  side: string;
  price: Money;
  quantity: Money;
  fee: Money;
  observed_at: string | null;
}

interface TraderAccount {
  market_type?: QuantMarketType;
  id: number;
  engine_type: string;
  execution_mode: string;
  is_active: boolean;
  auto_trading_enabled: boolean;
}

export interface TradingOverview {
  items:Array<TraderAccount & {name:string;show_on_dashboard:boolean;
    equity:Record<PortfolioSource,TradingEquity|null>}>;
  hyperliquid_equity:SnapshotAvailability;
}

export interface TradingRun {
  run_id:string;agent_key:string;status:string;started_at:string|null;finished_at:string|null;
  latency_ms?:number|null;error_code?:string|null;actual_model?:string|null;task_id?:string|null;
  result?:unknown;
}

export interface TradingPortfolio {
  account: TraderAccount & { initial_capital: Money; current_cash: Money; frozen_cash: Money };
  equity_history: Record<PortfolioSource, TradingEquity[]>;
  venue_balances?:Partial<Record<QuantSource,{status:SnapshotAvailability;observation:TradingConnectionObservation|null}>>;
  decisions?:TradingRun[];
  hyperliquid_equity: SnapshotAvailability;
  positions: TradingPosition[];
  position_coverage: PositionCoverage;
  orders: TradingOrder[];
  open_orders: Record<QuantSource, { status: NonNullable<PositionCoverage[QuantSource]>; items: ObservedTradingOrder[] }>;
  fills: TradingFill[];
  exchange_fills: { status: SnapshotAvailability; items: TradingFill[] };
}

export interface TradingBinding {
  id: string;
  exchange: QuantSource;
  environment: string;
  engine_type: string;
  write_enabled: boolean;
  status: string;
  verified_at: string;
}

export interface TradingConnection {
  id: number;
  name: string;
  exchange: QuantSource;
  environment: string;
  is_active: boolean;
  max_leverage: number;
  default_leverage: number;
  public_address: string | null;
  master_wallet_address: string | null;
  bound_traders: { id: number; name: string; role: string; market_type?: QuantMarketType }[];
}

export interface TradingConnectionObservation {
  equity: Money;
  available_balance: Money;
  used_margin: Money;
  balance_currency?: string;
  balance_scope?: string | null;
  budget_complete?: boolean;
  venue_capable: boolean;
  probe_status?: "ok" | "failed";
  probe_error?: string | null;
  observed_at: string;
}

export interface TradingTrader {
  account: TraderAccount & { max_leverage: number | null; default_leverage: number | null; show_on_dashboard: boolean };
  worker_heartbeat_at: number | null;
  runs?:TradingRun[];
  signal_pools?:Array<{id:number;pool_name:string;exchange:QuantSource;enabled:boolean}>;
  legacy_profiles?:Array<{key:string;value:unknown}>;
  cycles: {
    id: string; symbol: string | null; occurred_at: number; event_type: string; status: string | null;
    reason: string | null; market_source: QuantSource | null; risk_approved?: boolean | null;
  }[];
  classic_strategy: {
    exchange: QuantSource; enabled: boolean; trigger_interval: number; price_threshold?:number; scheduled_trigger_enabled: boolean;
    signal_pool_id: number | null; signal_pool_ids: string | null; last_trigger_at: string | null;
  } | null;
  adaptive_settings: {
    revision: number; market_source: QuantSource | null; execution_exchange: QuantSource | null;
    auto_match: boolean | null; memory_enabled?: boolean | null; symbol_overrides?: Record<string,string>; symbols: string[] | null; effective_at: string;
    default_timeframe: string | null; execution_timeframe: string | null; max_wait_seconds: number | null;
    min_score: number | null; min_improvement: number | null; cooldown_seconds: number | null;
  } | null;
  agents: {
    id: number; agent_key: string; enabled: boolean; timeout_seconds: number; max_retries: number;
    memory_read_enabled?:boolean;memory_write_enabled?:boolean;
    memory_access?: { read:boolean; write:boolean; reason: 'unsupported' | 'role_off' | 'service_off' | 'account_off' | null };
    model_bindings: { model_key: string; display_name: string | null; enabled: boolean }[];
  }[];
  bindings: TradingBinding[];
  active_strategies: {
    id: string; symbol: string; market_source: QuantSource; strategy_name: string | null;
    revision: number; state: string | null;
  }[];
}

export interface LiveMandateLimits {
  symbols: string[]; max_trade_risk: number; max_daily_loss: number; max_drawdown: number;
  max_slippage: number; max_positions: number; max_orders_per_hour: number;
  max_consecutive_losses: number; cooldown_seconds: number;
}

export interface EquityRiskSettings {
  engine_type: string;
  risk_source?: QuantSource | null;
  limits: TradingRisk["limits"];
  saved_fields?: Partial<NonNullable<TradingRisk["limits"]>>;
  risk_error?: "ACCOUNT_RISK_NOT_CONFIGURED" | "ACCOUNT_RISK_INVALID";
  mandate: Pick<NonNullable<TradingRisk["mandate"]>, "exchange" | "revision" | "enabled" | "limits"> | null;
}

export interface TradingRisk {
  risk_error?: "ACCOUNT_RISK_NOT_CONFIGURED" | "ACCOUNT_RISK_INVALID";
  live_dispatch_enabled?: boolean;
  configured_symbols?: string[];
  execution_mode?: string;
  engine_type: string;
  risk_source?: QuantSource;
  runtime_policy?: {risk_tick_interval_seconds:number;risk_max_delay_seconds:number;risk_heartbeat_timeout_seconds:number;reconcile_interval_seconds:number;exchange_request_timeout_seconds:number;recovery_retry_limit:number;max_gross_exposure_ratio:number;max_margin_ratio:number;max_stop_risk_ratio:number;max_symbol_exposure_ratio:number;leverage_floor:number;leverage_cap:number} | null;
  native_live_observation?: { scope: string; current: boolean; checks_passed: boolean;
    blockers: string[]; completed_at: number; orders_authorized: false;
    protections?: unknown[]; account_risk?: unknown } | null;
  local_authorization?: { scope: string; local_blockers: string[]; authorized_symbols: string[];
    unresolved_orders: number; versions: { strategy_version_id: string; blockers: string[] }[];
    checked_at: string; orders_authorized: false; remaining_gates: string[] };
  review_snapshots: { snapshot_id: string; symbol: string; source: QuantSource; observed_at: string | null }[];
  limits: {
    min_leverage: number; max_leverage: number; stop_min: number; take_profit_min: number;
    margin_per_entry: number; margin_total: number; stop_risk: number;
  } | null;
  mandate: { enabled: boolean; revision: number; exchange: QuantSource; updated_at: string; limits?: LiveMandateLimits;
    identity_status: string | null; identity_write_enabled: boolean; identity_verified_at: string | null;
    max_positions: number | null; max_daily_loss_ratio: number | null; max_drawdown_ratio: number | null } | null;
  capital: { peak_equity: Money; day_start_equity: Money; last_equity: Money; consecutive_losses: number;
    cooldown_until: number; updated_at: string } | null;
  heartbeat: { reported_ready: boolean; completed_at: number; age_seconds: number; policy_hash: string } | null;
  admissions: { id: string; strategy_version_id?:string; revalidation_required?:boolean; revalidation_job?:{job_id?:string;state?:string;conclusion?:string;error_code?:string}|null; strategy_name: string; state: string; updated_at: string; reason: string | null;
    shadow_blockers: string[] | null; observed_seconds: number | null; last_observed_at: number | null;
    closed_trades: number | null; checked_at: number | null;
    shadow_gate_preview?: { state: string; shadow_required: boolean; shadow_gate_blockers: string[];
      closed_trades: number; realized_net_pnl: number; max_drawdown: number; max_drawdown_limit: number | null;
      checked_at: number; orders_authorized: false } }[];
  events: { id: string; symbol: string | null; event_type: string; occurred_at: number; reason: string | null;
    error_code: string | null }[];
  journals: { id: string; state: string; updated_at: string; symbol: string | null; position_action: string | null;
    client_order_id: string; order_id: string | null; filled_quantity: Money; stop_loss: Money; take_profit: Money;
    stop_order_id: string | null; take_profit_order_id: string | null; protection_status: string | null;
    ledger_status: string | null; fill_cost_status: string | null; reconcile_error: string | null;
    can_review_order: boolean;
    position_revision?: number; can_manage_protection?: boolean;
    native_receipt_status?: string | null; native_receipt_observed_at?: string | null;
    native_historical_binding_recorded?: boolean | null;
    native_order_assessment?: { suggested_state: string; blockers: string[] } | null;
    native_ledger_status?: string | null; native_funding_coverage?: string | null;
    observed_protection?: { stop_loss: boolean | null; take_profit: boolean | null;
      coverage: NonNullable<PositionCoverage[QuantSource]>; checked_at: number; fully_confirmed?: boolean;
      details?: Record<string,{ present: boolean | null; quantity_matches: boolean | null; trigger_matches: boolean | null; side_matches: boolean | null }> } }[];
  bindings: TradingBinding[];
}

export interface TradingRiskReview {
  snapshot_id: string; observed_at: string; episode_id: string; exchange: QuantSource;
  approved: boolean; reason: string; prior_approved: boolean | null; prior_reason: string | null;
  leverage: Money; target_portion: Money;
}

export interface TradingOrderReview {
  status: string; order_id: string | null; filled_quantity: Money; journal_state: string;
  assessment?: { suggested_state: string; blockers: string[]; authority: string };
  recorded_quantity: Money; quantity_differs: boolean | null; source: QuantSource; observed_at: string;
}

export interface FillShortfall { covered: number; total: number; filled_cost: number | null; bps: number | null; unit?: string | null }

export interface FillAttribution {
  shortfall?: FillShortfall;
  actions: Record<string, { cash_flow: string; fees: string; funding_paid: string; measured_slippage_cost: string }>;
  funding_paid: string;
  unallocated_funding_paid: string;
  slippage_measurement_status: "NO_FILLS" | "COMPLETE" | "REFERENCE_PRICE_MISSING";
  remaining_quantity: string;
  mark_price: Money;
  attributed_net_pnl: Money;
  ledger_net_pnl: Money;
  reconciliation_difference: Money;
  status: "RECONCILED" | "MARK_REQUIRED" | "MISMATCH";
}

export interface EquityRiskObservations {
  sources: Record<string, { observations: number; var95: number | null; es95: number | null }>;
  correlation: { pairs: Array<{ symbols: string[]; sample_count: number; correlation: number | null }> };
}

export interface TradingAttribution {
  risk_observations?: EquityRiskObservations;
  hyperliquid_equity: SnapshotAvailability;
  strategy_performance: {
    strategy_version_id: string; execution_mode: string; ledger_count: number; net_pnl: Money;
  }[];
  plan_events: {
    id: string; plan_id: string; event_type: string; occurred_at: number;
    old_state: string | null; new_state: string | null; reason: string | null; revision: string | null;
  }[];
  performance: Record<PortfolioSource, {
    change: Money; return_ratio: Money; max_drawdown_ratio: Money; observations: number; from: string; to: string;
    longest_observed_drawdown_seconds?: number | null;
    current_observed_drawdown_seconds?: number | null;
    performance_basis?: string;
    observed_drawdown_episode_count?: number;
    deepest_observed_drawdown?: { peak_at: string; trough_at: string; end_at: string; recovered: boolean; depth_ratio: Money; duration_seconds: number } | null;
    observed_hourly_distribution?: { sample_count: number; status: string; median_change?: number | null; sample_stddev?: number | null;
      worst_change?: number | null; best_change?: number | null; lower_tail_mean?: number | null; lower_tail_count?: number; lower_tail_status?: string; basis?: string };
  } | null>;
  decisions: {
    id: number; symbol: string | null; operation: string; executed: boolean; realized_pnl: Money;
    source: QuantSource | null; observed_at: string; order_id: number | null; exchange_order_id: string | null;
    tp_order_id: string | null; sl_order_id: string | null;
  }[];
  reflections: {
    id: string; trade_id: string; symbol: string; status: string; reflection_run_id: string | null;
    error_code: string | null; created_at: string; summary: string | null; reflection?:Record<string,unknown>|null;
  }[];
  plans: {
    id: string; symbol: string; state: string; execution_mode: string; revision: number;
    origin_strategy_version_id: string; created_at: string;
    remaining_quantity: Money; average_cost: Money; stop_loss: Money; take_profit: Money; expires_at: string | null;
    can_cancel: boolean;
    attribution: FillAttribution | null;
  }[];
  live_ledgers: {
    id: string; symbol: string | null; state: string; origin_strategy_version_id: string; updated_at: string;
    ledger_status: string | null; attribution: FillAttribution | null;
  }[];
}

/** Logical ledgers and known shared collateral, never a physical-wallet total. */
export interface QuantMarketRisk {
  market_type: QuantMarketType | null;
  as_of: number;
  status: "partial" | "unavailable";
  orders_authorized: false;
  physical_equity_usd: number | null;
  global_gross_exposure_usd: number | null;
  accounts: {
    account_id: number; name: string; market_type: QuantMarketType;
    execution_mode: string; ledger_currency: string | null;
    ledger_cash: Money; ledger_frozen_cash: Money; ledger_equity: Money;
    ledger_observed_at: number | null; ledger_stale: boolean; ledger_source?: 'PLAN_LEDGER';
    ledger_position_notional_usd: Money;
    pending_reserved_usd?: Money; ledger_blockers?: string[];
    unresolved_intents?: number; protection_to_check?: number;
    ledger_positions: {instrument_id: string | null; symbol: string; quantity: Money; gross_notional_usd: Money}[];
    shared_collateral: boolean; unverified_collateral: boolean; orders_authorized: false;
  }[];
  shared_collateral: {venue: string; account_ids: number[]; markets: QuantMarketType[]; shared_collateral: true; physical_equity_usd: null}[];
  unverified_collateral?: {account_id: number; venue: string}[];
  manual_orders?: "observe_only";
  reason?: string;
}

/** Read-only USD simulation ledger; never an exchange balance or order receipt. */
export interface QuantEquityShadowPortfolio {
  market_type: "US_EQUITY";
  execution_mode: "SHADOW";
  orders_authorized: false;
  physical_equity_usd: null;
  account: {id:number;name:string;execution_mode:"SHADOW";ledger_currency:"USD";initial_capital:Money;max_leverage:number;is_active:string};
  as_of: number;
  currency: "USD";
  status: "available" | "partial";
  blockers: string[];
  settings: {venue:QuantSource;matching_timeframe:string;auto_decision?:boolean}|null;
  limits: Record<string,number>|null;
  initial_capital: Money;
  cash: Money; frozen_cash: Money; equity: Money;
  observed_ledger_equity_usd:Money; observed_ledger_equity_complete:boolean;
  funding_accounting_as_of?:number|null;
  funding_pending?:{plan_id:string;instrument_id:string;funding_status:string|null;verified_through:number|null;
    evidence_as_of:number|null;missing_observations:number[]}[];
  verified_funding_snapshot?:{status:"available"|"unavailable";as_of:number|null;equity_usd:Money;orders_authorized:false;reason:string|null};
  position_margin_usd: Money; pending_reserved_usd: Money;
  realized_pnl_usd: Money; unrealized_pnl_usd: Money;
  positions: {plan_id:string;instrument_id:string;market_type:"US_EQUITY";instrument_type:QuantInstrumentType;
    underlying_id:string;quantity:Money;entry_price_usd:Money;mark_price_usd:Money;unrealized_pnl_usd:Money;
    margin_usd:Money;gross_notional_usd:Money;leverage:number;stop_loss:Money;take_profit:Money}[];
  reservations: {plan_id:string;instrument_id:string;market_type:"US_EQUITY";underlying_id:string;quantity:Money;
    reference_price:Money;stop_loss:Money;margin:Money;fee_reserve_usd:Money}[];
  orders: {id:string;instrument_id:string;market_type:"US_EQUITY";instrument_type:QuantInstrumentType;
    state:string;execution_mode:"SHADOW";strategy_version_id:string;revision:number;created_at:number|null;orders_authorized:false;
    next_bar_at:number|null;reconciliation_blocker:string|null;funding_status:string|null;funding_missing_observations:number[];
    funding_verified_through?:number|null; funding_evidence_as_of?:number|null;
    pending_protection?:{action:"MOVE_STOP"|"ADJUST_TAKE_PROFIT";stop_loss:number;take_profit:number|null;effective_from:number}|null;
    pending_position_action?:{action:"REDUCE"|"ADD";quantity:Money;at:number;id:string;decision?:Record<string,unknown>|null;expires_at?:number;protection?:{stop_loss:number;take_profit:number|null};reservation?:{quantity:Money;reference_price:Money;stop_loss:Money;margin:Money;fee_reserve_usd:Money}}|null}[];
  fills: {plan_id:string;instrument_id:string;market_type:"US_EQUITY";execution_mode:"SHADOW";currency:"USD";
    fill_id:string;action:string;quantity:Money;price:Money;fee:Money;at:number}[];
}

/** Actual read-only venue observations, separate from shadow-account equity. */
export interface QuantMarketCapitalObservation {
  as_of:number;
  scope:"VERIFIED_PHYSICAL_IDENTITIES";
  status:"partial"|"unavailable";
  physical_equity_usd:null;
  global_gross_exposure_usd:null;
  observed_physical_capital?:{status:"partial"|"unavailable";observed_collateral_adjusted_equity_usd:Money;
    observed_shared_token_balances?:{account_ids:number[];token:number;coin:string;mode:"UNIFIED"|"PORTFOLIO";total_usd:Money;held_usd:Money;fx_observed_at:number;observed_at:number}[];
    observed_standard_dex_equity_usd?:Money;
    observed_standard_dex_balances?:{account_ids:number[];dex:string;equity_usd:Money;margin_usd:Money;available_usd:Money;fx_observed_at:number;observed_at:number}[];
    valued_identity_scopes:number;unvalued_identity_scopes:number;observed_available_usd?:Money;observed_initial_margin_usd?:Money;available_identity_scopes?:number;coverage_complete:false;available_usd:null;orders_authorized:false};
  observed_equity_exposure:{
    status:"partial"|"unavailable";observed_gross_usd:Money;
    by_market?:{market_type:QuantMarketType;position_count:number;order_count:number;valued_positions:number;valued_orders:number;observed_gross_usd:Money;observed_limit_order_notional_usd:Money;observed_unrealized_pnl_by_currency?:Record<string,string>}[];
    by_underlying?:{underlying_id:string;position_count:number;order_count:number;valued_positions:number;valued_orders:number;
      observed_gross_usd:Money;observed_limit_order_notional_usd:Money;coverage_complete:false}[];
    observed_positions:number;identified_equity_positions:number;valued_equity_positions:number;
    unvalued_equity_positions:number;unclassified_positions:number;unavailable_identity_scopes:number;
    observed_non_reduce_only_orders:number;coverage_complete:false;
    observed_limit_order_notional_usd:Money; identified_equity_orders:number; valued_equity_orders:number;
    unvalued_equity_orders:number; unclassified_non_reduce_only_orders:number;
  };
  orders_authorized:false;
  manual_orders:"observe_only";
  recent_fills?: {fill_id:string;symbol:string;at:number;quantity:Money;price:Money;fee:Money;fee_currency:string|null;
    venue_realized_pnl:Money;venue_closed_pnl:Money;pnl_currency:string|null;shortfall?:FillShortfall}[];
  recent_funding?: {venue:string;symbol:string;transaction_id:string|null;at_ms:number;currency:string|null;amount:Money}[];
  identities:{
    venue:string;account_ids:number[];verified_account_ids?:number[];markets:QuantMarketType[];
    status:"partial"|"unavailable";orders_authorized:false;observed_at?:number;
    reason?:string;blockers?:string[];balance_scope?:string;position_scope?:string;
    coverage_complete?:false;venue_reported_equity?:Money;venue_reported_available?:Money;venue_reported_margin?:Money;
    abstraction?:unknown;
    balance_currency?:"USD";balance_equity_semantics?:"COLLATERAL_ADJUSTED_PORTFOLIO_EQUITY";
    balance_observed_at?:number|null;balance_received_at?:number;account_status?:string|null;
    venue_reported_actual_equity?:Money;venue_reported_maintenance_margin?:Money;
    collateral?:{mode:"UNIFIED"|"PORTFOLIO"|"STANDARD"|"DEX_ABSTRACTION"|"UNKNOWN";shared:boolean|null;
      coverage_complete:false;available_usd:null;unified_risk?:{maximum_ratio:Money;by_token:{token:number;cross_maintenance_margin:Money;isolated_margin:Money;balance:Money;maintenance_ratio:Money}[]}|null;buckets:{scope:"SHARED_SPOT_TOKEN"|"SEPARATE_SPOT_TOKEN"|"DEX_ACCOUNT_VALUE";
        token:number|null;coin:string|null;total:Money;hold:Money;dex:string|null;available?:Money}[]};
    dex_balances?:{dex:string;collateral_token?:number|null;account_value:Money;used_margin:Money;cross_maintenance_margin?:Money;isolated_margin?:Money;withdrawable?:Money}[];
    spot_balances?:{coin:string;token:number|null;total:Money;hold:Money}[]|null;
    positions?:{venue:string;venue_symbol:string;dex:string|null;quantity:Money;mark_price:Money;observed_at:number;
      instrument_id:string|null;market_type:QuantMarketType|null;underlying_id?:string|null;position_side?:string|null;gross_notional_usd:Money;
      entry_price?:Money;venue_reported_notional?:Money;venue_reported_unrealized_pnl?:Money;pnl_currency?:string|null;
      venue_reported_margin?:Money;valuation_at?:number;fx_observed_at?:number}[];
    orders?:{venue:string;venue_symbol:string;dex:string|null;order_id:string;quantity:Money;price:Money;
      reduce_only:boolean;instrument_id:string|null;market_type:QuantMarketType|null;underlying_id?:string|null;
      price_kind:"LIMIT"|"CONDITIONAL"|"OTHER";order_scope:"REGULAR"|"ALGO";observed_at:number;
      indicative_notional_usd:Money;valuation_at?:number;fx_observed_at?:number}[];
  }[];
}

export interface QuantEquityReview {
  market_type:"US_EQUITY"; execution_mode:"SHADOW"; account_id:number;
  plan_id:string; strategy_version_id:string; revision:number; instrument_id:string;
  origin:string|null; state:string; status:"available"|"partial";
  opened_at:number|null; closed_at:number|null; exit_reason:string|null;
  review_id:string|null; evaluation_id:string|null; definition_hash:string|null;
  funding_status:string|null; net_pnl_usd:Money;
  interpretation:"SIMULATED_CASH_FLOW_NOT_CAUSAL_ALPHA"; evidence_hash:string;
  performance_eligible:false; memory_write_authorized:false; orders_authorized:false;
  fills:Record<string,unknown>[]; funding_receipts:Record<string,unknown>[];
  attribution:(Record<string,unknown> & {shortfall?:FillShortfall})|null; decision_evidence:Record<string,unknown>|null;
  events:{event_type:string;occurred_at:number;available_at:number;payload:Record<string,unknown>}[];
}

export const tradingRecordLabels: Record<string,string> = {
  CAPITAL_GAP:"缺资金快照", NO_FREE_CAPITAL:"可用资金不足", POSITION_HELD:"已有持仓",
  AGENT_FAILURE:"判断未完成", USAGE_LIMIT:"模型额度不足", MODEL_TIMEOUT:"模型超时",
  INTERRUPTED:"处理中断", BLOCKED:"已阻止执行", NO_SELECTION:"未选择策略", NO_CANDIDATE:"没有就绪候选",
  UNSUPPORTED:"不支持该入场方式", RISK_REJECTED:"风控拒绝", DATA_GAP:"行情不完整",
  PLAN:"已有计划", EXECUTION_RECORDED:"已记录执行意图", DECISION_WAIT:"主动等待",
  NOT_RECORDED:"未见运行记录", RECEIPT_UNKNOWN:"结果未确认", IN_PROGRESS:"处理中", OPEN_WINDOW:"窗口未结束",
  UNMATCHED_ATTEMPT:"调用未能归窗", SHIFTED:"回执对应另一时段", UNKNOWN:"缺少判定依据", PROPOSE_ENTRY:"提出入场", WAIT:"等待",
};
export type TradingRecordRow = {
  key:string; at:number; source?:string; symbol?:string; mode:string; width:number; kind:string; reason?:string;
  action?:string; orders?:number; flags:string[]; attempt_count:number; failed_count:number; latest_error?:string;
  linked_key?:string; linked_at?:number; completion_key?:string; origin?:string; plan_id?:string; terminal_id?:string;
  risk?:{approved?:boolean;reason?:string;reference_price?:number;observed_at?:number};
  strategy_match?:{id:string;state:string;matching_timeframe:string;bar_closed_at:number;available_at:number;
    selected_version_id?:string;factor_snapshot_id?:string} | null;
  venue_capital?:{venue:string;status:string;scope:string;currency?:string;observed_at?:number;received_at?:number};
  risk_check?:{ready:boolean;completed_at?:number;policy_hash?:string};
  review_due?:number;
  validation?:{ready:number;oos_supported:number};
  screening?:{total:number; ready:number; as_of?:number; counts:Record<string,number>; missing:string[]; capital_status?:string};
};

export type CycleUsageLimit = {role: "analysis" | "decision"; model?: string; reset_at?: number | null; unconfirmed?: boolean};
export function cycleLimitLabel(limit?: CycleUsageLimit | null) {
  if (!limit) return "";
  const role = limit.role === "analysis" ? "分析" : "决策";
  if (limit.unconfirmed) return role + "模型状态暂未核实，观察周期等待复查";
  const reset = limit.reset_at && limit.reset_at * 1000 > Date.now() ? "，预计 " +
    new Date(limit.reset_at * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Singapore", hour12: false }) +
    "（UTC+8）重置" : "，等待额度恢复";
  return role + "模型 " + limit.model + " 额度用尽，观察周期暂停" + reset;
}

export function selectionOutcome(row: TradingRecordRow) {
  if (row.flags.includes("unknown") || row.action) return "";
  if (row.kind === "NO_SELECTION" && row.reason === "NO_SELECTION" && row.validation?.ready && row.attempt_count > 0 && !row.failed_count)
    return "分析已比较全部就绪策略，本轮选择观望，未调用决策智能体。";
  if (row.reason === "ANALYSIS_EVIDENCE_REFERENCE_NOT_FROZEN" || row.reason === "LIVE_ANALYSIS_EVIDENCE_INVALID")
    return "分析引用了本轮快照以外的证据，未进入决策。";
  if (row.reason === "POOL_COMPARISON_SCOPE_INVALID") return "分析包含未就绪或重复的策略，未进入决策。";
  if (row.reason === "POOL_COMPARISON_INCOMPLETE") return "分析没有比较全部就绪策略，未进入决策。";
  if (row.reason === "POOL_SELECTION_OUTSIDE_ELIGIBLE_SCOPE") return "分析所选策略不在本轮已比较的就绪范围内，未进入决策。";
  return "";
}

const matchLabels: Record<string,string> = {
  MATCHED:"已匹配", KEPT:"沿用策略", NO_ELIGIBLE_STRATEGY:"无合格策略", PENDING:"等待因子",
};
export type RecentMatch = {market_source:string;symbol:string;matching_timeframe:string;state:string;
  bar_closed_at:number;available_at:number};
export function recentMatchLabel(match: RecentMatch, time: (at:number) => string) {
  return [match.market_source, match.symbol, match.matching_timeframe, time(match.bar_closed_at) + " 收盘",
    matchLabels[match.state] ?? match.state].join(" ");
}

export function cycleSummary(row: TradingRecordRow) {
  const match = row.strategy_match;
  const funds = row.venue_capital;
  const risk = row.risk_check;
  const fundsLabels: Record<string,string> = {
    AVAILABLE:"已核实", NO_FREE_CAPITAL:"无可用余额", STALE:"已过期", INCOMPLETE:"数据不完整",
    UNAVAILABLE:"读取失败", RESTRICTED:"账户状态待核实", NOT_CONFIGURED:"未绑定",
  };
  return [
    match ? match.matching_timeframe + " " + (matchLabels[match.state] ?? match.state)
      : match === null && "未取得本轮匹配",
    row.validation && row.validation.ready > 0 &&
      "就绪 " + row.validation.ready + " 个，独立样本外支持 " + row.validation.oos_supported + " 个",
    funds && "交易所资金" + (fundsLabels[funds.status] ?? "未核实"),
    risk && (risk.ready ? "独立风控就绪" : "独立风控未就绪"),
  ].filter(Boolean).join(" · ");
}

export function reviewSummary(outcome: Record<string, unknown>) {
  if (outcome.reason === "NO_MARKET_JUDGMENT") {
    if (outcome.assessment_kind === "CAPITAL_GAP") return "当时缺少资金快照，已跳过模型评分";
    if (outcome.assessment_kind === "RISK_REJECTED") return "入场未通过风控，已跳过模型评分";
    return "没有可评分的市场判断，已跳过模型复盘";
  }
  if (outcome.reason === "PROFESSIONAL_USAGE_LIMIT") return "模型额度不足，复盘未完成";
  if (outcome.review_status === "REFLECTION_COMPLETED") {
    if (outcome.representative_id) return "与同类等待共用复盘";
    const result = outcome.assessment_kind === "DATA_GAP" ? "已复盘数据缺口" :
      outcome.assessment_kind === "NO_CANDIDATE" ? "已复盘候选筛选" : "复盘完成";
    return outcome.memory_delivered ? result + "，GBrain 已接收" : result;
  }
  return outcome.review_status === "REFLECTION_UNAVAILABLE" ? "未能复盘 · " + String(outcome.reason ?? "原因未记录") : "尚无复盘回执";
}

export function screeningSummary(row: TradingRecordRow) {
  const pool = row.screening;
  if (!pool) return "";
  const counts = pool.counts;
  return [
    pool.total + " 个候选，就绪 " + pool.ready,
    counts.DATA_GAP && counts.DATA_GAP + " 个缺少必需因子",
    counts.CONDITION_WAIT && counts.CONDITION_WAIT + " 个条件未满足",
    counts.ADMISSION_OR_RISK && counts.ADMISSION_OR_RISK + " 个未满足准入或风险要求",
    counts.SIGNAL_WAIT && counts.SIGNAL_WAIT + " 个等待有效信号",
  ].filter(Boolean).join(" · ");
}

export function tradingRecordHref(market: QuantMarketType, account: number, values: Record<string, string> = {}) {
  return "#quant/trader?" + new URLSearchParams({
    section: "records", market, account_id: String(account), ...values,
  });
}

export function tradingReferenceHref(market: QuantMarketType, account: number, reference: string, at: number) {
  return tradingRecordHref(market, account, {
    reference, start: String(at - 3600), end: String(at + 3600),
  });
}
