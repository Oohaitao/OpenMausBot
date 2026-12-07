import type { QuantMarketEvidence, QuantMarketSnapshot, QuantSource } from "./quant-market.ts";

export type QuantStreamId = "klines" | "flow" | "asset" | "orderbook";

export interface QuantTimelineItem extends QuantMarketSnapshot {
  symbol: string;
  cycle_status: string | null;
  basis?: "native_receipt";
}

export interface QuantTimelineDetail extends QuantMarketEvidence {
  basis?: "native_receipt";
  reflection: { run_id: string; observed_at: number } | null;
  events: Array<{ run_id: string; type: string; timestamp: string; approved: boolean | null; result?:unknown }>;
  runs: Array<{
    run_id: string;
    agent_key: string;
    status: string;
    latency_ms: number | null;
    input_tokens?:number|null;
    output_tokens?:number|null;
    actual_model?:string|null;
    task_id?:string|null;
    thread?:string|null;
    error_code: string | null;
    started_at: number | null;
    finished_at: number | null;
  }> | null;
}

export type CollectionRuntime = { enabled: boolean; state: "RUNNING" | "PAUSED" | "STARTING" | "PAUSING" | "UNAVAILABLE"; observed_at: number | null };

export interface QuantCollectionStatus {
  collection_runtime?: CollectionRuntime;
  source: QuantSource;
  primary_source: QuantSource;
  environment: "mainnet";
  as_of: number;
  start: number;
  cutoff: number;
  retention_days: number;
  selected_symbols: string[];
  available_symbols: string[];
  worker: {
    observed_at: number;
    symbols: Array<({ symbol: string; bars_observed: number } | { symbol: string; error: string }) & {
      asset_error?: string;
      orderbook_error?: string;
    }>;
  } | null;
  worker_heartbeat: {
    source: QuantSource | null;
    observed_at: number;
    error: string | null;
    stream_running: boolean;
  } | null;
  stream_worker: {
    observed_at: number;
    subscribed_symbols: string[];
  } | null;
  streams: Array<{
    id: QuantStreamId;
    latest: number | null;
    age_seconds: number | null;
    records: number;
    symbols: Array<{
      symbol: string;
      latest: number | null;
      records: number;
      days: Array<{ day: number; records: number }>;
    }>;
  }>;
  backfill_tasks: Array<{
    id: number;
    symbols: string[];
    status: string;
    progress: number;
    created_at: number | null;
    updated_at: number | null;
    start?: number;
    end?: number;
    operation?: "recent" | "retention" | null;
    retention_days?: number | null;
    cleaned_tables?: string[] | null;
    reason?: string | null;
    current_symbol?: string | null;
    current_rows?: number | null;
    results?: Array<{ symbol: string; status: string; missing_minutes?: number; reason?: string }>;
  }>;
}
