import { z } from "zod";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FACTOR_FORWARD_PERIODS, type FactorCatalog, type FactorEffectiveness, type FactorHistory } from "../../shared/quant-factors.ts";
import { QUANT_PERIODS, QUANT_SOURCES, QUANT_MARKET_TYPES, type QuantMarketChart, type QuantMarketType } from "../../shared/quant-market.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { QUANT_WORKBENCH_ACTIONS } from "../drivers/agents-quant-workbench.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const source = z.enum(QUANT_SOURCES);
const marketType = z.enum(QUANT_MARKET_TYPES);
const signalMarket = { market_type: marketType.optional() };
const equityInstrumentDataQuery = z.object({market_type:z.literal("US_EQUITY"),instrument_id:z.string().min(1).max(512),end_time:z.string().regex(/^[1-9][0-9]{0,11}$/).optional(),minutes:z.string().regex(/^[1-9][0-9]{0,3}$/).refine(v=>Number(v)<=1440).optional()}).strict();
const instrumentCatalogQuery = z.object({market_type:marketType,venue:z.string().min(1).max(64).optional(),instrument_id:z.string().min(1).max(512).optional()}).strict();
const accountsQuery = z.object({ market_type: marketType.optional() }).strict();
const symbol = z.string().max(48).regex(/^[A-Za-z0-9][A-Za-z0-9:._/-]*$/);
const catalogQuery = z.object({ source: source.optional() }).strict();
const collectionQuery = catalogQuery.extend({ days: z.enum(["1", "7", "30"]).optional() });
const backfillRequest = z.object({ source, days: z.union([z.literal(1), z.literal(3), z.literal(7), z.literal(30)]) }).strict();
const collectionSource = z.object({ source }).strict();
const collectionRetention = collectionSource.extend({
  retention_days: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(180), z.literal(365), z.literal(730)]),
});
const collectionConfig = collectionRetention.extend({
  symbols: z.array(symbol).max(10),
  make_primary: z.boolean(),
});
const chartQuery = z.object({
  source,
  symbol,
  period: z.enum(QUANT_PERIODS),
  end_time: z.string().regex(/^[1-9][0-9]{0,11}$/).optional(),
}).strict();
const accountBindings = z.record(z.string(), z.number().int().min(1).max(2_147_483_647));
const emptyQuery = z.object({}).strict();
const regimeQuery = chartQuery.omit({ period: true });
const liveMarketQuery = regimeQuery.omit({ end_time: true });
const strategyVersions = z.object({
  offset: z.string().regex(/^\d{1,9}$/).optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-9]\d|100)$/).optional(),
  template_id: z.uuid().optional(), version_id:z.uuid().optional(), keyword:z.string().max(128).optional(),
}).strict();
const strategyDraft = z.object({
  template_id: z.uuid().optional(), request_id: z.uuid(), definition: z.record(z.string(), z.unknown()),
}).strict();
const researchWindowPreview = z.object({ account_id: z.number().int().positive().max(2_147_483_647) }).loose();
const strategyReplay = z.object({ request: researchWindowPreview, strategy_version_id: z.uuid(),
  request_id: z.uuid(), validate: z.boolean().optional() }).strict();
const strategyResearch = strategyReplay.omit({ strategy_version_id: true, validate: true }).extend({ request: researchWindowPreview.extend({ capability_experiment_id: z.uuid().optional() }) });
const researchCancel = z.object({ account_id: z.number().int().positive().max(2_147_483_647), job_id: z.uuid() }).strict();
const snapshotsQuery = z.object({ account_id: z.string().regex(/^[1-9][0-9]{0,9}$/), source, symbol }).strict();
const strategyAccount = snapshotsQuery.pick({ account_id: true });
const numericQuery = z.string().regex(/^\d{1,10}$/);
const diagnosticSources=z.enum(["engine","research","professional","agent","execution","memory","matching","legacy_execution"]);
const diagnosticQuery=strategyAccount.extend({
    since: z.string().regex(/^\d{1,12}$/), limit: numericQuery.optional(),
    until:z.string().regex(/^\d{1,12}$/).optional(),offset:z.string().regex(/^\d{1,12}$/).optional(),
    source:diagnosticSources.optional(),
    level:z.enum(["INFO","WARNING","ERROR","SUCCESS"]).optional(),keyword:z.string().max(160).optional(),
  });
const strategyInitialization = strategyAccount.extend({ initialization_id: z.uuid() });
const strategyReviewVersion = strategyAccount.extend({ strategy_version_id: z.uuid() });
const strategyResearchJob = strategyAccount.extend({ job_id: z.uuid(), view: z.enum(["full", "status"]).optional() });
const evidenceQuery = snapshotsQuery.extend({ snapshot: z.uuid() });
const factorName = z.string().trim().min(1).max(100);
const factorHistoryQuery = chartQuery.extend({ name: factorName });
const newsHistoryQuery = chartQuery.pick({ end_time: true }).extend({ name: factorName });
const factorEffectivenessQuery = chartQuery.omit({ end_time: true }).extend({ name: factorName, forward_period: z.enum(FACTOR_FORWARD_PERIODS) });
const factorSnapshotsQuery = snapshotsQuery.extend({ period: chartQuery.shape.period, end_time: chartQuery.shape.end_time });
const materializeFactorHistory = chartQuery.omit({ end_time: true }).extend({
  names: z.array(factorName).min(1).max(20), start: z.number().int().positive(), end: z.number().int().positive(),
}).refine(({ start, end }) => start < end);
const expressionText = z.string().trim().min(1).max(500);
const expressionPreview = chartQuery.omit({ end_time: true }).extend({ expression: expressionText });
const expressionSave = z.object({
  id: z.number().int().positive().optional(), name: z.string().trim().max(100).regex(/^[A-Za-z][A-Za-z0-9_]*$/),
  expression: expressionText, description: z.string().trim().max(5000), is_active: z.boolean().optional(),
}).strict();
const expressionDelete = z.object({ id: z.number().int().positive().max(2_147_483_647) }).strict();
const adaptivePeriod = z.enum(["1m", "3m", "5m", "15m", "1h", "4h", "1d"]);
const recomputeFactorEffectiveness = z.object({
  source, symbol: symbol.refine((value) => value.length <= 20), period: adaptivePeriod,
  name: factorName.refine((value) => value.length <= 80),
}).strict();
const freezeFactorSnapshot = z.object({
  account_id: z.number().int().positive().max(2_147_483_647),
  source,
  symbol: symbol.refine((value) => value.length <= 30),
  period: adaptivePeriod.exclude(["1m"]),
  bar_end: z.number().int().positive().max(2_147_483_647),
  requirements: z.array(z.object({ name: factorName.refine((name) => name.length <= 80), period: adaptivePeriod }).strict()).min(1).max(64),
  request_id: z.uuid(),
}).strict();
const optionalSymbol = symbol.refine((value) => value.length <= 20).optional();
const signalId = z.number().int().positive().max(2_147_483_647);
const memoryRecall = z.object({ account_id: signalId, symbol: z.string().regex(/^[A-Z0-9]{1,20}$/), source,
  as_of: signalId, training_cutoff: signalId, limit: z.number().int().min(1).max(8).optional(), question: z.string().optional() }).strict();
const epochSeconds = z.number().int().min(1).max(253_402_300_799);
const epochQuery = z.string().regex(/^[1-9][0-9]{0,11}$/);
const equityInstrument = z.string().startsWith("US_EQUITY/").max(512);
const equityWindow = z.object({ account_id: signalId, instrument_id: equityInstrument, start: epochSeconds, end: epochSeconds }).strict();
const evidenceDate = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
const corporateActionWindow = equityWindow.omit({ start: true, end: true }).extend({
  start_date: evidenceDate, end_date: evidenceDate,
});
const equityResearch = equityWindow.extend({ roster_id: z.uuid().optional(), topic_key: z.enum(["ES01", "ES02", "ES03", "ES04", "ES05", "ES06", "ES07", "ES08", "ES09", "ES10"]),
  names: z.array(factorName).min(1).max(12), reference_instrument_id: equityInstrument.optional(),
  benchmark_instrument_id: equityInstrument.optional(), crypto_reference_source: source.optional(),
  crypto_reference_symbol: optionalSymbol, fee_rate: z.number().min(0).max(.01),
  slippage: z.number().min(0).max(.01), cost_source: z.string().min(1).max(500),
  research_goal: z.string().min(1).max(4500), research_mode: z.enum(["AI_DSL", "AI_PYTHON"]).optional(),
  strategy: z.record(z.string(), z.unknown()).optional(), capability_experiment_id: z.uuid().optional(),
});
const signalCondition = z.record(z.string(), z.unknown());
const signalDefinition = z.object({
  ...signalMarket,
  id: signalId.optional(), signal_name: z.string().trim().min(1).max(100),
  description: z.string().max(2000).nullable().optional(), trigger_condition: signalCondition,
  enabled: z.boolean(), exchange: source,
}).strict();
const signalPool = z.object({
  ...signalMarket,
  id: signalId.optional(), pool_name: z.string().trim().min(1).max(100),
  signal_ids: z.array(signalId).max(50), symbols: z.array(symbol).max(50),
  logic: z.enum(["AND", "OR"]), enabled: z.boolean(), exchange: source,
  source_type: z.enum(["market_signals", "wallet_tracking"]).optional(),
  source_config: z.object({
    addresses: z.array(z.string().regex(/^0x[0-9A-Fa-f]{40}$/)).min(1).max(50),
    event_types: z.array(z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/)).max(30).optional(),
  }).strict().optional(),
}).strict().refine((value) => value.source_type === "wallet_tracking"
  ? Boolean(value.source_config && value.exchange === "hyperliquid" && value.signal_ids.length === 0 && value.symbols.length === 0)
  : value.signal_ids.length > 0 && value.source_config === undefined);
const signalReplay = z.object({
  ...signalMarket,
  symbol, source, start: signalId, end: signalId, signal_id: signalId.optional(),
  pool_id: signalId.optional(), trigger_condition: signalCondition.optional(),
}).strict().refine((value) => [value.signal_id, value.pool_id, value.trigger_condition].filter(Boolean).length === 1);
const tradingRiskSettings = z.object({
  account_id: signalId, market_type:marketType.optional(),
  limits: z.object({ max_leverage: z.number().int().min(1).max(100), margin_per_entry: z.number().positive().max(1),
    margin_total: z.number().positive().max(1), position_portion_tolerance: z.number().min(0).max(1).optional(),
    entry_deviation: z.number().positive().max(.01), stop_min: z.number().positive().max(.1),
    take_profit_min: z.number().positive().max(1), stop_risk: z.number().positive().max(.4) }).strict(),
}).strict();
const connectionSave = z.object({
  id: signalId.optional(), name: z.string().trim().min(1).max(120), exchange: source,
  environment: z.literal("mainnet"), max_leverage: z.number().int().min(1).max(100),
  default_leverage: z.number().int().min(1).max(100),
  master_wallet_address: z.string().max(128).optional(), private_key: z.string().max(2048).optional(),
  api_key: z.string().max(2048).optional(), secret_key: z.string().max(2048).optional(),
}).strict();
const traderPeriod = z.enum(["3m", "5m", "15m", "1h", "4h", "1d"]);
const traderCreate = z.object({
  name: z.string().trim().min(1).max(100), initial_capital: z.number().positive().max(100_000_000),
  matching_timeframe: traderPeriod, exchange: source,engine_type:z.enum(["FACTOR_DRIVEN","CONFIG_DRIVEN"]).optional(),market_type:marketType.optional(),
}).strict();
const traderSettings = z.object({
  account_id: signalId, expected_revision: z.number().int().nonnegative(),
  symbols: z.array(z.string().regex(/^[A-Z0-9]{1,20}$/)).min(1).max(20), market_source: source,
  default_timeframe: traderPeriod, execution_timeframe: z.enum(["3m", "5m", "15m", "1h"]),
  max_wait_seconds: z.number().int().min(0).max(3600), min_score: z.number().min(0).max(1),
  min_improvement: z.number().min(0).max(1), cooldown_seconds: z.number().int().min(0).max(86400),
  auto_match:z.boolean().optional(), memory_enabled:z.boolean().optional(),
  symbol_overrides:z.record(z.string().regex(/^[A-Z0-9]{1,20}$/),traderPeriod).optional(),
}).strict();

const liveMandate = z.object({
  account_id: signalId, expected_revision: z.number().int().nonnegative(), exchange: source,
  enabled: z.boolean(), authorization: z.enum(["AUTO_LIVE","SHADOW_ONLY"]),
  limits: z.object({
    symbols: z.array(z.string().regex(/^[A-Z0-9]{1,20}$/)).max(20).optional(),
    max_trade_risk: z.number().positive().max(.05), max_daily_loss: z.number().positive().max(.2),
    max_drawdown: z.number().positive().max(.5), max_slippage: z.number().positive().max(.02),
    max_positions: z.number().int().min(1).max(20), max_orders_per_hour: z.number().int().min(1).max(100),
    max_consecutive_losses: z.number().int().min(1).max(20), cooldown_seconds: z.number().int().min(0).max(86400),
  }).strict(),
}).strict();

const quantWrites: Record<string, { upstream: string; body: z.ZodType<object>; account?: true }> = {
  "/api/quant/settings/connections/probe": {upstream:"/settings/connections/probe",body:z.object({
    service:z.enum(["postgresql","clickhouse","redis","gbrain"]),
    config:z.record(z.string(),z.union([z.string().max(2048),z.number().int(),z.boolean()]))
  }).strict()},
  "/api/quant/settings/connections": {upstream:"/settings/connections",body:z.object({
    config:z.record(z.string(),z.record(z.string(),z.union([z.string().max(2048),z.number().int(),z.boolean()])))
  }).strict()},
  "/api/quant/trading/live-mandate": { upstream: "/trading/live-mandate", body: liveMandate, account: true },
  "/api/quant/trading/protection-change": { upstream: "/trading/protection-change", account:true,
    body:z.object({account_id:signalId,root_id:z.uuid(),request_id:z.uuid(),
      expected_revision:z.number().int().nonnegative(),
      action:z.enum(["MOVE_STOP","ADJUST_TAKE_PROFIT"]),price:z.number().positive()}).strict() },
  "/api/quant/trading/emergency-stop": { upstream: "/trading/emergency-stop",
    body: z.object({account_id: signalId}).strict(), account: true },
  "/api/quant/trading/role-settings": { upstream:"/trading/role-settings",account:true,body:z.object({
    account_id:signalId,market_type:marketType.optional(),role:z.enum(["analysis","decision","news","reflection","research","approval"]),
    enabled:z.boolean(),timeout_seconds:z.number().int().min(1).max(3600),memory_read_enabled:z.boolean(),memory_write_enabled:z.boolean()}).strict() },
  "/api/quant/trading/market-profile-import": {upstream:"/trading/market-profile-import",account:true,body:z.object({
    account_id:signalId,role:z.enum(["analysis","decision"]),model_id:signalId.nullable(),expected_revision:z.number().int().nonnegative()}).strict()},
  "/api/quant/trading/market-profile": { upstream:"/trading/market-profile",account:true,body:z.object({
    account_id:signalId,expected_revision:z.number().int().nonnegative(),
    timeframes:z.record(z.string(),z.object({enabled:z.boolean(),kline_count:z.number().int().min(1).max(200)}).strict()),
    data_points:z.array(z.string()).min(1).max(64),role:z.enum(["analysis","decision"]).optional(),
    record_limits:z.record(z.string(),z.number().int()).optional(),evidence:z.object({enabled:z.boolean(),max_kline_count:z.number().int().min(1).max(100)}).strict().optional(),top_factors:z.object({period:z.enum(["3m","15m","1h","4h"]),forward_period:z.enum(["1h","4h","12h","24h"]),top_n:z.union([z.literal(3),z.literal(5),z.literal(10)])}).strict().optional()}).strict() },
  "/api/quant/trading/trader-rename": { upstream:"/trading/trader-rename",body:z.object({account_id:signalId,name:z.string().trim().min(1).max(100)}).strict(),account:true },
  "/api/quant/trading/classic-settings": {upstream:"/trading/classic-settings",account:true,body:z.object({
    account_id:signalId,price_threshold:z.number().positive().max(10),trigger_interval:z.number().int().min(30).max(86400),
    scheduled_trigger_enabled:z.boolean(),signal_pool_ids:z.array(signalId).max(100),exchange:source}).strict()},
  "/api/quant/trading/dashboard-visibility": {upstream:"/trading/dashboard-visibility",account:true,body:z.object({account_id:signalId,show_on_dashboard:z.boolean()}).strict()},
  "/api/quant/trading/cognition-preview": {upstream:"/trading/cognition-preview",account:true,body:z.object({account_id:signalId,role:z.enum(["analysis","decision"]),symbol:z.string().regex(/^[A-Z0-9]{1,20}$/),request_id:z.uuid()}).strict()},
  "/api/quant/trading/account-deletion-prepare": {upstream:"/trading/account-deletion-prepare",account:true,body:z.object({account_id:signalId,expected_fingerprint:z.string().regex(/^[0-9a-f]{64}$/),request_id:z.uuid()}).strict()},
  "/api/quant/trading/account-deletion-confirm": {upstream:"/trading/account-deletion-confirm",account:true,body:z.object({account_id:signalId,expected_fingerprint:z.string().regex(/^[0-9a-f]{64}$/)}).strict()},
  "/api/quant/trading/account-deletion-retry": {upstream:"/trading/account-deletion-retry",account:true,body:z.object({cleanup_id:z.string().regex(/^data[.]deletion[.]cleanup[.][0-9a-f-]{36}$/)}).strict()},
  "/api/quant/trading/trader-create": { upstream: "/trading/trader-create", body: traderCreate, account: true },
  "/api/quant/trading/trader-settings": { upstream: "/trading/trader-settings", body: traderSettings, account: true },
  "/api/quant/trading/risk-settings": { upstream: "/trading/risk-settings", body: tradingRiskSettings, account: true },
  "/api/quant/trading/connection-save": { upstream: "/trading/connection-save", body: connectionSave, account: true },
  "/api/quant/trading/connection-link": { upstream: "/trading/connection-link", body: z.object({ id: signalId, account_id: signalId, bind: z.boolean() }).strict(), account: true },
  "/api/quant/trading/connection-remove": { upstream: "/trading/connection-remove", body: expressionDelete, account: true },
  "/api/quant/trading/connection-probe": { upstream: "/trading/connection-probe", body: expressionDelete, account: true },
  "/api/quant/trading/verify-identity": { upstream: "/trading/verify-identity",
    body: z.object({ account_id: signalId, exchange: source }).strict(), account: true },
  "/api/quant/trading/review-risk": { upstream: "/trading/review-risk", body: z.object({
    account_id: signalId, source, symbol, snapshot_id: z.string().trim().min(1).max(160),
  }).strict(), account: true },
  "/api/quant/trading/review-order": { upstream: "/trading/review-order", body: z.object({
    account_id: signalId, id: z.uuid(),
  }).strict(), account: true },
  "/api/quant/trading/cancel-entry": { upstream: "/trading/cancel-entry", body: z.object({
    account_id: signalId, id: z.uuid(), expected_revision: z.number().int().nonnegative(),
    reason: z.string().trim().min(1).max(1200),
  }).strict(), account: true },
  "/api/quant/strategy/draft": { upstream: "/strategy/draft", body: strategyDraft, account: true },
  "/api/quant/strategy/research-window-preview": { upstream: "/strategy/research-window-preview", body: researchWindowPreview, account: true },
  "/api/quant/strategy/backtest": { upstream: "/strategy/backtest", body: strategyReplay, account: true },
  "/api/quant/strategy/revalidate": { upstream: "/strategy/revalidate", account: true,
    body: z.object({ account_id: signalId, strategy_version_id: z.uuid(), request_id: z.uuid(),
      expected_evaluation_id: z.uuid().optional(), expected_risk_policy_version: z.string().regex(/^[0-9a-f]{64}$/).optional(),
      request: researchWindowPreview.optional() }).strict() },
  "/api/quant/strategy/python-experiment-hide": { upstream: "/strategy/python-experiment-hide", account: true,
    body: z.object({ account_id: signalId, experiment_id: z.uuid() }).strict() },
  "/api/quant/strategy/research-capability-governance": { upstream: "/strategy/research-capability-governance", account: true,
    body: z.object({ account_id: signalId, experiment_id: z.uuid(), action: z.enum(["deprecate", "mark_needs_revision", "merge", "restore"]),
      reason: z.string().min(1).max(500), evidence_refs: z.array(z.string().min(1).max(120)).max(16).optional(),
      target_experiment_id: z.uuid().optional(), actor_role: z.string().min(1).max(40).optional() }).strict() },
  "/api/quant/strategy/research-cancel": { upstream: "/strategy/research-cancel", body: researchCancel, account: true },
  "/api/quant/strategy/research-resume": { upstream: "/strategy/research-resume", body: researchCancel, account: true },
  "/api/quant/strategy/research-campaign-start": { upstream: "/strategy/research-campaign-start", account: true,
    body: researchCancel.omit({ job_id: true }).extend({ request_key: z.uuid() }) },
  "/api/quant/strategy/research-campaign-finalize": { upstream: "/strategy/research-campaign-finalize", account: true,
    body: researchCancel.omit({ job_id: true }).extend({ campaign_id: z.uuid(), accept_interrupted: z.boolean().optional() }) },
  "/api/quant/strategy/classic-backtest": { upstream: "/strategy/classic-backtest", account: true,
    body: z.object({ account_id: signalId, binding_id: signalId,
      start_time_ms: z.number().int().positive(), end_time_ms: z.number().int().positive(),
      initial_balance: z.number().positive(), slippage_percent: z.number().min(0).lt(100),
      fee_rate: z.number().min(0).lt(100), request_key: z.string().min(1).max(120) }).strict() },
  "/api/quant/strategy/research-schedule": { upstream: "/strategy/research-schedule",
    body: z.object({ account_id: signalId, expected_revision: z.number().int().nonnegative(),
      enabled: z.boolean(), interval_hours: z.number().int().min(1).max(168),
      research_topic_count: z.number().int().min(1).max(8) }).strict(), account: true },
  "/api/quant/strategy/research-configuration": { upstream: "/strategy/research-configuration",
    body: z.object({ account_id: signalId, market_type: marketType.optional(), expected_revision: z.string().regex(/^[0-9a-f]{64}$/),
      resources: z.record(z.string(),z.unknown()).optional(), research: z.record(z.string(),z.unknown()).optional(),
      topics: z.record(z.string(),z.unknown()).optional(), factor_pool: z.record(z.string(),z.unknown()).optional(),
      initialization: z.record(z.string(),z.unknown()).optional(), approval: z.record(z.string(),z.unknown()).optional() }).strict(), account: true },
  "/api/quant/strategy/research-submit": { upstream: "/strategy/research-submit", body: strategyResearch, account: true },
  "/api/quant/strategy/review-research": { upstream: "/strategy/review-research",
    body: z.object({ account_id: signalId, review_id: z.uuid() }).strict(), account: true },
  "/api/quant/strategy/review": { upstream: "/strategy/review",
    body: z.object({ account_id: signalId, strategy_version_id: z.uuid(), market_type: marketType.optional(),
      formal: z.boolean().optional(), live_evidence_hash: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(), account: true },
  "/api/quant/strategy/match": { upstream: "/strategy/match", body: z.object({
    account_id: signalId, source, symbol: z.string().regex(/^[A-Z0-9]{1,20}$/),
  }).strict(), account: true },
  "/api/quant/strategy/initialization-start": { upstream: "/strategy/initialization-start", body:
    z.object({ account_id: signalId, target_template_count: z.number().int().min(1).max(500), request_id: z.uuid() }).strict(), account: true },
  "/api/quant/strategy/initialization-cancel": { upstream: "/strategy/initialization-cancel", body:
    z.object({ account_id: signalId, initialization_id: z.uuid() }).strict(), account: true },
  "/api/quant/memory/recall": { upstream: "/memory/recall", body: memoryRecall, account: true },
  "/api/quant/memory/revoke": {upstream:"/memory/revoke",body:z.object({account_id:signalId,memory_id:z.uuid()}).strict(),account:true},
  "/api/quant/memory/retire-index": { upstream: "/memory/retire-index", body: z.object({ account_id: signalId, request_id: z.uuid().optional() }).strict(), account: true },
  "/api/quant/memory/research-candidate": { upstream: "/memory/research-candidate", body: researchCancel, account: true },
  "/api/quant/news/equity-corporate-actions/collect": { upstream: "/news/equity-corporate-actions/collect",
    account: true, body: corporateActionWindow },
  "/api/quant/strategy/equity-holdout": { upstream: "/strategy/equity-holdout", account: true,
    body: equityWindow.omit({ instrument_id: true }).extend({ strategy_version_id: z.uuid(), request_id: z.uuid() }) },
  "/api/quant/strategy/equity-holdout/run": { upstream: "/strategy/equity-holdout/run", account: true,
    body: z.strictObject({ account_id: signalId, holdout_id: z.uuid(), retry: z.boolean().optional(), retry_job_id: z.uuid().optional() }) },
  "/api/quant/strategy/equity-research": { upstream: "/strategy/equity-research", account: true,
    body: z.union([z.object({ request_id: z.uuid(), request: equityResearch }).strict(),
      z.object({ request_id: z.uuid(), account_id: signalId }).strict()]) },
  "/api/quant/news/equity-sec/collect": { upstream: "/news/equity-sec/collect", body: equityWindow, account: true },
  "/api/quant/factors/equity/roster": { upstream: "/factors/equity/roster", account: true,
    body: z.strictObject({ account_id: signalId, request_id: z.uuid(), member_ids: z.array(equityInstrument).min(3).max(24) }) },
  "/api/quant/factors/equity/evidence": { upstream: "/factors/equity/evidence", account: true,
    body: equityWindow.extend({ names: z.array(factorName).min(1).max(50), roster_id: z.uuid().optional(),
      reference_instrument_id: equityInstrument.optional(), benchmark_instrument_id: equityInstrument.optional(),
      crypto_reference_source: source.optional(), crypto_reference_symbol: optionalSymbol }) },
  "/api/quant/news/macro": { upstream: "/news/macro", body: z.object({ account_id: signalId.optional(),
    hours: z.number().int().min(1).max(168).optional(), retry_job_id: z.uuid().optional() }).strict(), account: true },
  "/api/quant/news/macro-schedule": { upstream: "/news/macro-schedule", body: z.object({ account_id: signalId.optional(), enabled: z.boolean(),
    interval_hours: z.number().int().min(1).max(168), expected_revision: z.number().int().min(0).max(2_147_483_647),
    source_domains: z.array(z.string().min(1).max(253).regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/)).max(30).optional() }).strict(), account: true },
  "/api/quant/factors/batch-compute": {upstream:"/factors/batch-compute",account:true,body:z.object({source,period:z.enum(["3m","15m","1h","4h","1d"])}).strict()},
  "/api/quant/factors/materialize": { upstream: "/factors/materialize", body: materializeFactorHistory },
  "/api/quant/factors/expression-preview": { upstream: "/factors/expression-preview", body: expressionPreview },
  "/api/quant/factors/expression-save": { upstream: "/factors/expression-save", body: expressionSave },
  "/api/quant/factors/expression-delete": { upstream: "/factors/expression-delete", body: expressionDelete },
  "/api/quant/trading/experience-validation": {upstream:"/trading/experience-validation",account:true,body:z.object({
    account_id:signalId,source_episode_id:z.uuid().optional(),rule:z.object({
      symbol:z.string().regex(/^[A-Z0-9]{1,20}$/),timeframe:z.enum(["3m","15m","1h","4h"]),
      conditions:z.array(z.object({field:z.enum(["ema20_deviation","ema50_deviation","rsi14","atr14","macd_histogram","price_atr","price_range_atr","volume_ratio_20","return_10","cvd_ratio","oi_delta"]),operator:z.enum(["gt","gte","lt","lte","eq"]),threshold:z.number()}).strict()).min(1).max(4),
      direction:z.enum(["long","short"]),entry:z.literal("market"),horizon_seconds:z.number().int().min(60).max(86400).multipleOf(60),
      fee_bps:z.number().min(0).max(1000),slippage_bps:z.number().min(0).max(1000),
      take_profit_fraction:z.number().positive().max(1).nullable().optional(),stop_loss_fraction:z.number().positive().lt(1).nullable().optional()
    }).strict()}).strict()},
  "/api/quant/trading/experience-validation/run": {upstream:"/trading/experience-validation/run",account:true,body:z.object({account_id:signalId,task_id:z.uuid()}).strict()},
  "/api/quant/trading/experience-validation/publish": {upstream:"/trading/experience-validation/publish",account:true,body:z.object({account_id:signalId,task_id:z.uuid()}).strict()},
  "/api/quant/assistant/report": {upstream:"/assistant/report",account:true,body:z.object({account_id:signalId,request_id:z.uuid(),kind:z.enum(["signal","attribution"]),source,symbol:z.string().max(20),period:z.string().max(12),days:z.union([z.literal(1),z.literal(3),z.literal(7),z.literal(14),z.literal(30)]),metrics:z.array(z.string().max(100)).max(6),question:z.string().trim().min(1).max(2000),previous_id:z.uuid().optional()}).strict()},
  "/api/quant/assistant/draft-preview": {upstream:"/assistant/draft-preview",account:true,body:z.object({account_id:signalId,job_id:z.uuid(),index:z.number().int().min(0).max(2)}).strict()},
  "/api/quant/assistant/draft-save": {upstream:"/assistant/draft-save",account:true,body:z.object({account_id:signalId,job_id:z.uuid(),index:z.number().int().min(0).max(2)}).strict()},
  "/api/quant/signals/definition": { upstream: "/signals/definition", body: signalDefinition },
  "/api/quant/signals/pool": { upstream: "/signals/pool", body: signalPool },
  "/api/quant/signals/delete": { upstream: "/signals/delete", body: z.object({ ...signalMarket, id: signalId, kind: z.enum(["signal", "pool"]) }).strict() },
  "/api/quant/signals/replay": { upstream: "/signals/replay", body: signalReplay },
  "/api/quant/factors/snapshot-freeze": { upstream: "/factors/snapshot-freeze", body: freezeFactorSnapshot, account: true },
  "/api/quant/factors/effectiveness-recompute": { upstream: "/factors/effectiveness-recompute", body: recomputeFactorEffectiveness },
  "/api/quant/collection/equity-backfill": {upstream:"/collection/equity-backfill",body:z.object({market_type:z.literal("US_EQUITY"),instrument_id:z.string().min(1).max(512).optional(),days:z.union([z.literal(0),z.literal(1),z.literal(3),z.literal(7),z.literal(30),z.literal(90),z.literal(180),z.literal(365)])}).strict()},
  "/api/quant/collection/equity-config": {upstream:"/collection/equity-config",body:z.object({market_type:z.literal("US_EQUITY"),instrument_ids:z.array(z.string().min(1).max(512)).max(25),retention_days:z.union([z.literal(7),z.literal(30),z.literal(90),z.literal(180),z.literal(365),z.literal(730)])}).strict()},
  "/api/quant/collection/equity-recent": {upstream:"/collection/equity-recent",body:z.object({market_type:z.literal("US_EQUITY")}).strict()},
  "/api/quant/collection/equity-symbols-refresh": {upstream:"/collection/equity-symbols-refresh",body:z.object({market_type:z.literal("US_EQUITY")}).strict()},
  "/api/quant/collection/equity-retention-cleanup": {upstream:"/collection/equity-retention-cleanup",body:z.object({market_type:z.literal("US_EQUITY"),retention_days:z.union([z.literal(7),z.literal(30),z.literal(90),z.literal(180),z.literal(365),z.literal(730)])}).strict()},
  "/api/quant/collection/backfill": { upstream: "/collection/backfill", body: backfillRequest },
  "/api/quant/collection/recent": { upstream: "/collection/recent", body: collectionSource },
  "/api/quant/collection/retention-cleanup": { upstream: "/collection/retention-cleanup", body: collectionRetention },
  "/api/quant/collection/control": { upstream: "/collection/control", body: z.object({market_type: marketType, enabled: z.boolean()}).strict() },
  "/api/quant/collection/config": { upstream: "/collection/config", body: collectionConfig },
  "/api/quant/collection/symbols-refresh": { upstream: "/collection/symbols-refresh", body: collectionSource },
};

const pagedAccount = strategyAccount.extend({ limit: numericQuery.optional(), offset: numericQuery.optional() });
const researchList = pagedAccount.extend({
  state: z.string().max(48).optional(), mode: z.string().max(100).optional(), symbol: symbol.optional(),
  keyword: z.string().max(128).optional(), since: numericQuery.optional(), until: numericQuery.optional(),
});

const quantPaths: Record<string, { upstream: string; query: z.ZodType<Record<string, unknown>>; account?: true | "ifLinked" }> = {
  "/api/quant/trading/records": { upstream:"/trading/records", account:true, query:strategyAccount.extend({
    market_type:marketType, source:z.string().max(48).optional(), symbol:symbol.optional(),
    start:numericQuery, end:numericQuery, filters:z.string().max(120).optional(), keyword:z.string().max(128).optional(),
    limit:numericQuery.optional(), offset:numericQuery.optional(), record_key:z.string().max(180).optional(), reference:z.string().max(180).optional(),
  }) },
  "/api/quant/trading/market-profile-inputs": {upstream:"/trading/market-profile-inputs",query:strategyAccount,account:true},
  "/api/quant/trading/market-profile": { upstream:"/trading/market-profile",query:strategyAccount.extend({role:z.enum(["analysis","decision"]).optional()}),account:true },
  "/api/quant/trading/account-deletion-receipts": {upstream:"/trading/account-deletion-receipts",query:z.object({}).strict(),account:true},
  "/api/quant/trading/account-deletion-dependencies": {upstream:"/trading/account-deletion-dependencies",query:strategyAccount,account:true},
  "/api/quant/trading/overview": { upstream:"/trading/overview",query:emptyQuery,account:true },
  "/api/quant/trading/equity-review": {upstream:"/trading/equity-review",query:strategyAccount.extend({plan_id:z.uuid()}),account:true},
  "/api/quant/trading/equity-portfolio": {upstream:"/trading/equity-portfolio",query:strategyAccount.extend({market_type:z.literal("US_EQUITY")}),account:true},
  "/api/quant/trading/risk-settings": {upstream:"/trading/risk-settings",query:strategyAccount.extend({market_type:marketType.optional()}),account:true},
  "/api/quant/trading/portfolio": { upstream: "/trading/portfolio", query: strategyAccount, account: true },
  "/api/quant/trading/portfolio-stream": { upstream: "/trading/portfolio-stream", query: strategyAccount, account: true },
  "/api/quant/trading/overview-stream": { upstream: "/trading/overview-stream", query: emptyQuery, account: true },
  "/api/quant/trading/legacy-bridge-history": {upstream:"/trading/legacy-bridge-history",query:strategyAccount.extend({offset:numericQuery.optional(),limit:z.string().regex(/^(?:[1-9]|[1-9]\d|100)$/).optional()}),account:true},
  "/api/quant/trading/cognition-previews": {upstream:"/trading/cognition-previews",account:true,query:strategyAccount.extend({job_id:z.uuid().optional()})},
  "/api/quant/trading/role-settings": { upstream: "/trading/role-settings", query: strategyAccount.extend({market_type: marketType}), account: true },
  "/api/quant/trading/trader": { upstream: "/trading/trader", query: strategyAccount, account: true },
  "/api/quant/trading/market-capital": {upstream:"/trading/market-capital",query:strategyAccount.partial(),account:true},
  "/api/quant/trading/market-risk": {upstream:"/trading/market-risk",query:strategyAccount.partial().extend({market_type:marketType.optional()}),account:true},
  "/api/quant/trading/risk": { upstream: "/trading/risk", query: strategyAccount, account: true },
  "/api/quant/trading/experience-validation": {upstream:"/trading/experience-validation",account:true,query:strategyAccount},
  "/api/quant/trading/reflection-review": {upstream:"/trading/reflection-review",account:true,query:strategyAccount.extend({symbol:symbol.optional()})},
  "/api/quant/trading/classic-attribution": {upstream:"/trading/classic-attribution",account:true,query:strategyAccount.extend({source,days:numericQuery.optional(),outcome:z.enum(["all","wins","losses"]).optional()})},
  "/api/quant/trading/attribution": { upstream: "/trading/attribution", query: strategyAccount, account: true },
  "/api/quant/trading/connections": { upstream: "/trading/connections", query: catalogQuery, account: true },
  "/api/quant/trading/positions": { upstream: "/trading/positions", query: strategyAccount.extend({ source: source.optional(), symbol: symbol.optional() }), account: true },
  "/api/quant/trading/positions-stream": { upstream: "/trading/positions-stream", query: strategyAccount.extend({ source: source.optional(), symbol: symbol.optional() }), account: true },
  "/api/quant/strategy/templates": { upstream: "/strategy/templates", query: emptyQuery },
  "/api/quant/strategy/versions": { upstream: "/strategy/versions", query: strategyVersions, account: true },
  "/api/quant/strategy/rankings": { upstream:"/strategy/rankings",account:true,
    query:pagedAccount.extend({source,symbol,factor_limit:numericQuery.optional(),factor_offset:numericQuery.optional(),period:z.enum(["3m","15m","1h","4h"]),
      forward_period:z.enum(["1h","4h","12h","24h"]),sort_by:z.enum(["icir","ic_mean","win_rate","sample_count"])}) },
  "/api/quant/strategy/evidence": { upstream: "/strategy/evidence",
    query: strategyAccount.extend({ source:source.optional(),symbol:symbol.optional(),version_id:z.uuid().optional(),
      review_limit:numericQuery.optional(),review_offset:numericQuery.optional(),match_limit:numericQuery.optional(),
      match_offset:numericQuery.optional(),active_limit:numericQuery.optional(),active_offset:numericQuery.optional() }), account: true },
  "/api/quant/strategy/entry-pool": { upstream: "/strategy/entry-pool",
    query: strategyAccount.extend({ source, symbol: z.string().regex(/^[A-Z0-9]{1,20}$/),
      execution_mode: z.enum(["SHADOW","LIVE"]).optional() }), account: true },
  "/api/quant/trading/plan-evidence": { upstream: "/trading/plan-evidence", query: strategyAccount, account: true },
  "/api/quant/trading/review-order": { upstream: "/trading/review-order",
    query: strategyAccount.extend({ id: z.uuid() }), account: true },
  "/api/quant/strategy/match-preview": { upstream: "/strategy/match-preview",
    query: strategyAccount.extend({ source, symbol: z.string().regex(/^[A-Z0-9]{1,20}$/) }), account: true },
  "/api/quant/strategy/review-discussion": { upstream: "/strategy/review-discussion",
    query: strategyAccount.extend({ review_id: z.uuid(), market_type: marketType.optional() }), account: true },
  "/api/quant/strategy/review-readiness": { upstream: "/strategy/review-readiness", query: strategyReviewVersion, account: true },
  "/api/quant/strategy/revalidation": { upstream: "/strategy/revalidation", query: strategyReviewVersion, account: true },
  "/api/quant/strategy/initializations": { upstream: "/strategy/initializations", query: pagedAccount, account: true },
  "/api/quant/strategy/initialization": { upstream: "/strategy/initialization", query: strategyInitialization, account: true },
  "/api/quant/strategy/research-jobs": { upstream: "/strategy/research-jobs", query: researchList.extend({ summary: z.enum(["true", "false"]).optional(), overview: z.enum(["true", "false"]).optional() }), account: true },
  "/api/quant/strategy/research-campaigns": { upstream: "/strategy/research-campaigns", query: pagedAccount, account: true },
  "/api/quant/strategy/classic-bindings": { upstream: "/strategy/classic-bindings", query: strategyAccount, account: true },
  "/api/quant/strategy/classic-backtests": { upstream: "/strategy/classic-backtests",
    query: strategyAccount.extend({ limit: z.string().regex(/^(?:[1-9]|[1-9]\d|100)$/).optional(), offset: numericQuery.optional() }), account: true },
  "/api/quant/strategy/classic-backtest": { upstream: "/strategy/classic-backtest",
    query: strategyAccount.extend({ run_id: z.string().regex(/^[1-9][0-9]{0,9}$/),
      limit: z.string().regex(/^(?:[1-9]|[1-9]\d|1\d\d|200)$/).optional(), offset: numericQuery.optional() }), account: true },
  "/api/quant/strategy/research-schedule": { upstream: "/strategy/research-schedule", query: strategyAccount, account: true },
  "/api/quant/strategy/research-configuration": { upstream: "/strategy/research-configuration", query: strategyAccount.extend({ market_type: marketType.optional() }), account: true },
  "/api/quant/strategy/python-lab": { upstream: "/strategy/python-lab", query: strategyAccount.extend({
    offset: numericQuery.optional(), limit: z.string().regex(/^(?:[1-9]|[1-9]\d|100)$/).optional(),
    query: z.string().max(200).optional(), state: z.enum(["ALL", "RUNNING", "COMPLETED", "FAILED"]).optional(),
  }), account: true },
  "/api/quant/strategy/python-experiment": { upstream: "/strategy/python-experiment",
    query: strategyAccount.extend({ experiment_id: z.uuid() }), account: true },
  "/api/quant/strategy/research-capabilities": { upstream: "/strategy/research-capabilities",
    query: strategyAccount.extend({ market_type: marketType.optional(), topic_key: z.string().max(80).optional(),
      include_deprecated: z.enum(["true", "false"]).optional(), limit: z.string().regex(/^(?:[1-9]|[1-9]\d|100)$/).optional() }), account: true },
  "/api/quant/strategy/python-artifacts": {upstream:"/strategy/python-artifacts",query:strategyAccount.extend({experiment_id:z.uuid()}),account:true},
  "/api/quant/strategy/python-artifact-preview": {upstream:"/strategy/python-artifact-preview",query:strategyAccount.extend({experiment_id:z.uuid(),name:z.enum(["research.py","manifest.json","result.json","stdout.log","stderr.log","done.json","diagnostics.json"])}),account:true},
  "/api/quant/strategy/python-artifact": { upstream: "/strategy/python-artifact",
    query: strategyAccount.extend({ experiment_id: z.uuid(),
      name: z.enum(["research.py", "manifest.json", "result.json", "stdout.log", "stderr.log", "done.json", "diagnostics.json"]),
    }), account: true },
  "/api/quant/strategy/research-job": { upstream: "/strategy/research-job", query: strategyResearchJob, account: true },
  "/api/quant/market/instrument-data": {upstream:"/market/instrument-data",query:equityInstrumentDataQuery},
  "/api/quant/market/session": {upstream:"/market/session",query:z.object({market_type:marketType,instrument_id:z.string().min(1).max(512),at:z.string().regex(/^[1-9][0-9]{0,11}$/).optional(),known_at:z.string().regex(/^[1-9][0-9]{0,11}$/).optional()}).strict()},
  "/api/quant/market/instruments": { upstream: "/market/instruments", query: instrumentCatalogQuery },
  "/api/quant/market/catalog": { upstream: "/market/catalog", query: catalogQuery },
  "/api/quant/collection/equity-status": {upstream:"/collection/equity-status",query:z.object({market_type:z.literal("US_EQUITY"),instrument_id:z.string().min(1).max(512).optional(),days:z.enum(["1","7","30"]).optional()}).strict()},
  "/api/quant/collection/status": { upstream: "/collection/status", query: collectionQuery },
  "/api/quant/collection/timeline": { upstream: "/collection/timeline", query: snapshotsQuery.omit({ symbol: true }), account: true },
  "/api/quant/collection/snapshot-location": {upstream:"/collection/snapshot-location",query:strategyAccount.extend({snapshot:z.uuid()}),account:true},
  "/api/quant/collection/snapshot-evidence": {upstream:"/collection/snapshot-evidence",query:evidenceQuery,account:true},
  "/api/quant/collection/run-evidence": {upstream:"/collection/run-evidence",query:strategyAccount.extend({run_id:z.uuid()}),account:true},
  "/api/quant/collection/timeline-detail": { upstream: "/collection/timeline-detail", query: evidenceQuery, account: true },
  "/api/quant/market/intelligence": {upstream:"/market/intelligence",query:chartQuery.extend({symbols:z.string().max(490).optional()})},
  "/api/quant/market/intelligence-stream": {upstream:"/market/intelligence-stream",query:chartQuery.omit({end_time:true}).extend({symbols:z.string().max(490).optional()})},
  "/api/quant/market/chart": { upstream: "/market/chart", query: chartQuery },
  "/api/quant/market/regime": { upstream: "/market/regime", query: regimeQuery },
  "/api/quant/market/live": { upstream: "/market/live", query: liveMarketQuery },
  "/api/quant/market/ticker": { upstream: "/market/ticker", query: liveMarketQuery },
  "/api/quant/market/context": { upstream: "/market/context", query: regimeQuery },
  "/api/quant/settings/runtime": {upstream:"/settings/runtime",query:emptyQuery},
  "/api/quant/settings/services": {upstream:"/settings/services",query:emptyQuery},
  "/api/quant/settings/compatibility": {upstream:"/settings/compatibility",query:emptyQuery},
  "/api/quant/settings/connections": {upstream:"/settings/connections",query:emptyQuery},
  "/api/quant/accounts": { upstream: "/accounts", query: accountsQuery, account: true },
  "/api/quant/diagnostics/system": {upstream:"/diagnostics/system",query:z.object({level:z.enum(["INFO","WARNING","ERROR"]).optional(),category:z.enum(["price_update","system_error","system_event"]).optional(),keyword:z.string().max(160).optional(),limit:numericQuery.optional()}).strict()},
  "/api/quant/diagnostics": {upstream:"/diagnostics",query:diagnosticQuery,account:true},
  "/api/quant/diagnostics/stream": {upstream:"/diagnostics/stream",query:diagnosticQuery,account:true},
  "/api/quant/diagnostics/detail": {upstream:"/diagnostics/detail",query:strategyAccount.extend({source:diagnosticSources,id:z.string().min(1).max(100)}),account:true},
  "/api/quant/market/snapshots": { upstream: "/market/snapshots", query: snapshotsQuery, account: true },
  "/api/quant/market/evidence": { upstream: "/market/evidence", query: evidenceQuery, account: true },
  "/api/quant/factors/catalog": { upstream: "/factors/catalog", query: z.object({ include_inactive: z.literal("1").optional() }).strict(), account: "ifLinked" },
  "/api/quant/news/equity-corporate-actions": { upstream: "/news/equity-corporate-actions", account: true,
    query: strategyAccount.extend({ instrument_id: equityInstrument, start_date: evidenceDate, end_date: evidenceDate,
      as_of: epochQuery.optional(), offset: numericQuery.optional(), limit: numericQuery.optional() }) },
  "/api/quant/strategy/equity-research": { upstream: "/strategy/equity-research", account: true, query: researchList.extend({ job_id: z.uuid().optional() }) },
  "/api/quant/strategy/equity-holdout": { upstream: "/strategy/equity-holdout", account: true,
    query: strategyAccount.extend({ holdout_id: z.uuid().optional(), strategy_version_id: z.uuid().optional() }) },
  "/api/quant/strategy/equity-review-readiness": { upstream: "/strategy/equity-review-readiness", account: true,
    query: strategyAccount.extend({ strategy_version_id: z.uuid() }) },
  "/api/quant/strategy/equity-versions": { upstream: "/strategy/equity-versions", account: true,
    query: strategyAccount.extend({ instrument_id: equityInstrument.optional(), version_id:z.uuid().optional(), keyword:z.string().max(128).optional(), offset: numericQuery.optional(),
      limit: numericQuery.optional() }) },
  "/api/quant/news/equity-events": { upstream: "/news/equity-events", account: true,
    query: strategyAccount.extend({ instrument_id: equityInstrument, start: epochQuery, end: epochQuery,
      as_of: epochQuery.optional(), offset: numericQuery.optional(), limit: numericQuery.optional() }) },
  "/api/quant/news/equity-sec": { upstream: "/news/equity-sec", account: true,
    query: strategyAccount.extend({ instrument_id: equityInstrument, start: epochQuery, end: epochQuery,
      as_of: epochQuery.optional(), kind: z.enum(["filing", "fundamental"]).optional(),
      offset: z.string().regex(/^[0-9]{1,6}$/).optional(), limit: numericQuery.optional() }) },
  "/api/quant/factors/equity/roster": { upstream: "/factors/equity/roster", account: true,
    query: strategyAccount.extend({ roster_id: z.uuid() }) },
  "/api/quant/factors/equity/rosters": { upstream: "/factors/equity/rosters", account: true,
    query: strategyAccount.extend({ offset: numericQuery.optional(), limit: numericQuery.optional() }) },
  "/api/quant/factors/equity/catalog": { upstream: "/factors/equity/catalog", query: emptyQuery },
  "/api/quant/strategy/research-topics": { upstream: "/strategy/research-topics", account: true,
    query: strategyAccount.extend({ market_type: marketType.optional(), instrument_id: z.string().min(1).max(512).optional() }) },
  "/api/quant/news/articles": { upstream: "/news/articles", query: z.object({ symbol: optionalSymbol, source: z.string().max(255).optional(),
    sentiment: z.enum(["bullish", "bearish", "neutral"]).optional(), hours: numericQuery.optional(), offset: numericQuery.optional(), limit: numericQuery.optional() }).strict() },
  "/api/quant/news/macro": { upstream: "/news/macro", query: strategyAccount.partial().extend({ symbol: optionalSymbol, limit: numericQuery.optional() }), account: true },
  "/api/quant/news/macro-jobs": { upstream: "/news/macro-jobs", query: strategyAccount.partial(), account: true },
  "/api/quant/news/macro-schedule": { upstream: "/news/macro-schedule", query: strategyAccount.partial(), account: true },
  "/api/quant/news/market-context": { upstream: "/news/market-context", query: z.object({ symbol, source,
    hours: numericQuery.optional() }).strict() },
  "/api/quant/signals/catalog": { upstream: "/signals/catalog", query: z.strictObject(signalMarket) },
  "/api/quant/assistant/reports": {upstream:"/assistant/reports",account:true,query:strategyAccount.extend({kind:z.enum(["signal","attribution"])})},
  "/api/quant/assistant/legacy": {upstream:"/assistant/legacy",account:true,query:z.object({kind:z.enum(["signal","attribution"]),conversation:numericQuery.optional()}).strict()},
  "/api/quant/signals/statistics": {upstream:"/signals/statistics",query:z.object({...signalMarket,source,symbol:symbol.optional(),pool_id:numericQuery.optional(),signal_id:numericQuery.optional()}).strict()},
  "/api/quant/signals/account-bindings": {upstream:"/signals/account-bindings",account:true,query:z.object({source}).strict()},
  "/api/quant/signals/states": { upstream: "/signals/states", query: collectionSource.extend(signalMarket) },
  "/api/quant/signals/wallet-status": { upstream: "/signals/wallet-status", query: emptyQuery },
  "/api/quant/memory/history": { upstream: "/memory/history", query: strategyAccount.extend({ memory_id: z.uuid().optional() }), account: true },
  "/api/quant/memory/cleanup-status": { upstream: "/memory/cleanup-status", query: strategyAccount.extend({ check_remote: z.enum(["true", "false"]).optional() }), account: true },
  "/api/quant/signals/history": { upstream: "/signals/history", query: z.object({ ...signalMarket, symbol: optionalSymbol, source: source.optional(),
    pool_id: numericQuery.optional(), offset: numericQuery.optional(), limit: numericQuery.optional() }).strict() },
  "/api/quant/signals/analysis": { upstream: "/signals/analysis", query: z.object({ ...signalMarket, symbol, source, metric: z.string().min(1).max(100),
    period: z.string().max(12), start: numericQuery, end: numericQuery }).strict() },
  "/api/quant/factors/history": { upstream: "/factors/history", query: factorHistoryQuery },
  "/api/quant/factors/news-history": { upstream: "/factors/news-history", query: newsHistoryQuery, account: true },
  "/api/quant/factors/overview": {upstream:"/factors/overview",account:true,query:factorEffectivenessQuery.omit({name:true})},
  "/api/quant/factors/batch-estimate": {upstream:"/factors/batch-estimate",query:z.object({source,period:z.enum(["3m","15m","1h","4h","1d"])}).strict()},
  "/api/quant/factors/batch-progress": {upstream:"/factors/batch-progress",account:true,query:emptyQuery},
  "/api/quant/factors/status": {upstream:"/factors/status",query:emptyQuery,account:true},
  "/api/quant/factors/effectiveness-windows": {upstream:"/factors/effectiveness-windows",query:factorHistoryQuery.omit({end_time:true})},
  "/api/quant/factors/effectiveness": { upstream: "/factors/effectiveness", query: factorEffectivenessQuery },
  "/api/quant/factors/snapshots": { upstream: "/factors/snapshots", query: factorSnapshotsQuery, account: true },
  "/api/quant/factors/expression-functions": { upstream: "/factors/expression-functions", query: emptyQuery },
};

function accountOwner(auth: RequestAuth, raw: string | undefined): number | undefined {
  return quantAccountForIdentity(auth.kind === "loopback" ? "local" : auth.session.email, raw);
}

export function quantAccountForIdentity(identity: string | null | undefined, raw: string | undefined): number | undefined {
  const key = identity?.trim().toLowerCase();
  if (!raw || !key) return undefined;
  let config: unknown;
  try { config = JSON.parse(raw); } catch { return undefined; }
  const bindings = accountBindings.safeParse(config);
  return bindings.success && Object.hasOwn(bindings.data, key) ? bindings.data[key] : undefined;
}

export function quantEngineConnection(env: NodeJS.ProcessEnv = process.env) {
  const origin = URL.parse(env.QUANT_ENGINE_URL?.trim() ?? "");
  const token = env.QUANT_ENGINE_TOKEN?.trim();
  if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
      origin.href !== `${origin.origin}/` || !token) return null;
  return { origin, token };
}

const problem = (status: number, error: string, key: string) => ({ status, body: { error, errorKey: `serverError.quant.${key}` } });
const invalidQuery = () => problem(400, "Invalid market query.", "query");
const invalidToolQuery = (error: z.ZodError, hint?: string) => ({ ...invalidQuery().body,
  error: `Invalid market query: ${error.issues.map(issue => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; ")}${hint ? `. ${hint}` : ""}` });
const noAccount = () => problem(403, "No quant account is linked to your sign-in.", "accountBinding");

export function readQuantEngine(env: NodeJS.ProcessEnv, path: string, query: Record<string, unknown>, owner?: number, cancel?: AbortSignal) {
  return requestQuantEngine(env, path, query, owner, cancel);
}

export async function requestQuantEngine(env: NodeJS.ProcessEnv, path: string, query: Record<string, unknown>, owner?: number, cancel?: AbortSignal, body?: object) {
  const connection = quantEngineConnection(env);
  if (!connection) return problem(503, "The quant engine connection is not configured.", "config");

  const endpoint = new URL(path, connection.origin);
  for (const [key, value] of Object.entries(query)) if (typeof value === "string") endpoint.searchParams.set(key, value);
  const headers = new Headers({ Authorization: `Bearer ${connection.token}` });
  if (owner !== undefined) headers.set("X-Quant-User-Id", String(owner));
  if (body) headers.set("Content-Type", "application/json");
  const timeout = AbortSignal.timeout(path.startsWith("/memory/") && path.endsWith("recall") ? 180_000 : 35_000);
  let status = 502;
  try {
    const response = await fetch(endpoint, {
      headers, redirect: "error", signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (response.ok) return { status: 200, body: await response.json() as unknown };
    if (response.status === 422 && path === "/strategy/research-submit") {
      // Pydantic's input and context may include user text; return field paths and validation types only.
      const validation = z.object({ detail: z.array(z.object({ loc: z.array(z.union([z.string().regex(/^[a-zA-Z0-9_]+$/), z.number()])), type: z.string().regex(/^[a-zA-Z0-9_]+$/) })).max(32) }).safeParse(await response.json());
      if (validation.success) return problem(400, "Invalid research request: " + validation.data.detail.map(issue=>`${issue.loc.join(".")}: ${issue.type}`).join("; "), "query");
      return invalidQuery();
    }
    await response.body?.cancel();
    if (response.status === 401 || response.status === 503) return problem(503, "The quant engine rejected its service configuration.", "config");
    if (response.status === 400 || response.status === 422) return invalidQuery();
    if (response.status === 409 && body) return problem(409, "The quant operation conflicts with the current record. Refresh it and try again.", "conflict");
    if (response.status === 404 && owner !== undefined) return problem(404, "The quant record could not be found.", "record");
  } catch {
    if (timeout.aborted) status = 504;
  }
  return problem(status, "The quant engine could not read market data.", "unavailable");
}

export function createQuantRoutes(env: NodeJS.ProcessEnv = process.env, enrichRecord?: (body:unknown) => void): RouteHandler {
  return async ({ path, method, auth, url, req, res, json, readBody }) => {
    const write = method === "POST" && Object.hasOwn(quantWrites, path) ? quantWrites[path] : undefined;
    if (!write && (method !== "GET" || !Object.hasOwn(quantPaths, path))) return PASS;
    res.setHeader("Cache-Control", "no-store");
    if (!ownerOrAdmin(auth)) {
      return json(res, 403, { error: "Quant market data requires workspace owner access.", errorKey: "serverError.quant.access" });
    }

    if (write) {
      const owner = write.account ? accountOwner(auth, env.QUANT_ENGINE_ACCOUNT_BINDINGS) : undefined;
      if (write.account && owner === undefined) return json(res, 403, noAccount().body);
      const parsed = write.body.safeParse(await readBody(req, write.upstream==='/memory/recall'?1_000_000:24_000));
      if (!parsed.success) return json(res, 400, invalidQuery().body);
      const reply = await requestQuantEngine(env, write.upstream, {}, owner, undefined, parsed.data);
      return json(res, reply.status, reply.body);
    }

    const route = quantPaths[path]!;
    const query = route.query.safeParse(Object.fromEntries(url.searchParams));
    if (!query.success) return json(res, 400, invalidQuery().body);
    const owner = route.account ? accountOwner(auth, env.QUANT_ENGINE_ACCOUNT_BINDINGS) : undefined;
    if (route.account === true && owner === undefined) return json(res, 403, noAccount().body);

    if (route.upstream === "/market/intelligence-stream" || route.upstream === "/diagnostics/stream" || route.upstream === "/trading/portfolio-stream" || route.upstream === "/trading/overview-stream" || route.upstream === "/trading/positions-stream") {
      const connection=quantEngineConnection(env);
      if (!connection) return json(res,503,problem(503,"The quant engine connection is not configured.","config").body);
      const endpoint=new URL(route.upstream,connection.origin);
      for (const [key,value] of Object.entries(query.data)) if(typeof value==="string") endpoint.searchParams.set(key,value);
      const controller=new AbortController();
      req.socket.setTimeout(0);
      res.once("close",()=>controller.abort());
      // Bound each stream so reconnecting always goes through the current workspace session.
      const expiry=auth.kind==="session"?Math.max(1,Math.min(300_000,auth.session.expiresAt-Date.now())):300_000;
      const timer=setTimeout(()=>controller.abort(),expiry);
      try {
        const response=await fetch(endpoint,{headers:{Authorization:`Bearer ${connection.token}`,Accept:"text/event-stream",...(owner!==undefined?{"X-Quant-User-Id":String(owner)}:{})},redirect:"error",signal:controller.signal});
        if(!response.ok||!response.body) return json(res,502,problem(502,"Market stream unavailable.","unavailable").body);
        res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache, no-transform","x-accel-buffering":"no"});
        await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),res);
      } catch {
        if(!res.headersSent&&!res.destroyed) json(res,502,problem(502,"Market stream unavailable.","unavailable").body);
      } finally {clearTimeout(timer);controller.abort();if(!res.writableEnded)res.end();}
      return;
    }
    const reply = await readQuantEngine(env, route.upstream, query.data, owner);
    if (route.upstream === "/trading/records" && reply.status === 200 && url.searchParams.has("record_key")) enrichRecord?.(reply.body);
    return json(res, reply.status, reply.body);
  };
}

const marketToolQuery = z.discriminatedUnion("action", [
  equityInstrumentDataQuery.partial({market_type:true,instrument_id:true}).extend({action:z.literal("instrument_data")}),
  catalogQuery.extend({ action: z.literal("symbols") }),
  instrumentCatalogQuery.partial({ market_type: true }).extend({ action: z.literal("instruments") }),
  chartQuery.extend({ action: z.literal("candles"), limit: z.number().int().min(1).max(100).optional() }),
  regimeQuery.extend({ action: z.literal("regime") }),
  regimeQuery.extend({ action: z.literal("context") }),
  chartQuery.extend({action:z.literal("intelligence"),symbols:z.string().max(490).optional()}),
  liveMarketQuery.extend({ action: z.literal("ticker") }),
]);

const marketToolPaths = { symbols: "/market/catalog", candles: "/market/chart", regime: "/market/regime",
  context: "/market/context", ticker: "/market/ticker",intelligence:"/market/intelligence" } as const;

type QuantToolScope = {
  allowed: () => boolean;
  read: () => Promise<unknown>;
  active: () => void;
  signal: AbortSignal;
  market?: QuantMarketType;
  accountId?: number;
  instrumentId?: string;
};

const workbenchAction = z.object({ action: z.enum(QUANT_WORKBENCH_ACTIONS) }).loose();
const submittedJob = z.object({ job_id: z.uuid() });
const workbenchReads = {
  trading_records: "/api/quant/trading/records",
  trader: "/api/quant/trading/trader",
  cognition_previews: "/api/quant/trading/cognition-previews",
  portfolio: "/api/quant/trading/portfolio",
  positions: "/api/quant/trading/positions",
  risk: "/api/quant/trading/risk",
  attribution: "/api/quant/trading/attribution",
  classic_attribution: "/api/quant/trading/classic-attribution",
  reflection_review: "/api/quant/trading/reflection-review",
  experience_validation: "/api/quant/trading/experience-validation",
  strategy_versions: "/api/quant/strategy/versions",
  strategy_evidence: "/api/quant/strategy/evidence",
  strategy_revalidation: "/api/quant/strategy/revalidation",
  match_preview: "/api/quant/strategy/match-preview",
  entry_pool: "/api/quant/strategy/entry-pool",
  plan_evidence: "/api/quant/trading/plan-evidence",
  order_review: "/api/quant/trading/review-order",
  research_jobs: "/api/quant/strategy/research-jobs",
  research_job: "/api/quant/strategy/research-job",
  research_campaigns: "/api/quant/strategy/research-campaigns",
  python_experiment: "/api/quant/strategy/python-experiment",
  python_artifacts: "/api/quant/strategy/python-artifacts",
  python_artifact: "/api/quant/strategy/python-artifact-preview",
  classic_bindings: "/api/quant/strategy/classic-bindings",
  classic_backtests: "/api/quant/strategy/classic-backtests",
  classic_backtest: "/api/quant/strategy/classic-backtest",
} as const;
const workbenchWrites = {
  experience_freeze: "/api/quant/trading/experience-validation",
  experience_evaluate: "/api/quant/trading/experience-validation/run",
  experience_publish: "/api/quant/trading/experience-validation/publish",
  research_submit: "/api/quant/strategy/research-submit",
  research_cancel: "/api/quant/strategy/research-cancel",
  research_resume: "/api/quant/strategy/research-resume",
  research_campaign_start: "/api/quant/strategy/research-campaign-start",
  research_campaign_finalize: "/api/quant/strategy/research-campaign-finalize",
  backtest_submit: "/api/quant/strategy/backtest",
  revalidate_submit: "/api/quant/strategy/revalidate",
  classic_backtest_submit: "/api/quant/strategy/classic-backtest",
  factor_freeze: "/api/quant/factors/snapshot-freeze",
  factor_materialize: "/api/quant/factors/materialize",
  factor_recompute: "/api/quant/factors/effectiveness-recompute",
} as const;

export function createQuantWorkbenchToolRoute(deps: QuantToolScope & {
  identity: () => string | null | undefined;
  canManageResearch: () => boolean;
  canManageReflection?: () => boolean;
  canSubmitCognition?: () => boolean;
  professionalRoles?: (market: QuantMarketType) => unknown;
  enrichRecord?: (body: unknown) => void;
  origin: { bot_id: string; thread_id: string };
  linkedResearch: (owner: number) => ReadonlyArray<{ account_id: number; job_id: string }>;
  linkResearch: (owner: number, accountId: number, jobId: string) => void;
  linkedBusiness: (owner: number) => ReadonlyArray<{account_id:number;kind:"research_campaign"|"experience_validation";id:string}>;
  linkBusiness: (owner:number, accountId:number, kind:"research_campaign"|"experience_validation", id:string)=>void;
  professionalReference: () => {task_id:string;state:string;business_ref:unknown}|undefined;
}): RouteHandler {
  return async ({ path, method, res, json }) => {
    if (path !== "/api/internal/quant/workbench" || method !== "POST") return PASS;
    deps.active();
    if (!deps.allowed()) return json(res, 403, { error: "This turn cannot use the quant workbench." });
    const checked = workbenchAction.safeParse(await deps.read());
    if (!checked.success) return json(res, 400, invalidToolQuery(checked.error));
    const { action, ...input } = checked.data;
    if (action === "status") {
      if (!emptyQuery.safeParse(input).success) return json(res, 400, invalidQuery().body);
      const reply = await readQuantEngine(process.env, "/health/services", {}, undefined, deps.signal);
      deps.active();
      return json(res, reply.status, reply.body);
    }
    const owner = quantAccountForIdentity(deps.identity(), process.env.QUANT_ENGINE_ACCOUNT_BINDINGS);
    if (owner === undefined) return json(res, 403, noAccount().body);
    if (action === "accounts" || action === "professional_roles") {
      const parsed = accountsQuery.safeParse(input);
      if (!parsed.success) return json(res, 400, invalidQuery().body);
      const requestedMarket = parsed.data.market_type;
      if (deps.market && requestedMarket && deps.market !== requestedMarket) {
        return json(res, 403, { error: "Account market differs from the specialist market." });
      }
      const market = deps.market ?? requestedMarket ?? "CRYPTO";
      if (action === "professional_roles") {
        return json(res, 200, { market_type: market, roles: deps.professionalRoles?.(market) ?? [] });
      }
      const reply = await readQuantEngine(process.env, "/accounts", { market_type: market }, owner, deps.signal);
      deps.active();
      if (deps.accountId !== undefined && reply.status === 200) {
        const result = z.object({ accounts: z.array(z.object({ id: z.number() }).loose()) }).loose().safeParse(reply.body);
        if (!result.success) return json(res, 502, { error: "Invalid account response." });
        return json(res, 200, { ...result.data, accounts: result.data.accounts.filter(row => row.id === deps.accountId) });
      }
      return json(res, reply.status, reply.body);
    }
    if (action === "research_topics") {
      const route = quantPaths["/api/quant/strategy/research-topics"]!;
      if ((deps.market && input.market_type && deps.market !== input.market_type) ||
          (deps.accountId !== undefined && deps.accountId !== input.account_id) ||
          (deps.instrumentId !== undefined && input.instrument_id && deps.instrumentId !== input.instrument_id)) {
        return json(res, 403, { error: "Research request differs from the specialist scope." });
      }
      const query = route.query.safeParse({ ...input, account_id: String(input.account_id),
        market_type: deps.market ?? input.market_type, instrument_id: deps.instrumentId ?? input.instrument_id });
      if (!query.success) return json(res, 400, invalidQuery().body);
      const reply = await readQuantEngine(process.env, route.upstream, query.data, owner, deps.signal);
      deps.active();
      return json(res, reply.status, reply.body);
    }
    if (action === "research_capabilities") {
      const route = quantPaths["/api/quant/strategy/research-capabilities"]!;
      if ((deps.market && input.market_type && deps.market !== input.market_type) ||
          (deps.accountId !== undefined && deps.accountId !== input.account_id)) {
        return json(res, 403, { error: "Research capability query differs from the specialist scope." });
      }
      const query = route.query.safeParse({
        account_id: typeof input.account_id === "number" ? String(input.account_id) : input.account_id,
        ...(deps.market || input.market_type ? { market_type: deps.market ?? input.market_type } : {}),
        ...(typeof input.topic_key === "string" ? { topic_key: input.topic_key } : {}),
        ...(typeof input.include_deprecated === "boolean" ? { include_deprecated: String(input.include_deprecated) } : {}),
        ...(typeof input.limit === "number" ? { limit: String(input.limit) } : {}),
      });
      if (!query.success) return json(res, 400, invalidQuery().body);
      const reply = await readQuantEngine(process.env, route.upstream, query.data, owner, deps.signal);
      deps.active();
      return json(res, reply.status, reply.body);
    }
    if (action === "research_capability_governance") {
      if (!deps.canManageResearch() && !deps.canManageReflection?.() && !deps.canSubmitCognition?.()) {
        return json(res, 403, { error: "This turn cannot govern research capabilities." });
      }
      if (deps.accountId !== undefined && deps.accountId !== input.account_id) {
        return json(res, 403, { error: "Governance request differs from the specialist account scope." });
      }
      const route = quantWrites["/api/quant/strategy/research-capability-governance"]!;
      const actorRole = deps.canManageResearch() ? "research" : deps.canManageReflection?.() ? "reflection" : "chief";
      const parsed = route.body.safeParse({
        account_id: input.account_id,
        experiment_id: input.experiment_id,
        action: input.governance_action,
        reason: input.reason,
        ...(input.evidence_refs !== undefined ? { evidence_refs: input.evidence_refs } : {}),
        ...(input.target_experiment_id !== undefined ? { target_experiment_id: input.target_experiment_id } : {}),
        actor_role: actorRole,
      });
      if (!parsed.success) return json(res, 400, invalidQuery().body);
      const reply = await requestQuantEngine(process.env, route.upstream, {}, owner, deps.signal, parsed.data);
      deps.active();
      return json(res, reply.status, reply.body);
    }
    if (action === "trading_records" && ((deps.market && input.market_type && input.market_type !== deps.market) ||
        (deps.accountId !== undefined && input.account_id !== deps.accountId))) {
      return json(res, 403, { error: "Trading record differs from the specialist scope." });
    }
    if (deps.market === "US_EQUITY" && action !== "trading_records") {
      return json(res, 409, { error: "This action is unavailable for the US_EQUITY market." });
    }
    if (action === "cognition_submit") {
      if(!deps.canSubmitCognition?.())return json(res,403,{error:"Only the Chief can delegate independent cognition previews."});
      const route=quantWrites["/api/quant/trading/cognition-preview"]!;
      const parsed=route.body.safeParse(input);
      if(!parsed.success)return json(res,400,invalidQuery().body);
      const reply=await requestQuantEngine(process.env,route.upstream,{},owner,deps.signal,parsed.data);
      deps.active();
      return json(res,reply.status,reply.body);
    }
    if (action === "task_links") {
      if (!emptyQuery.safeParse(input).success) return json(res,400,invalidQuery().body);
      const local=[...deps.linkedResearch(owner).map(link=>({account_id:link.account_id,kind:"research_job",id:link.job_id})),...deps.linkedBusiness(owner)];
      const source=await readQuantEngine(process.env,"/strategy/task-links",deps.origin,owner,deps.signal);
      deps.active();
      const verified=z.object({items:z.array(z.object({account_id:signalId,kind:z.enum(["research_job","research_campaign","experience_validation"]),id:z.uuid()}))}).safeParse(source.body);
      const professional_task=deps.professionalReference();
      if(source.status!==200||!verified.success)return json(res,200,{items:local,source_status:"unavailable",professional_task});
      const items=new Map(local.map(item=>[item.account_id+":"+item.kind+":"+item.id,item]));
      for(const item of verified.data.items){
        items.set(item.account_id+":"+item.kind+":"+item.id,item);
        if(item.kind==="research_job")deps.linkResearch(owner,item.account_id,item.id);
        else deps.linkBusiness(owner,item.account_id,item.kind,item.id);
      }
      return json(res,200,{items:[...items.values()],source_status:"available",professional_task});
    }
    if (action === "research_links") {
      if (!emptyQuery.safeParse(input).success) return json(res, 400, invalidQuery().body);
      return json(res, 200, { items: deps.linkedResearch(owner) });
    }
    if (Object.hasOwn(workbenchWrites, action)) {
      const experience=action==="experience_freeze"||action==="experience_evaluate"||action==="experience_publish";
      if (experience?!deps.canManageReflection?.():!deps.canManageResearch()) return json(res, 403, { error: "This turn cannot change the requested quant research records." });
      const route = quantWrites[workbenchWrites[action as keyof typeof workbenchWrites]]!;
      const parsed = route.body.safeParse(input);
      if (!parsed.success) return json(res, 400, invalidToolQuery(parsed.error, action === "research_submit" ? "research_submit: request_id and request (account_id, factor_combinations, time window); use current research topic and existing settings" : undefined));
      const submission = action === "research_submit" || action === "backtest_submit"
        ? researchWindowPreview.safeParse(input.request)
        : action === "classic_backtest_submit" || action === "revalidate_submit"
          ? researchWindowPreview.safeParse(input) : undefined;
      const businessKind=action==="research_campaign_start"?"research_campaign":action==="experience_freeze"?"experience_validation":undefined;
      const body = submission?.success || businessKind ? { ...parsed.data, origin: deps.origin } : parsed.data;
      const reply = await requestQuantEngine(process.env, route.upstream, {}, owner, deps.signal, body);
      deps.active();
      const receipt = submittedJob.safeParse(reply.body);
      if (reply.status === 200 && submission?.success && receipt.success) {
        deps.linkResearch(owner, submission.data.account_id, receipt.data.job_id);
      }
      if(reply.status===200&&businessKind){
        const account=researchWindowPreview.safeParse(input);
        const business=z.object({campaign_id:z.uuid().optional(),task_id:z.uuid().optional()}).safeParse(reply.body);
        const id=business.success?(businessKind==="research_campaign"?business.data.campaign_id:business.data.task_id):undefined;
        if(account.success&&id)deps.linkBusiness(owner,account.data.account_id,businessKind,id);
      }
      return json(res, reply.status, reply.body);
    }
    const route = quantPaths[workbenchReads[action as keyof typeof workbenchReads]]!;
    if (action === "trading_records") {
      const end = Number(input.end ?? Math.floor(Date.now()/1000));
      input.market_type ??= deps.market ?? "CRYPTO";
      input.end = String(end);
      input.start = String(input.start ?? end - 86400);
      input.limit = Math.min(20, Number(input.limit ?? 5));
    }
    const query = {
      ...input,
      ...(typeof input.account_id === "number" ? { account_id: String(input.account_id) } : {}),
      ...(typeof input.run_id === "number" ? { run_id: String(input.run_id) } : {}),
      ...(typeof input.limit === "number" ? { limit: String(input.limit) } : {}),
      ...(typeof input.offset === "number" ? { offset: String(input.offset) } : {}),
    };
    if (action === "research_jobs" && typeof input.limit === "number" && input.limit > 20) return json(res, 400, { ...invalidQuery().body, error: "Invalid market query: research_jobs limit is 1-20; use next_offset for the next page." });
    const parsed = route.query.safeParse(action === "research_jobs" ? { ...query, limit: query.limit ?? "5", offset: query.offset ?? "0", summary: "true" } : action === "research_job" ? { ...query, view: input.view ?? "status" } : query);
    if (!parsed.success) return json(res, 400, invalidToolQuery(parsed.error, action === "research_jobs" ? "research_jobs: account_id, optional limit and offset; research_job: account_id, job_id, optional view=status/full" : undefined));
    const reply = await readQuantEngine(process.env, route.upstream, parsed.data, owner, deps.signal);
    if (action === "trading_records" && input.record_key && reply.status === 200) deps.enrichRecord?.(reply.body);
    deps.active();
    return json(res, reply.status, reply.body);
  };
}

export function createQuantMarketToolRoute(deps: QuantToolScope): RouteHandler {
  return async ({ path, method, res, json }) => {
    if (path !== "/api/internal/quant/market" || method !== "POST") return PASS;
    deps.active();
    if (!deps.allowed()) return json(res, 403, { error: "This turn cannot read the quant market store." });
    const parsed = marketToolQuery.safeParse(await deps.read());
    if (!parsed.success) return json(res, 400, invalidToolQuery(parsed.error));

    const data = parsed.data;
    if(data.action==="instrument_data"){
      const market=deps.market??data.market_type??"US_EQUITY";
      const instrument=deps.instrumentId??data.instrument_id;
      if(market!=="US_EQUITY"||(deps.instrumentId&&data.instrument_id&&data.instrument_id!==deps.instrumentId))
        return json(res,403,{error:"Instrument request differs from the specialist scope."});
      const query=equityInstrumentDataQuery.safeParse({market_type:market,instrument_id:instrument,end_time:data.end_time,minutes:data.minutes});
      if(!query.success)return json(res,400,invalidQuery().body);
      const result=await readQuantEngine(process.env,"/market/instrument-data",query.data,undefined,deps.signal);
      deps.active();
      return json(res,result.status,result.body);
    }
    if (data.action === "instruments") {
      if ((deps.market && data.market_type && data.market_type !== deps.market)
          || (deps.instrumentId && data.instrument_id && data.instrument_id !== deps.instrumentId)) {
        return json(res, 403, { error: "Instrument request differs from the specialist scope." });
      }
      const result = await readQuantEngine(process.env, "/market/instruments", {
        market_type: deps.market ?? data.market_type ?? "CRYPTO",
        instrument_id: deps.instrumentId ?? data.instrument_id, venue: data.venue,
      }, undefined, deps.signal);
      deps.active();
      return json(res, result.status, result.body);
    }
    if (deps.market === "US_EQUITY") {
      return json(res, 409, { error: "This market action is unavailable for the US_EQUITY market." });
    }
    const { action, ...input } = data;
    const result = await readQuantEngine(process.env, marketToolPaths[action], input, undefined, deps.signal);
    deps.active();
    if (result.status !== 200 || parsed.data.action !== "candles") return json(res, result.status, result.body);
    const chart = result.body as QuantMarketChart;
    const limit = parsed.data.limit ?? 20;
    return json(res, 200, {
      symbol: chart.symbol, market: chart.market, environment: chart.environment, period: chart.period,
      cutoff: chart.cutoff, latest_stored_at: chart.latest_stored_at, stale: chart.stale,
      market_metrics: chart.market_metrics, high24h: chart.high24h, low24h: chart.low24h,
      klines: chart.klines.slice(-limit), cvd: chart.cvd.slice(-limit),
    });
  };
}

const factorToolQuery = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("equity_catalog") }),
  equityWindow.extend({ action: z.literal("equity_evidence"), account_id: strategyAccount.shape.account_id,
    names: z.array(factorName).min(1).max(50), roster_id: z.uuid().optional(), reference_instrument_id: equityInstrument.optional(),
    benchmark_instrument_id: equityInstrument.optional(), crypto_reference_source: source.optional(),
    crypto_reference_symbol: optionalSymbol }),
  z.object({ action: z.literal("catalog"), name: factorName.optional() }).strict(),
  factorHistoryQuery.extend({ action: z.literal("history"), start: z.number().int().positive().optional(),
    end: z.number().int().positive().optional(), limit: z.number().int().min(1).max(120).optional() }),
  factorEffectivenessQuery.extend({ action: z.literal("effectiveness") }),
  factorEffectivenessQuery.omit({name:true}).extend({action:z.literal("overview")}),
  factorHistoryQuery.omit({end_time:true}).extend({action:z.literal("windows")}),
  z.object({action:z.literal("status")}).strict(),
  expressionPreview.extend({ action: z.literal("preview") }),
  newsHistoryQuery.extend({ action: z.literal("news") }),
  factorSnapshotsQuery.extend({ action: z.literal("snapshots") }),
]);
const factorToolPaths = {
  catalog: "/factors/catalog", history: "/factors/history", effectiveness: "/factors/effectiveness",
  overview:"/factors/overview",windows:"/factors/effectiveness-windows",status:"/factors/status",
  preview: "/factors/expression-preview", news: "/factors/news-history", snapshots: "/factors/snapshots",
} as const;

export function createQuantFactorToolRoute(deps: QuantToolScope & { identity: () => string | null | undefined }): RouteHandler {
  return async ({ path, method, res, json }) => {
    if (path !== "/api/internal/quant/factor" || method !== "POST") return PASS;
    deps.active();
    if (!deps.allowed()) return json(res, 403, { error: "This turn cannot use quant factor data." });
    const parsed = factorToolQuery.safeParse(await deps.read());
    if (!parsed.success) return json(res, 400, invalidToolQuery(parsed.error));

    const { action, ...input } = parsed.data;
    if (action === "equity_catalog" || action === "equity_evidence") {
      if (deps.market === "CRYPTO") return json(res, 403, { error: "Factor request differs from the specialist market." });
      const owner = quantAccountForIdentity(deps.identity(), process.env.QUANT_ENGINE_ACCOUNT_BINDINGS);
      if (owner === undefined) return json(res, 403, noAccount().body);
      let result;
      if (parsed.data.action === "equity_evidence") {
        const { action: _, account_id, ...evidence } = parsed.data;
        const accountId = Number(account_id);
        if ((deps.accountId !== undefined && deps.accountId !== accountId) ||
            (deps.instrumentId !== undefined && deps.instrumentId !== evidence.instrument_id)) {
          return json(res, 403, { error: "Factor request differs from the specialist scope." });
        }
        result = await requestQuantEngine(process.env, "/factors/equity/evidence", {}, owner, deps.signal,
          { ...evidence, account_id: accountId });
      } else {
        result = await readQuantEngine(process.env, "/factors/equity/catalog", {}, owner, deps.signal);
      }
      deps.active();
      return json(res, result.status, result.body);
    }
    if (deps.market === "US_EQUITY") {
      return json(res, 409, { error: "This factor action is unavailable for the US_EQUITY market." });
    }
    const owner = action === "catalog" || action === "news" || action === "snapshots" || action === "overview" || action === "status"
      ? quantAccountForIdentity(deps.identity(), process.env.QUANT_ENGINE_ACCOUNT_BINDINGS) : undefined;
    if ((action === "news" || action === "snapshots" || action === "overview" || action === "status") && owner === undefined) return json(res, 403, noAccount().body);
    const upstream = factorToolPaths[action];
    if (parsed.data.action === "history") {
      const { action: _, start, end, limit, end_time, ...query } = parsed.data;
      const cutoff = end ?? (end_time ? Number(end_time) : undefined);
      if ((end !== undefined && end_time !== undefined && end !== Number(end_time)) ||
          (start !== undefined && (cutoff === undefined || start >= cutoff))) {
        return json(res, 400, { ...invalidQuery().body, error: "history requires start < end (Unix seconds); end and end_time must agree when both are provided." });
      }
      const reply = await readQuantEngine(process.env, upstream, { ...query, ...(cutoff !== undefined ? { end_time: String(cutoff) } : {}) }, undefined, deps.signal);
      deps.active();
      if (reply.status !== 200) return json(res, reply.status, reply.body);
      const history = reply.body as FactorHistory;
      const matching = history.items.filter(row => start === undefined || row.timestamp >= start);
      const size = limit ?? (start !== undefined ? 120 : 30);
      const items = matching.slice(-size);
      return json(res, 200, { ...history, items, requested_start: start ?? null,
        truncated: matching.length > size || (start !== undefined && history.items.length >= 120 && (history.items[0]?.timestamp ?? 0) > start) });
    }
    const result = action === "preview"
      ? await requestQuantEngine(process.env, upstream, {}, undefined, deps.signal, input)
      : await readQuantEngine(process.env, upstream, action === "catalog" ? {} : input, owner, deps.signal);
    deps.active();
    if (result.status !== 200) return json(res, result.status, result.body);
    if (parsed.data.action === "catalog" && parsed.data.name) {
      const catalog = result.body as FactorCatalog;
      const name = parsed.data.name;
      return json(res, 200, { ...catalog, factors: catalog.factors.filter((factor) => factor.name === name) });
    }
    if (action === "effectiveness") {
      const stats = result.body as FactorEffectiveness;
      return json(res, 200, { ...stats, items: stats.items.slice(0, 30) });
    }
    return json(res, 200, result.body);
  };
}
