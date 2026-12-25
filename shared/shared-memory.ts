export const DURABLE_MEMORY_LAYERS = ["MEDIUM_TERM", "LONG_TERM", "DISTANT_TERM"] as const;
export type DurableMemoryLayer = typeof DURABLE_MEMORY_LAYERS[number];

export interface SharedMemoryPageRef {
  slug: string;
  memoryLayer?: DurableMemoryLayer;
  title: string;
  revision: string | null;
  updatedAt: string | null;
}

export interface SharedMemoryHit {
  id: string | null;
  slug: string | null;
  title: string | null;
  text: string;
  provenance: string | null;
  kind?: "fact" | "document";
  memoryLayer?: DurableMemoryLayer;
  visibility?: "private" | "world";
  entity?: string;
  createdAt?: string;
  relevance?: number;
  delivery?: unknown;
}

export interface SharedMemoryList {
  source: "default";
  pages: SharedMemoryPageRef[];
}

export interface SharedMemorySearch {
  source: "default";
  items: SharedMemoryHit[];
  accessRelaxation?: string;
  budgetTokens?: number;
  budgetUsed?: number;
  remoteUsed?: number;
  budgetBasis?: "TEXT_TOKENS_ESTIMATE";
  droppedCount?: number;
  degraded?: boolean;
  delivery?: unknown;
  temporalWindow?: Record<string, unknown> | null;
  verificationNotice?: { advisory: true; requires_current_fact_check: true; message: string };
}

export interface SharedMemoryPage {
  source: "default";
  page: SharedMemoryPageRef & { type?:string; visibility?:string; content: string; tags: string[]; nextCursor?: string; byteStart?: number; byteEnd?: number; totalBytes?: number };
}

export interface SharedMemoryDocumentReceipt {
  source: "default";
  slug: string;
  requestId: string;
  state: "committed" | "pending";
  revision?: string;
  searchable?: boolean | "pending";
}

export interface SharedMemoryReceipt {
  source: "default";
  id: string;
  status: "inserted" | "duplicate" | "superseded";
  replacedId?: string | null;
  degradedDedup?: boolean;
  conflictProposalRef?: string;
  reconcileAction?: "ADD" | "UPDATE" | "SUPERSEDE" | "NOOP";
  supersededIds?: string[];
  degradedReconcile?: boolean;
}

export interface SharedMemoryCascadeSummary {
  facts: string[];
  consolidationSegments: Array<{ id: string; scale: string; window_key: string; segment_key: string }>;
  mentalModels: Array<{ id: string; topic: string; stale: true; reason: string }>;
  temporalEdges: string[];
}

export interface SharedMemoryForgetReceipt {
  source: "default";
  id: string;
  state: "committed";
  expired: true;
  confirmation: string;
  affectedDerived?: SharedMemoryCascadeSummary;
}

export interface SharedMemoryIndexResult {
  source: "default";
  disclosureLevel: "L0";
  items: Array<Record<string, unknown>>;
  skills: Array<Record<string, unknown>>;
  total: number;
  budgetTokens: number;
  budgetUsed: number;
  droppedCount: number;
  temporalWindow: Record<string, unknown> | null;
  verificationNotice?: { advisory: true; requires_current_fact_check: true; message: string };
}

export interface SharedMemoryExpandResult {
  source: "default";
  disclosureLevel: "L1" | "L2";
  items: Array<Record<string, unknown>>;
  total: number;
  deniedCount: number;
  verificationNotice?: { advisory: true; requires_current_fact_check: true; message: string };
}

export interface SharedMemoryMentalModel {
  id: string;
  topic: string;
  domain: string;
  subject_id: string;
  prior_view: string;
  current_view: string;
  causal_links: Array<{ ref: string; kind: string; reason: string; at?: string }>;
  supporting_refs: string[];
  counterexample_refs: string[];
  validity_boundary: string;
  invalidation_conditions: string[];
  version: number;
  stale: boolean;
  stale_reason: string | null;
  updated_at: string;
}

export interface SharedMemoryConsolidationResult {
  source: "default";
  timezone: string;
  llmCalls: number;
  noop: boolean;
  scalesRun: string[];
  segmentsWritten: number;
  segments: Array<Record<string, unknown>>;
  watermarks: Array<Record<string, unknown>>;
}

export interface SharedMemoryConsolidationStatus {
  source: "default";
  watermarks: Array<Record<string, unknown>>;
  segments: Array<Record<string, unknown>>;
  activeCount: number;
  invalidatedCount: number;
  authorityWhitelistCount: number;
  triageSummary?: Record<string, unknown>;
}

export type SharedMemoryUtilityEventType = "shown" | "cited" | "refuted" | "independent_verified";

export interface SharedMemoryUtilityEvent {
  fact_id: string;
  event_type: SharedMemoryUtilityEventType;
  task_id?: string;
  work_id?: string;
  window_start?: string | number;
  window_end?: string | number;
  evidence_ref?: string;
}

export interface SharedMemoryUtilityReportResult {
  source: "default";
  reported: number;
  deduplicated: number;
  skippedOverlap: number;
  coldArchivedIds: string[];
  whitelistProtectedIds: string[];
  results: Array<Record<string, unknown>>;
}

export interface SharedMemoryUtilityStats {
  source: "default";
  items: Array<Record<string, unknown>>;
  total: number;
  activeCount: number;
  coldArchivedCount: number;
  whitelistProtectedCount: number;
  totalShown: number;
  totalCited: number;
  totalRefuted: number;
  totalIndependentVerified: number;
}

export interface SharedMemoryTriageResult {
  source: "default";
  llmCalls: 0;
  totalEvaluated: number;
  keptIds: string[];
  whitelistBypassIds: string[];
  coldArchivedIds: string[];
  skippedIds: string[];
  reasonCounts: Record<string, number>;
  decisions: Array<{ fact_id: string; triage_decision: string; reason: string }>;
}

export interface SharedMemoryPeerProfile {
  id: string;
  source_id: string;
  domain: string;
  subject_id: string;
  authored_by: string;
  peer_id: string;
  peer_role: "owner" | "self" | "peer";
  visibility: "private" | "world";
  summary: string;
  preferences: string[];
  red_lines: string[];
  capabilities: string[];
  weaknesses: string[];
  collaboration_agreements: string[];
  reliability_evidence: Array<{ ref: string; outcome: "supported" | "refuted" | "inconclusive"; note: string; at?: string }>;
  invalidation_conditions: string[];
  supporting_refs: string[];
  counterexample_refs: string[];
  version: number;
  stale: boolean;
  stale_reason: string | null;
  updated_at: string;
}

export interface SharedMemoryDialecticResult {
  source: "default";
  mode: "deterministic_zero_llm" | "external_synthesizer";
  llmCalls: number;
  sufficientEvidence: boolean;
  synthesis: string;
  evolutionTimeline: Array<{ at: string; stage: string; summary: string; refs: string[] }>;
  supportingEvidence: Array<Record<string, unknown>>;
  counterexamples: Array<Record<string, unknown>>;
  openUncertainties: string[];
  citations: Array<{ ref: string; kind: string; excerpt: string; at?: string }>;
  mentalModels: Array<Record<string, unknown>>;
  consolidationSegments: Array<Record<string, unknown>>;
  peerProfiles: Array<Record<string, unknown>>;
  temporalWindow: Record<string, unknown> | null;
  verificationNotice?: { advisory: true; requires_current_fact_check: true; message: string };
  degradedReasons: string[];
}

export interface SharedMemoryCapabilityFlags {
  listPages: boolean;
  getPage: boolean;
  putPage?: boolean;
  writeRequest?: boolean;
  offsetPagination: boolean;
  getVersions: boolean;
  getLinks: boolean;
  recall: boolean;
  remember: boolean;
  forget: boolean;
  sourcesList: boolean;
  schemaStats: boolean;
}

export interface SharedMemoryCapabilities {
  source: "default";
  tools: string[];
  complete: boolean;
  writeEnabled: boolean;
  supported: SharedMemoryCapabilityFlags;
}

export interface SharedMemoryPageHistory {
  source: "default";
  slug: string;
  kind: "versions" | "links";
  scopeVerification: "source_qualified" | "single_source_bearer";
  result: unknown;
}

export interface QuantMemoryHistory {
  market_type?: "CRYPTO" | "US_EQUITY";
  layers?: {medium_term:string[];long_term:string[];distant_term:Array<{memory_layer:"DISTANT_TERM";strategy_hash:string;evidence_refs:unknown[];finding:string;scope:string;profitability_claim:false}>};
  layer_basis?: string;
  short_term?: string;
  items: Array<{
    id: string;
    entity: string;
    engine_type:string;
    memory_type: string;
    symbol: string;
    market_source: string;
    evidence_ref: string;
    evidence_origin: string;
    memory_layer?: DurableMemoryLayer | null;
    lifecycle_status?: string;
    verification_status: string;
    content_hash: string;
    created_at: number;
    verified_at: number | null;
    revoked_at: number | null;
    expires_at: number | null;
    gbrain_id: string | null;
    finding: string | null;
    receipt_id: string | null;
    receipt_status: string | null;
    receipt_operation:string|null;
    receipt_error: string | null;
    receipt_delivered_at: string | null;
  }>;
  episodes: Array<{
    id: string;
    trade_id: string;
    symbol: string;
    market_source: string;
    status: string;
    reflection_run_id: string | null;
    memory_candidate?: string | null;
    run_status?: string | null;
    memory_receipt_id?: string | null;
    memory_receipt_status?: string | null;
    memory_remote_id?: string | null;
    closed_at: string | null;
    error_code: string | null;
  }>;
  legacy_receipts: Array<{
    id: string;
    operation: string;
    status: string;
    memory_id: string | null;
    trade_id: string | null;
    error_code: string | null;
    delivered_at: string | null;
    source_id:string|null;
    local_memory_id:string|null;
    confirmation:string|null;
    identity_status?:string;
  }>;
  matured_outcomes:Array<{id:string;target_id:string;cutoff:number;horizon_seconds:number;symbol:string;available_at:number;interpretation:string}>;
  legacy_mappings?: QuantMemoryLegacyMapping[];
  mapping_summary?: QuantMemoryMappingSummary | null;
  identities?: QuantMemoryIdentities | null;
}

export interface QuantMemoryIdentities {
  adaptive_entity: string;
  classic_entity: string;
  retired_index_entity: string;
  ecosystem_entities: string[];
  canonical_source: "default";
  retired_sources: string[];
}

export interface QuantMemoryLegacyMapping {
  mapping_id: string;
  origin_family: "adaptive_private" | "retired_research_index" | "classic_reflection" | "ecosystem_macro";
  original_source: string | null;
  original_entity: string;
  remote_id: string | null;
  local_record_id: string | null;
  local_evidence_ref: string;
  local_evidence_status: string;
  receipt_id: string | null;
  receipt_operation: string | null;
  receipt_status: string | null;
  receipt_confirmation: string | null;
  receipt_error: string | null;
  identity_status: string;
  consolidation_target: {
    source_id: "default";
    entity: string;
    action: string;
  };
}

export interface QuantMemoryMappingSummary {
  total: number;
  by_family: Record<string, number>;
  by_identity_status: Record<string, number>;
  retired_index_published: number;
  unverified_remote_ids: number;
}

export interface QuantMemoryCleanupStatus {
  owner_id: number;
  account_id: number;
  status: "CONFIRMED" | "PENDING_CONFIRMATION" | "FAILED";
  coverage_complete: boolean;
  local_history_enumerated: boolean;
  remote_coverage: "native_inventory" | "unverified" | "not_checked";
  remote_contract_version?: string;
  remote_visibility?: "world_only" | "all_fact_metadata";
  native_inventory?: {
    default_active:number;private_active:number;retired_active:number;unattributed_owner_facts:number;
    pending_native_writes:number;retired_identity_verified:boolean;
    owner_review:Array<{source_id:string;fact_id:string;entity:string;status:"NATIVE_OWNER_REVIEW_REQUIRED"}>;
  } | null;
  identities: QuantMemoryIdentities;
  counts: {
    adaptive_active: number;
    adaptive_pending_forget: number;
    retired_index_published: number;
    retired_index_pending_forget: number;
    classic_recorded_remote: number;
    classic_unverified_remote: number;
    ecosystem_delivered: number;
    ecosystem_pending_forget: number;
    ecosystem_unverified_remote: number;
    remote_default_active_facts: number | null;
  };
  blockers: string[];
  receipts: Array<{
    id: string;
    operation: string;
    status: string;
    error_code: string | null;
    source_id: string | null;
    remote_id: string | null;
    confirmation: string | null;
  }>;
  mappings: QuantMemoryLegacyMapping[];
}
