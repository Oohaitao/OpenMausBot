export interface QuantPageResult<T> {
  items: T[];
  offset: number;
  has_more: boolean;
}

export interface QuantNewsArticle {
  id: number;
  title: string;
  source_domain: string;
  source_url: string;
  published_at: string;
  symbols: string[] | null;
  summary: string | null;
  ai_summary: string | null;
  sentiment: "bullish" | "bearish" | "neutral" | null;
  sentiment_source: string | null;
}

export interface QuantMacroFact {
  id: string | number;
  title?: string;
  text?: string;
  summary?: string;
  source?: string;
  url?: string;
  available_at?: number;
}

export interface QuantMacroSchedule {
  account_id: number;
  enabled: boolean;
  interval_hours: number;
  next_run_at: number | null;
  revision: number;
  source_domains: string[];
}

export interface QuantNewsMarketContext {
  items: Array<{
    hour: number;
    flow: { taker_buy_notional: number; taker_sell_notional: number; minutes: number } | null;
    large_orders: { large_order_net: number; large_buy_count: number; large_sell_count: number } | null;
    news: Array<{ id: number; title: string; source_url: string }>;
  }>;
}

export type NewsHealth = {
  collector:string;state:"current"|"external"|"disabled"|"unknown"|"stale"|"degraded"|"checking";
  last_insert?:number;last_report?:number;worker_at?:number;as_of:number;
  schedule?:{enabled:boolean;next_run_at?:number};
  job?:{state:string;error_code?:string;created_at?:string};
  sources:{source:string;last_article?:number;checked?:number;success?:number;failures?:number;error?:string;
    last_change?:number;received?:number;inserted?:number}[];
};

export interface QuantMacroRead {
  items: Array<{
    id: string;
    available_at: number;
    evidence_hash: string;
    memory_state?: string | null;
    summary: unknown;
    facts: QuantMacroFact[];
  }>;
  factors: Array<{
    name: string;
    description: string;
    value: number;
    expired: boolean;
    state: "FRESH" | "STALE";
    reason: string | null;
    expires_at: number;
  }>;
}

export type QuantSignalVenue = "hyperliquid" | "binance";

export interface QuantSignalDefinition {
  id: number;
  signal_name: string;
  description: string | null;
  trigger_condition: Record<string, unknown>;
  enabled: boolean;
  exchange: QuantSignalVenue | "crypto";
}

export interface QuantSignalPool {
  id: number;
  pool_name: string;
  cooldown_seconds?: number;
  signal_ids: number[];
  symbols: string[];
  logic: "AND" | "OR" | "MOMENTUM";
  enabled: boolean;
  exchange: QuantSignalVenue | "crypto";
  source_type: string;
  source_config?: { addresses?: string[]; event_types?: string[] };
}

export interface QuantSignalCatalog {
  primary_source?: QuantSignalVenue | null;
  writer?: "ready" | "read_only" | "unknown" | "unconfigured";
  signals: QuantSignalDefinition[];
  pools: QuantSignalPool[];
  baselines?: Record<QuantSignalVenue, Record<string, { instrument_id: string; venue_symbol: string }>>;
}

export interface QuantSignalEvent {
  id: number;
  symbol: string;
  exchange: QuantSignalVenue | "crypto" | null;
  signal_name: string | null;
  pool_name: string | null;
  trigger_value: Record<string, unknown> | null;
  replay_matches?: boolean | null;
  market_regime: Record<string, unknown> | string | null;
  triggered_at: string | null;
}

export interface QuantSignalState {
  symbols?: string[];
  observed_at: number | null;
  states: Record<string, {
    signal_id?: number;
    pool_id?: number;
    symbol: string;
    is_active: boolean;
    status: "ACTIVE" | "INACTIVE" | "STALE" | "UNKNOWN";
    observed_at: number | null;
    evidence?: Record<string, unknown>;
  }>;
}
