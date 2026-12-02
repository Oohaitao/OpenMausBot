import type { QuantPeriod, QuantSource } from "./quant-market.ts";

export const FACTOR_FORWARD_PERIODS = ["1h", "4h", "12h", "24h", "1d", "3d", "7d"] as const;
export type FactorForwardPeriod = typeof FACTOR_FORWARD_PERIODS[number];

export interface FactorDefinition {
  name: string;
  category: string;
  source: string;
  display_name: string;
  display_name_zh: string;
  description: string;
  description_zh?: string;
  compute_type: string;
  indicator_key?: string;
  unit?: string;
  value_range?: string;
  expression?: string;
  custom_id?: number;
  is_active?: boolean;
  algorithm_version?: string;
  definition_hash?: string;
}

export interface FactorCatalog {
  factors: FactorDefinition[];
  category_labels: Record<string, { en: string; zh: string }>;
}

export interface FactorHistory {
  source: QuantSource;
  symbol: string;
  period: QuantPeriod;
  name: string;
  cutoff: number;
  items: Array<{
    timestamp: number;
    available_at: number;
    observed_available_at: number | null;
    historical_available_at: number | null;
    availability_basis: string | null;
    value: number | null;
    historical_value: number | null;
  }>;
}

export interface FactorEffectivenessMeasurement {
  calc_date: string;
  lookback_days: number;
  ic_mean: number | null;
  ic_std: number | null;
  icir: number | null;
  win_rate: number | null;
  decay_half_life: number | null;
  sample_count: number | null;
}

export interface FactorEffectiveness {
  source: QuantSource;
  symbol: string;
  period: QuantPeriod;
  name: string;
  forward_period: FactorForwardPeriod;
  data: FactorEffectivenessMeasurement | null;
  items: FactorEffectivenessMeasurement[];
}

export interface FactorMaterializationReceipt {
  computed_rows: number;
  changed_rows: number;
  basis: "RECONSTRUCTED_CLOSED_BAR";
}

interface NewsFactorPublication {
  value: number;
  available_at: number;
  expires_at: number;
  digest_id: string;
  evidence_hash: string;
  definition_hash: string;
}

export interface NewsFactorHistory {
  name: string;
  cutoff: number;
  current: (NewsFactorPublication & {
    snapshot_id: string;
    state: "FRESH" | "STALE";
    reason: "SOURCE_CHANGED_CACHE_PENDING" | "TTL_EXPIRED" | null;
  }) | null;
  items: Array<NewsFactorPublication & { id: string }>;
}

export interface SavedFactorSnapshot {
  id: string;
  bar_closed_at: number;
  asof_at: number;
  available_at: number;
  value_hash: string;
  evidence: {
    quality: string;
    factors: Array<{
      name: string;
      value: number;
      period: string;
      unit?: string;
      source_bar_closed_at: number;
      available_at: number;
      definition_hash?: string;
      factor_value_id: string | number;
    }>;
    missing: Array<{ name: string; period: string; reason: string }>;
  };
}

export interface SavedFactorSnapshots {
  account_id: number;
  source: QuantSource;
  symbol: string;
  period: QuantPeriod;
  cutoff: number;
  items: SavedFactorSnapshot[];
}
