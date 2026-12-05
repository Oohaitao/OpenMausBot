export const QUANT_SOURCES = ["hyperliquid", "binance"] as const;
export const QUANT_PERIODS = ["1m", "3m", "5m", "15m", "30m", "1h", "4h", "1d"] as const;

export type QuantSource = typeof QUANT_SOURCES[number];
export type QuantPeriod = typeof QUANT_PERIODS[number];

export const QUANT_MARKET_TYPES = ["CRYPTO", "US_EQUITY"] as const;
export const QUANT_INSTRUMENT_TYPES = ["SPOT", "TOKENIZED_EQUITY", "PERPETUAL", "EQUITY_REFERENCE"] as const;
export type QuantMarketType = typeof QUANT_MARKET_TYPES[number];
export type QuantInstrumentType = typeof QUANT_INSTRUMENT_TYPES[number];

/** Stable single-source research identity; not an execution authorization. */
export interface QuantEquityBaseline {
  instrument_id: string;
  underlying_id: string;
  venue: string;
  venue_symbol: string;
  instrument_type: QuantInstrumentType;
  quote_currency: string;
  version: number;
  selected_at: number;
}

/** Venue identifies an actual trading or data venue; QuantSource remains the legacy market source. */
export interface QuantInstrument {
  instrument_id: string;
  market_type: QuantMarketType;
  venue: string;
  instrument_type: QuantInstrumentType;
  venue_symbol: string;
  venue_asset_id: string | null;
  dex: string | null;
  underlying_id: string | null;
  quote_currency: string | null;
  contract_multiplier: number | null;
  token_ratio: number | null;
  effective_at: number | null;
  observed_at: number;
  received_at: number;
  data_status: "available" | "unavailable";
  execution_status: "unavailable" | "not_configured" | "available";
  venue_metadata?: Record<string, unknown>;
  baseline?: QuantEquityBaseline | null;
  research_eligible?: boolean;
}

export interface QuantInstrumentCatalog {
  market_type: QuantMarketType;
  status: "available" | "unavailable";
  instruments: QuantInstrument[];
  research_pool?: {thresholds: {min_quote_volume: number; max_spread_bps: number; min_depth: number}; notional_unit: "native_quote_currency"; baselines: QuantEquityBaseline[]};
}

/** Full native symbol, including the HIP-3 dex prefix, is case-sensitive. */
export function quantInstrumentId(market: QuantMarketType, venue: string, kind: QuantInstrumentType, nativeSymbol: string): string {
  const encode = (part: string) => encodeURIComponent(part).replace(/[!'()*]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase());
  return [market, venue, kind, nativeSymbol].map(encode).join("/");
}

export const QUANT_SESSION_STATUSES = ["OVERNIGHT", "PRE_MARKET", "REGULAR", "POST_MARKET", "MAINTENANCE", "WEEKEND", "HOLIDAY", "HALTED", "NO_TRADING", "CONTINUOUS"] as const;
export type QuantSessionStatus = typeof QUANT_SESSION_STATUSES[number];

export interface QuantMarketSession {
  instrument_id: string;
  market_type: QuantMarketType;
  status: "available" | "unavailable";
  session_status: QuantSessionStatus | null;
  trade_date: string | null;
  starts_at: number | null;
  ends_at: number | null;
  source: string | null;
  observed_at: number | null;
  received_at: number | null;
  as_of: number;
  known_at: number;
}

export interface QuantEquityBar {
  timestamp: number;
  open: number; high: number; low: number; close: number;
  volume: number | null; quote_volume: number | null; trade_count: number | null;
  session_status: QuantSessionStatus | null;
  observed_at: number; received_at: number;
}

export interface QuantEquityInstrumentData {
  market_type: "US_EQUITY";
  instrument: QuantInstrument;
  status: "available" | "unavailable";
  as_of: number;
  observed_at: number | null;
  received_at: number | null;
  stale: boolean;
  price: number | null;
  price_kind: "LAST_TRADE" | "MARK_PRICE" | "CLOSED_BAR" | null;
  session: QuantMarketSession;
  ticker: Record<string, unknown> | null;
  klines: QuantEquityBar[];
  baseline: QuantEquityBaseline | null;
  baseline_price: number | null;
  baseline_stale: boolean;
  baseline_session: QuantMarketSession | null;
  flows: Array<{timestamp:number; taker_buy_volume:number|null; taker_sell_volume:number|null;
    taker_buy_notional:number|null; taker_sell_notional:number|null; cvd_delta:number|null;
    observed_at:number; received_at:number}>;
  metrics: Record<string, unknown> | null;
  orderbook: Record<string, unknown> | null;
  basis: ({ basis: number | null; status: string; reference_instrument_id: string; ts: number;
    reference_kind?: "NATIVE_MARK_ORACLE" | "CROSS_VENUE_MARK" | "LEGACY_STOCK";
    reference_price?: number | null; reference_quote_currency?: string | null; reference_quote_to_usd?: number | null } & Record<string, unknown>) | null;
  collection: Record<string, unknown> | null;
}

export interface QuantLiveMarket {
  source: QuantSource;
  environment: "mainnet";
  symbol: string;
  as_of: number;
  trade: { price: number; observed_at: number } | null;
  orderbook: { spread_bps: number | null; imbalance_l5: number | null; imbalance_l10: number | null;
    imbalance_persistence_30s: number | null; bid_depth_change_1m: number | null; ask_depth_change_1m: number | null;
    sample_age_ms: number } | null;
}

export interface QuantMarketTicker {
  source: QuantSource;
  environment: "mainnet";
  symbol: string;
  observed_at: number;
  exchange_observed_at: number | null;
  price: number;
  price_kind: "LAST_TRADE" | "MARK_PRICE";
  mark_price: number;
  oracle_price: number;
  change24h: number | null;
  percentage24h: number | null;
  volume24h: number;
  open_interest: number;
  open_interest_notional: number;
  funding_rate: number;
}

export interface QuantMarketCatalog {
  source: QuantSource;
  sources: QuantSource[];
  symbols: string[];
}

export interface QuantCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume: number;
}

type IndicatorValues = Array<number | null>;

export interface QuantMarketChart {
  symbol: string;
  market: QuantSource;
  environment: "mainnet";
  period: QuantPeriod;
  klines: QuantCandle[];
  indicators: {
    EMA7?: IndicatorValues;
    EMA25?: IndicatorValues;
    EMA99?: IndicatorValues;
    BOLL?: { upper: IndicatorValues; middle: IndicatorValues; lower: IndicatorValues };
    RSI14?: IndicatorValues;
    MACD?: { macd: IndicatorValues; signal: IndicatorValues; histogram: IndicatorValues };
    ATR14?: IndicatorValues;
  };
  cvd: Array<{ time: number; value: number }>;
  market_metrics: {
    as_of: number;
    cvd: number | null;
    openInterest: number | null;
    funding: number | null;
    markPrice: number | null;
    oraclePrice: number | null;
    cvd_observed_at: number | null;
    asset_observed_at: number | null;
    taker_buy_notional: number | null;
    taker_sell_notional: number | null;
    large_orders: {
      start: number;
      end: number;
      latest: number;
      observed_buckets: number;
      buy_notional: number;
      sell_notional: number;
      buy_count: number;
      sell_count: number;
    } | null;
    large_orders_status?: "unavailable";
    orderbook: {
      observed_at: number;
      sample_count: number;
      best_bid_avg: number | null;
      best_ask_avg: number | null;
      spread_avg: number | null;
      bid_depth_avg: number | null;
      ask_depth_avg: number | null;
      imbalance_avg: number | null;
    } | null;
  };
  cutoff: number;
  latest_stored_at: number | null;
  stale: boolean;
  high24h: number | null;
  low24h: number | null;
}

export interface QuantAccount {
  market_type?: QuantMarketType;
  id: number;
  name: string;
  account_type: string;
  is_active: "true" | "false";
}

export interface QuantMarketSnapshot {
  snapshot_id: string;
  observed_at: number;
}

export interface QuantMarketEvidence extends QuantMarketSnapshot {
  analysis: {
    run_id: string;
    observed_at: number;
    summary: string | null;
    direction: string | null;
    confidence: number | null;
  } | null;
  decision: {
    run_id: string;
    observed_at: number;
    operation: string | null;
    direction: string | null;
    confidence: number | null;
    entry: number | null;
    stop_loss: number | null;
    take_profit: number | null;
    shadow: boolean;
  } | null;
}
