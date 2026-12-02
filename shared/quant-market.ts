export const QUANT_SOURCES = ["hyperliquid", "binance"] as const;
export const QUANT_PERIODS = ["1m", "3m", "5m", "15m", "30m", "1h", "4h", "1d"] as const;

export type QuantSource = typeof QUANT_SOURCES[number];
export type QuantPeriod = typeof QUANT_PERIODS[number];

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
