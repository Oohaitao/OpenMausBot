import type { ModelSelection } from "./wire.ts";

export const disciplines = ["investment", "life", "work", "learning"] as const;
export type Domain = typeof disciplines[number];
export const sources = ["bars", "book", "derivatives", "news", "factors", "strategies", "signals"] as const;
export type Source = typeof sources[number];
export type MarketContext = {
  pool: string;
  products: string[];
  target_products?: string[];
  interval: number;
  lookback: number;
  include: Source[];
  required: Source[];
  feeBps?: number | null;
  slippageBps?: number | null;
};
export type Product = { id: string; series?: string; multiplier?: number; market: string; kind: string; venue: string; symbol: string; currency: string; base?: string | null; underlying?: string };
export type Pool = { id: string; markets: string[]; bound: boolean; venue?: string; accounts: { id: number; market: string; mode: string }[] };
export type Catalog = { pools: Pool[]; products: Product[]; collection_products?: string[] | null };
export type Topic = { account: number; chat: number; topic?: number; title: string; investmentAgent?:string; manager?:number };
export type LiveDelivery = {
  status:"absent"|"pending"|"sending"|"sent"|"failed"|"unknown";
  outboxStatus?:"pending"|"sending"|"sent"|"failed"|"unknown";
  reason?:"historical"|"no_route"|"unverified"|"source_mismatch"|"outbox_missing"|"pending"|"failed"|"unknown";
  checkedAt?:number;
  channel?:Topic;
  message?:number;
};
export type LiveNoticeItem = Pick<LiveDelivery,"status"|"outboxStatus"|"reason"|"checkedAt"> & {
  pool:string; mandate:string; work:string; event:number; at:number; business:Execution["status"]; protectionConfirmed:boolean;
};
export type Reconciliation = {
  at:number; scheduled:number; checked:number; unresolved:number; pendingFees:number; remainingProtection:number;
};
export type LiveDeliveryView = {
  items:LiveNoticeItem[]; unresolved:number; checkedAt?:number; reconciledAt?:number; incomplete?:boolean;
  reconciliation?:Reconciliation;
  dispatches?:{mandate:string;work:string;at:number;pauseConfirmed:boolean;delivery:LiveDelivery["status"]}[];
};

// Only the same owner's private manager chat can hand its investment briefings
// to the dedicated bot. Keep web-only, groups, explicit topics and old receipts intact.
export function investmentDestination(channels:Topic[],agent:string,destination?:Topic) {
  if(!destination || destination.chat<=0 || destination.topic!=null)return destination;
  return channels.find(c=>c.investmentAgent===agent && c.chat===destination.chat && c.topic==null &&
    (c.account===destination.account || c.manager===destination.account))??destination;
}
export function investmentHistory(destination:Topic|undefined,channel:Topic) {
  return !!destination && destination.chat===channel.chat && destination.topic===channel.topic &&
    (destination.account===channel.account || channel.chat>0 && channel.topic==null &&
      !!channel.investmentAgent && destination.account===channel.manager);
}
export const styles = ["steady","balanced","aggressive"] as const;
export type InvestmentStyle = typeof styles[number];
export function effectiveStyle(explicit?: InvestmentStyle | null, fallback?: InvestmentStyle | null): InvestmentStyle {
  return explicit ?? fallback ?? "aggressive";
}
export const styleNames = {steady:"稳健", balanced:"平衡", aggressive:"激进"} as const;
export type Profile = {
  /** Derived when the owner creates or revises a mandate. Never accepted from a model. */
  executionPolicy?: "observe"|"account";
  style?: InvestmentStyle;
  goal: string;
  agent: string;
  constraints: string;
  timezone: string;
  due?: number;
  until?: number;
  quietUntil?: number;
  assessmentScope?: "ACCOUNT" | "BINANCE_UM";
  reserve?: number;
  reserveUsd?: number;
  reserveUntil?: number;
  sharedWith?: string;
  market?: MarketContext;
  delivery?: Topic;
  memory: boolean;
};
export type Change = { version: number; at: number; reason: string; profile: Profile };
export type EvidenceUse = { ref: string; use: "adopt" | "reject" | "cite"; reason: string };
export const positionIntents=["open","increase","reduce","close","protect","reverse"] as const;
export type PositionIntent=typeof positionIntents[number];
export const positionIntentLabels:Record<PositionIntent,string>={
  open:"开仓",increase:"加仓",reduce:"减仓",close:"平仓",protect:"调整保护",reverse:"先平仓，复核后反向开仓",
};
/** Legacy reports can carry numeric weights. Only the validated position_v2 representation is writable. */
export type Holding = { product:string; stop:number|null; take_profit?:number|null; max_risk?:number|null; exit:string;
  intent?:PositionIntent; stages?:["close","open"]; quantity?:string; weight?:number|string };
export type MarketRule = {
  metric: "return_pct" | "range_pct" | "volume_ratio" | "taker_buy_ratio" | "distance_sma_pct" | "volatility_pct" | "close" | "funding_pct" | "oi_change_pct";
  window: number;
  operator: "gt" | "gte" | "lt" | "lte";
  threshold: number;
};
export type MarketHit = { product: string; close_at: number; available_at: number; observed: number; version?:string; evidence?:string; observations?:number[]; units?:(string|null)[]; source?:string };
export type Condition = {
  kind: "time" | "bar" | "price" | "condition" | "scan" | "input" | "none";
  interval?: number;
  rule?: MarketRule;
  and?: MarketRule[];
  reason: string;
  at?: number;
  deadline?: number;
  price?: number;
  direction?: "above" | "below";
  product?: string;
};
export type Outcome = { evidence?:string; assessedAt: number; baseline: string; findings: Record<string, unknown>[]; status: string };
export const riskLabels = {
  NO_INTENT:"无调仓意图", RECONSIDER:"触及硬性风控，需重议",
  INSUFFICIENT_DATA:"关键数据不足，暂无法核算",
  OBSERVATION_WITH_WARNINGS:"观察测算通过，存在未覆盖项",
  OBSERVATION_WITHIN_LIMITS:"观察测算通过",
} as const;
export type LivePool = {pool:string; accounts:number[]; account_id?:number|null; eligible_accounts?:number[]; enabled:boolean; supported:boolean; revision:number; updated:number; reason?:string;
  risk:Record<string,number>|null; risk_error?:string; market_leverage_caps?:Record<string,number>; day:string; count:number; used:string};
export const executionReasons:Record<string,string>={
  ACCOUNT_RISK_NOT_CONFIGURED:"当前账户尚未设置仓位与止损边界",ACCOUNT_RISK_INVALID:"当前账户的仓位与止损边界无效",
  INTENT_REQUIRED:"缺少明确的仓位意图",INTENT_STAGES_INVALID:"反手必须先平仓再重新核验开仓",
  INTENT_DECIMAL_REQUIRED:"目标必须是精确十进制字符串",INTENT_CLOSE_NONZERO:"平仓的最终数量必须为零",
  INTENT_ONE_SIZE_REQUIRED:"手数和权重只能指定一项",INTENT_PROTECTION_QUANTITY_REQUIRED:"调整保护必须维持原持仓",
  INTENT_PROTECTION_REQUIRED:"缺少明确的保护措施",INTENT_WEIGHT_STEP_REQUIRED:"权重换算缺少交易步长",
  INTENT_WEIGHT_INEXACT:"权重无法精确换算为手数",INTENT_LOT_MISMATCH:"手数不符合交易步长",
  INTENT_STOP_WIDENED:"禁止放宽原止损",INTENT_PROTECTION_UNCHANGED:"保护条件没有变化",
  INTENT_PROTOCOL_REQUIRED:"仓位意图协议不一致，禁止派单",INTENT_POSITION_MISMATCH:"仓位变化与声明的意图不一致",
  INTENT_PRICE_PRECISION:"价格不符合交易精度",INTENT_REVERSE_CLOSE_UNCONFIRMED:"反手前原方向尚未确认平仓",
  INTENT_REVERSE_NOT_FLAT:"反手前仍有持仓",INTENT_REVERSE_RESIDUAL_ORDER:"反手前仍有挂单",
  INTENT_OPEN_RESIDUAL_ORDER:"开仓前仍有挂单",INTENT_POSITION_AMBIGUOUS:"持仓方向或归属不明确",
  FILL_FEES_UNCONFIRMED:"费用未核对，暂停增险",POSITION_UNCONFIRMED:"剩余持仓尚未核实",
  SINGLE_NOTIONAL_LIMIT:"超过单笔名义金额上限",DAILY_NOTIONAL_LIMIT:"超过今日剩余名义额度",DAILY_ORDER_LIMIT:"超过今日剩余下单笔数",
  VENUE_LEVERAGE_LIMIT:"交易所杠杆不在账户允许范围内或未核实",VENUE_LOT_OR_NOTIONAL_LIMIT:"数量或名义金额不符合交易所最小下单要求",
  STOP_DISTANCE_TOO_SMALL:"止损对应的保证金亏损比例低于账户下限",TAKE_PROFIT_DISTANCE_TOO_SMALL:"止盈对应的保证金收益率低于账户下限",
  TAKE_PROFIT_REFERENCE_UNAVAILABLE:"未核实持仓入场价，无法校验止盈距离",
  STOP_DIRECTION_INVALID:"止损价方向不正确",TAKE_PROFIT_DIRECTION_INVALID:"止盈价方向不正确",
  INTENT_OR_SNAPSHOT_STALE:"提案或资金行情快照已过期",
  CROSS_MARKET_READ_INCOMPLETE:"新增敞口前未能核实币本位、现货及杠杆账户",CROSS_MARKET_PENDING_ORDER:"现货、币本位或杠杆账户有待核对挂单",
  COIN_M_PROTECTION_UNCONFIRMED:"币本位持仓保护未核实",MARGIN_LIABILITY_UNCONFIRMED:"杠杆账户存在未核对借款或欠款",
  SPOT_VALUATION_UNAVAILABLE:"现货估值缺失或过期",ACCOUNT_STOP_RISK_LIMIT:"合计风险超过账户上限，现货按本金计损",
  PROTECTION_READ_FAILED:"无法取得条件单",PENDING_OPEN_ORDER:"仍有开仓挂单待核对",OTHER_EXPOSURE_UNCONFIRMED:"其他持仓保护或敞口未确认",
  ORDER_UNKNOWN:"主单状态未确认",PROTECTION_UNCONFIRMED:"未确认剩余仓位的止损、止盈或旧保护单撤销结果",STOP_QUERY_UNKNOWN:"无法确认保护单状态",
  PRIOR_ORDER_UNCONFIRMED:"上一笔订单或保护单还未核实",DISPATCH_UNKNOWN:"派单结果未知，已请求暂停",
  PAUSE_UNCONFIRMED:"暂停结果未知，请立即核对交易所",INTERRUPTED_RECONCILIATION:"派单期间服务中断，正在按原订单号核对",
  ORDERS_CHANGED:"在途订单或保护已变化",CAPITAL_CHANGED:"实际资金或保证金已变化",FX_CHANGED:"汇率已变化",
  ORDER_TERMS_CHANGED:"合约杠杆或下单规格发生变化，需按新条件重新判断",
  PREMISE_CHANGED:"关键行情或研究依据已变化",TRADE_LIST_CHANGED:"交易名单已变化",REFRESH_UNAVAILABLE:"最新事实未能核实",
  GRANT_CHANGED:"实盘状态已变化",RISK_OR_BINDING_CHANGED:"风控或资金绑定已变化",POSITION_CHANGED:"实际持仓已变化",
  CASH_RESERVE_CHANGED:"现金底线已变化或无法核实，请重新核算",
  VENUE_CHECK_UNAVAILABLE:"交易所核验未完成",IOC_NOT_FULLY_FILLED:"限价单未全部成交，剩余部分已停止",
};
export type Fill = {order:string; quantity:string; average:string; fees?:Record<string,string>; realized?:string};
export type LiveOrder = Partial<Fill> & {client:string; symbol:string; side?:string; reduce:boolean; state:string;
  intent?:PositionIntent;product?:string;phase?:string;
  stopOrder?:string; stopSide?:string; stop?:string; stopFill?:Fill;
  takeProfit?:string; takeOrder?:string; takeFill?:Fill; remainingProtection?:"stop"|"take"; protection_only?:boolean; requested?:string; reference?:string; amount:string; feePending?:boolean};
export type Execution = {status:"OBSERVATION"|"REJECTED"|"EXECUTED"|"PARTIAL"|"TRIPPED"|"PENDING"|"STOPPED"|"TAKE_PROFIT"|"RECONCILED";
  intent_protocol?:string;
  orders:LiveOrder[]; reason?:string; pool?:string};
export const executionLabels:Record<Execution["status"],string>={OBSERVATION:"观察，未派单",REJECTED:"执行核验未通过",EXECUTED:"已成交",PARTIAL:"未全部成交",
  TRIPPED:"紧急熔断",PENDING:"核对中",STOPPED:"止损成交",TAKE_PROFIT:"止盈成交",RECONCILED:"对账更新"};
export const nextLabels:Record<Condition["kind"],string>={bar:"收盘后复核", condition:"观察条件满足时", price:"价格触发时复核", time:"定时复核", scan:"沿用巡查，等待新事实", input:"等待本人补充资料", none:"暂无后续安排"};
export type Risk = {
  intent_protocol?:string;
  pool?:string; expires_at?:number|null;
  modeState?:InvestmentMode; accountGrant?:AccountGrant;
  risk_parameters?:Record<string,number>;
  market_leverage_caps?:Record<string,number>;
  authorization?:{revision:number; updated:number};
  status: keyof typeof riskLabels;
  warnings?: string[];
  assessment_scope?: "ACCOUNT" | "BINANCE_UM";
  blockers: string[];
  conflicts?: string[]; missing?: string[]; version?:string; valid_until?:number|null;
  adjustments: Record<string, unknown>[];
  orders_sent: number;
  orders_authorized?: boolean;
  execution?: string;
  snapshot_id: string;
  at: number;
  reserve_fraction?: number;
  reserve_min_usd?: number;
  cash_shortfall_usd?: string|null;
  reserve_usd?: string;
  available_usd?: string;
  actual_equity_usd?: string;
  headroom_usd?: string;
};
export function riskLabel(risk:Risk) {
  if(risk.intent_protocol==="position_v2" && risk.status.startsWith("OBSERVATION_"))
    return risk.warnings?.length?"风险预评估通过，含提示":"风险预评估通过";
  if(risk.orders_sent>0 && risk.status.startsWith("OBSERVATION_"))return risk.warnings?.length?"派单前风控通过，含提示":"派单前风控通过";
  if(risk.status==="RECONSIDER" && risk.version!=="portfolio/3" && risk.version!=="portfolio/4" && !risk.conflicts?.length)
    return "历史核算退回，未确认硬性冲突";
  return riskLabels[risk.status];
}

// Reconciliation updates can cover one order in a multi-leg work item. Only
// the complete work receipt resolves a previously ambiguous submission.
export function confirmedDispatch(v:Pick<Report,"intent"|"executions">) {
  const intent=v.intent;
  if(intent?.protocol!=="position_v2" || !intent.targets.length)return false;
  const phases=intent.targets.flatMap(t=>(t.intent==="reverse"?["close","open"]:[t.intent])
    .map(phase=>({phase,product:t.product,intent:t.intent})));
  return !!v.executions?.some(({result:r})=>{
    if(r.intent_protocol!==intent.protocol || r.pool!==intent.pool)return false;
    if(r.status==="REJECTED")return r.orders.every(o=>!o.order && !o.stopOrder && ["SKIPPED","UNFILLED"].includes(o.state));
    return r.status==="EXECUTED" && r.orders.length===phases.length &&
      new Set(r.orders.map(o=>o.client)).size===phases.length && phases.every(p=>r.orders.some(o=>
        o.client && p.phase && o.phase===p.phase && o.product===p.product && o.intent===p.intent && !o.remainingProtection &&
        (p.phase==="close"?o.state==="CLOSED" && o.reduce && !!o.order:
          p.phase==="protect"?o.state==="REPLACEMENT" && o.protection_only && !!o.stopOrder:
            o.state==="PROTECTED" && !!o.order && !!o.stopOrder && o.reduce===(p.phase==="reduce"))));
  });
}

/** Count a venue main-order receipt once. Reconciliation can resolve fees later. */
export function executionSummary(v:Pick<Report,"execution"|"executions"|"risk"|"intent">){
  const events=[...v.executions??[]].sort((a,b)=>a.event-b.event);
  const latest=events.at(-1)?.result??v.execution;
  const rows=new Map<string,LiveOrder>();
  for(const result of [v.execution,...events.map(e=>e.result)])
    for(const order of result?.orders??[])if(order.order)
      rows.set(JSON.stringify([order.symbol,order.order]),order);
  const feesPending=[...rows.values()].some(o=>o.feePending);
  const unknown=latest?.status==="PENDING" || latest?.status==="TRIPPED" ||
    (v.execution?.status==="PENDING" || ["DISPATCH_UNKNOWN","PAUSE_UNCONFIRMED"].includes(v.execution?.reason??"")) &&
      !confirmedDispatch(v) ||
    latest?.orders.some(o=>["UNKNOWN","SENDING","RESERVED"].includes(o.state));
  const legacy=!latest && v.risk?.intent_protocol!=="position_v2" && !!v.risk?.orders_sent;
  const orders=rows.size || (unknown?undefined:legacy?v.risk!.orders_sent:
    latest || v.risk?.orders_sent===0?0:undefined);
  const label=legacy?"历史记录提交 "+orders+" 笔，待核实回执":
    (orders==null?"主单回执待核实":orders?"主单回执 "+orders+" 笔":latest?.orders.some(o=>o.protection_only)?
      "仅调整保护":"无主单回执")+(unknown && orders?"，执行待核实":"")+(feesPending?"，费用待核对":"");
  return {orders,label,feesPending,unknown:!!unknown};
}
export type SignalComparison = {
  trigger:string;product:string;adopted:number;rejected:number;joint:number;pending:number;missing:number;
  repeated:number;observed:number;directional:number;continued:number;reversed:number;
  counterexample?:{view:string;trigger:string;from:number;to:number;source?:string;change:number};
};
export type SignalReview = {
  pool:string;interval:number;from:number;to:number;status:"pending"|"incomplete"|"observed";
  rows:{event:string;trigger:string;poolId:number;product:string;direction?:number;change?:number;
    source?:string;quote?:string;observedAt?:number;bar?:Bar}[];
  evidence?:string;lesson?:string;lessonPending?:boolean;retryAt?:number;gap?:string;
  lessonFailures?:number;lessonError?:string;
};
export type WaitReview={
  basis:string;reason:string;disposition:"retain"|"revise"|"retire"|"defer";
  cost?:string;eligibility?:string;system?:string;
};
export type WaitInvestigation={
  reason:"four_waits"|"unsupported_wait"|"counterevidence";
  views:string[];previous?:string;followUp?:string;result?:string;
};
export type Report = {
  waitReview?:WaitReview;
  id: string;
  opportunities?: import("./investment-opportunity.ts").Opportunity[];
  opportunityIssues?: string[];
  previous?: string;
  reviewed?: string;
  scenario?: { reserve: number };
  work: string;
  revision: number;
  at: number;
  /** English working conclusion. claim remains the original owner-facing summary. */
  thesis?:string;
  claim: string;
  counter: string;
  change: string;
  invalidation: string;
  action: "wait" | "hold" | "propose" | "deliver" | "learn" | "unresolved";
  uses: EvidenceUse[];
  next: Condition;
  subjects?:Pick<ResearchTopic,"id"|"version"|"work"|"owner"|"questionId">[];
  reviewWindow?: {pool:string;products:string[];interval:number;bars:number;until:number;retryAt?:number;gap?:string};
  snapshot?: string;
  intent?: { id: string; pool: string; expiresAt: number; targets: Holding[]; accounts: number[]; protocol?:string };
  risk?: Risk;
  preflight?: {original:Risk; refreshed?:Risk; snapshot?:string; difference?:string};
  execution?: Execution;
  executions?: {at:number; event:number; result:Execution; reviewPending?:boolean; delivery?:LiveDelivery}[];
  outcome?: Outcome;
  corrections?: {product:string;close:number;at:number;evidence:string;effect:"changed"|"same"|"unknown"}[];
  assessments?: {ref:string;result:"supported"|"refuted"|"inconclusive";reason:string;lesson?:string;refs:string[];positionInvalidated?:string;
    gap?:"missing_evidence"|"immature"|"untestable"|"other"}[];
  signalReview?: SignalReview;
  knowledge?: string;
  learning?: {exercise:string; feedback:string; issue:string};
  finding?: string;
  notify?: boolean;
  withdrawn?: number;
};
export type ResearchTopic = {
  version?:number; owner?:string;
  id:string; asset:string; question:string; reason:string; priority?:string; condition?:string;
  status:"active"|"waiting"|"paused"|"closed"; updated:number; refs:string[]; work:string;
  hypothesis?:string; counter?:string; created?:number; source?:string;
  reviewAt?:number; invalidation?:string; questionId?:string;
};
export type SignalMatch = {
  signal_id:number; signal_name?:string; metric:string; time_window:string; observed_at:number;
  source:string; value:unknown; threshold?:number; operator?:string; volume_ratio?:number; min_range_pct?:number;
};
export type PoolHit = {
  cooldown_seconds?:number;last_wake_at?:number;logic?:string;
  rule_version?:string;regime?:string;regime_period?:string;
  pool_id:number; pool_name:string; level:number; reason:string; wake:boolean; merged:number;
  source:string; recorded_at:number; signals_triggered:SignalMatch[];
};
export type DiscoveryEvent = {
  revision?:{original:string;kind:"correction"|"withdrawal";reason:string;source_ids:string[]};
  trigger_value?:PoolHit; symbol?:string; interval?:number;
  severity?:string; summary?:string; upcoming?:boolean; invalidation?:string[];
  related?:{ref:string;source:string;url:string;available_at:number;published_at?:number|null}[];
  id:string; kind:"signal"|"market"|"news"|"portfolio"|"coverage"; product?:string; products:string[]; at:number; available_at:number;
  source:string; title:string; url?:string; observed?:number; unit?:string; metric?:string; ref?:string;
};
// 触发可能包含多份报道、信号或账户变化。整组取舍不能当成逐条采纳的证明。
export function newsTriggers(work:Work|undefined,view:Report) {
  const events=work?.scanEvents??[];
  const news=events.filter(e=>e.kind==="news");
  const vote=view.uses?.find(u=>u.ref==="trigger.news");
  const label={adopt:"已采纳",reject:"已拒绝",cite:"已引用"};
  if(vote)return {news,disposition:(news.length>1?"本组情报":"本条情报")+label[vote.use],reason:vote.reason};
  // 旧版 trigger 可能混有上一轮信号，只保留原引用，不据此判定已使用情报。
  const prior=view.uses?.find(u=>u.ref==="trigger");
  const disposition=prior && events.length>1?"整组线索"+label[prior.use]+" · 未单列情报取舍":"未单列情报取舍";
  return {news,disposition,reason:prior?"原触发引用 · "+prior.reason:undefined};
}

export type PublicQuote = {
  product:string;venue:string;symbol:string;market:string;kind:string;currency:string;
  ticker?:{t:number;available_at:number;last_price:number;change_pct_24h:number;quote_volume_24h:number};
  premium?:{t:number;available_at:number;mark_price:number;index_price:number;funding_rate:number;next_funding_at:number};
};
export type PortfolioState = {
  status:string;available:boolean;scope:string|null;observed_at:number|null;
  positions:string|null;orders:string|null;products:string[];position_products:string[];order_products:string[];
};
export type Discovery = {
  portfolio_state?:PortfolioState|null;observed_products?:string[];observed_available?:boolean;
  quotes?:PublicQuote[];
  eligible:number; observed:number; interval:number; reasons:Record<string,string[]>; gaps:string[];
  changed:boolean; as_of:number; universe:Product[]; events:DiscoveryEvent[];
  coverage:{sampled?:number;latest_news_at?:number;public?:{eligible:number;observed:number;tickers:number;premiums:number;available_at?:number};after:number;through:number;ratio:number|null;by_market:Record<string,{eligible:number;observed:number}>;
    universe_total:number;event_total:number}; total:number; next_offset:number|null;
};
export type Question = { state?:"investigating"|"waiting"|"answered"|"merged"|"abandoned"; mergedInto?:string; reason?:string; refs?:string[]; id: string; at: number; event: string; text: string; view?: string; disposition?: string; study?: string; answer?: string };
export type Study = {
  id: string;
  questionId: string;
  work: string;
  parent: string;
  at: number;
  question: string;
  product: Product;
  method: string;
  method_version: string;
  experiment?: Record<string,unknown>;
  horizon_bars: number;
  interval: number;
  fee_bps_per_side: number|null;
  slippage_bps_per_side: number|null;
  cost_evidence?: {fee_source:string;slippage_source:string;as_of:number;realized:false}|null;
  library: string;
  input: string;
  training: Record<string, unknown>;
  holdout: Record<string, unknown>;
  holdout_ranges: number[][];
  unknowns: string[];
  sample_bounds: number[] | null;
  attempts: number;
  overlapping: boolean;
  review?: string;
  reviewer?: ModelSelection;
};
export type Bulletin = {
  id:string; story_id:string; title:string; summary:string; source_domain:string; source_url:string; feed:string;
  published_at?:number; first_seen_at:number; available_at:number; fetched_at:number;
  duplicate_of?:string; supersedes?:string; correction?:boolean; correction_of?:string;
};
export type Intelligence = {
  id:string; query:string; as_of:number; fetched_at:number; total:number; next_offset:number|null;
  items:Bulletin[]; sources:unknown[]; gaps:string[]; affected?:{work:string;view?:string;from:string;to:string}[];
};
export type SkillInput = {
  inputMode:"single"|"basket"; requiredFields:string[]; minimumBars:number; intervalMode:"independent"|"fixed";
};
export type ResearchSkill = {
  inputs?: SkillInput; signature?: Record<string,unknown>;
  name:string; version:string; question:string; work:string; source:string;
  status:"available"|"suspended"|"superseded"; at:number; usage:number; lastFailure?:string;
  params?:Record<string,unknown>; outputFields?:string[]; runtime?:string; code?:string; sample?:string; format?:string; dependsOn?:string;
};
export type NativeJob = {
  threadId:string; botId:string; taskId:string; selection:ModelSelection; engine?:string; runId?:string;
  status:"accepted"|"running"|"done"|"failed"|"unknown"; outputs?:string[]; startedAt:number;
};
export type PositionReview = {
  scope:string; prior:string; position:string; product:string; actual:string;
  grantRevision?:number;
  discovery:string; observation:string; evidence:string; trigger?:string; observedAt:number; discoveredAt:number; verifiedAt?:number; confirmedAt?:number;
};
export function reviewTiming(link:PositionReview){
  return {discoveryMs:link.discoveredAt-link.observedAt,
    verificationMs:link.verifiedAt==null?undefined:link.verifiedAt-link.discoveredAt,
    confirmationMs:link.confirmedAt==null || link.verifiedAt==null?undefined:link.confirmedAt-link.verifiedAt};
}
export type MonitorConflict={topic:string;ref:string;from:number;to:number};
export type Work = {
  id: string;
  parent?: string;
  once?: boolean;
  event: string;
  at: number;
  revision: number;
  task: string;
  ownerAuthored?: boolean;
  original?: string;
  state: "ready" | "running" | "waiting" | "blocked" | "done" | "cancelled" | "unknown";
  artifact?: string;
  dependency?: string;
  wake?: Condition;
  repair?: import("./telegram.ts").RepairChange;
  topic?: string;
  topicVersion?:number;
  anchors?: string[];
  alsoTriggered?:{work:string;topic?:string;topicVersion?:number;question?:string;reason:string;condition?:Condition;hit?:MarketHit}[];
  trigger?: string;
  paperExperiment?: {source:string; owner:number; agent:string; access:"read"|"trade"};
  riskReview?:PositionReview;
  observationOnly?:boolean;
  requestScope?:MarketContext;
  assessmentScope?:Profile["assessmentScope"];
  scanEvents?:DiscoveryEvent[];
  signalHistory?:SignalComparison[];
  targetMarkets?:string[];
  activeRead?:string[];
  tradeListRevision?: number;
  tradeList?: string[];
  evidence?: string[];
  evidenceProducts?: string[];
  native?: NativeJob;
  publicationCheck?:{phase:"discovery"|"coordination"|"verify"|"closed";candidate?:import("./telegram.ts").RepairChange;
    chief?:string;proof:string;report?:string;job?:NativeJob;next?:number};
  dependencies?: string[];
  recall?: WorkRecall;
  /** Keep stable aliases and withdrawals across directory resets, never the body. */
  retiredRecall?:RecallSource[];
  recallVersion?:number;
  experienceRefs?:string[];
  feedbackRef?:string;
  correctionVersion?:string;
  experienceTokens?:number;
  memoryRecallBudget?: {epoch:number;used:number;ceiling:number};
  researchMode?: "list" | "discovery" | "specific";
  wakeScope?: MarketContext;
  wakeEvidence?:string;
  wakeCause?:"time"|"deadline"|"market";
  wakeAfter?: number;
  linkedViews?: string[];
  checkedThrough?:number;
  probeRevision?:string;
  probeGap?:string;
  retryAfter?: number;
  manualRetry?: boolean;
  hit?: MarketHit;
  consultation?: { finding: string; counter: string; unknowns: string };
  snapshot?: string;
  sourceSnapshot?: string;
  problem?: string;
  question?: string;
  researchQuestion?: {text:string;source:"plan"|"topic"|"tool"|"report";ref:string};
  finished?: number;
  replyTo?:Topic;
  savedReport?: string;
  investigation?:WaitInvestigation;
  checkInvestigations?:string[];
  supersededMonitors?:MonitorConflict[];
  correction?: {monitorConflict?:MonitorConflict;attempt:number; kind:string; reason:string; read:string[]; original:string};
  revisit?: boolean;
  scenario?: { reserve: number };
  context?: MarketContext;
  override?: ModelSelection;
  reviewer?: ModelSelection;
  attached?: string[];
  stage?: "research" | "review" | "measure" | "delegate" | "skill" | "cli" | "evidence" | "discover" | "repair" | "program" | "fields" | "intelligence" | "memory_search" | "memory_read" | "nautilus_sim" | "remember_method";
  expanded?: string[];
  inputs?: Record<string, unknown>;
};
export type Receipt = {
  id: string;
  dispatchAlert?:LiveDelivery;
  agent?: string;
  at: number;
  work: string;
  kind: "model" | "tool" | "message" | "memory" | "input" | "event";
  action: string;
  status: string;
  ref?: string;
  model?: ModelSelection;
  actualModel?: string;
  /** Safety boundary of a resumable, append-only investment conversation. */
  promptBoundary?:string;
  signature?:string;
  requestContract?:string;
  judgment?:JudgmentHealth;
  /** Exact memory dependencies of this model exchange. Absent on legacy requests. */
  recallSources?:RecallSource[];
  recallSuppressed?:true;
  identityVersion?:string;
  usage?: { input: number; output: number; cachedInput?: number; reasoning?:number; cacheWrite?:number };
  retry?:{failures:number;after:number;trippedAt?:number};
  usageStatus?: string;
  reflectionReason?:string;
  priorReflectionReason?:string;
  trigger?:string; elapsedMs?:number; source?:"api"|"cli"; sections?:Record<string,number>;
  request?: string;
  input?: string;
  result?: string;
  channel?: Topic;
  message?: number;
};
export type MemoryLayer = import("./shared-memory.ts").DurableMemoryLayer;
export type RecallSource = {ref:string;key?:string;revision?:string;invalid?:"withdrawn"|"ignored"};
export type MemorySource = {
  kind:"document"|"fact"; slug:string; revision:string; title:string; provenance?:string;
  chunks?:number[]; start?:number; end?:number; total?:number; more?:boolean;
};
export type RecallItem = {
  ref:string; text:string; source:string; at:number; remote:string; layer?:MemoryLayer; domain?:MemoryEvidence["domain"];
  accountEntity?:string; external?:MemorySource; original?:boolean; sent?:string; invalid?:"changed"|"unverified"|"ignored"|"withdrawn";
};
export type MemoryCandidate = {
  ref:string; title:string; slug:string; layer:MemoryLayer; revision:string; at:number;
  status:"available"|"read"|"changed"|"unverified"|"ignored"|"too_large";
};
export type RecallCall = {
  query:string; complex?:boolean; status:string; reserved:number; charged:number; estimated:number; remote?:number;
  dropped:number; skipped?:string[]; refs:string[];
};
export type WorkRecall = {
  referenceSkill?:{ref:string;version:string;revision:string;files:unknown};
  hints?:{ref:string;summary:string;counter?:boolean;version?:string;entity?:string;at?:number;local?:string}[];
  notice?:string;
  timeline?:{at:string;stage:string;refs:string[]}[];
  key:string; status:string; items:RecallItem[]; candidates?:MemoryCandidate[]; calls?:RecallCall[];
  tokens?:number; budget?:number; cutoff?:number;
};
export type MemoryEvidence = {layer:MemoryLayer; domain:"shared"|"account"; sources:string[];
  method?:string; window?:number[]; market?:string; interval?:number; boundary?:string; parents?:string[]; work?:string;
  product?:string; costs?:{fees:Record<string,string>[];adverseBps:number[];benchmarkBps:number};
  replication?:{first:string;second:string;basis:string[];roots:string[]};
  signals?:string[]; validationSources?:string[]; validation?:{method:string;sample:number;probability:number}};
export type Knowledge = {
  evidence?:MemoryEvidence; children?:string[]; links?:Record<string,string>;
  id: string; epoch: number; at: number; view: string; text: string; entity: string;
  source: string; request: string; remote?: string; state: string; replaces?: string;
  withdrawn?: number; reason?: string; withdrawalRequest?: string;
  writeError?:string; supersededBy?:string;
  accountReceipt?:{entity:string;requestId:string};
  withdrawalBinding?:{entity:string;remote:string;request:string};
  reviewRequired?:string; observations?:{view:string;result:string;reason:string;evidence:string}[];
};
export type Attachment = { id: string; at: number; name: string; body: string; sha256: string; original?: string };
export function isOneOffQuestion(w?:Partial<Work>) {
  return !!w?.once && w.trigger==="ask";
}
// Older reserve jobs only had an event name. They never inherit the standing mandate's trading rights.
export function isReserveReview(w?:Partial<Work>) {
  return w?.trigger==="reserve" || !!w?.event?.startsWith("reserve:") || !!w?.event?.startsWith("reserve-expired:");
}
export function canRun(m:Mandate,w:Partial<Work>) {
  if(m.status!=="paused")return m.status==="active";
  const root=w.parent?m.work.find(a=>a.id===w.parent):w;
  return isOneOffQuestion(root) && !isReserveReview(root);
}
export function currentDecision(m:Mandate) {
  return m.views.findLast(v=>{
    const work=m.work.find(w=>w.id===v.work);
    return !v.withdrawn && !v.scenario && work?.trigger!=="paper" && !work?.revisit && !isOneOffQuestion(work) && !isReserveReview(work);
  });
}
// A question's view is the decision that prompted it. Follow the work's own
// result (or its parent for a subtask), never a later, unrelated decision.
export function reportForWork(m:Pick<Mandate,"work"|"views">,id:string) {
  const seen=new Set<string>();
  let current:string|undefined=id;
  while(current && !seen.has(current)){
    seen.add(current);
    const work=m.work.find(w=>w.id===current);
    if(!work)return;
    const report=m.views.find(v=>v.work===current);
    if(report)return !report.withdrawn && report.revision===work.revision?report:undefined;
    current=work.parent;
  }
}
export type Delivery = { view: string; state: string; id: string; at: number; channel: Topic; message?: number };
export type DrillReceipt = {
  id:string; at:number; endedAt?:number; kind:"model"|"read"|"plan"|"report"|"correction"|"context";
  name:string; status:string; input?:string; result?:string; parent?:string; toolsHash?:string;
  ref?:string; publicResult?:string; citations?:{ref:string;use:string}[];
  fieldsView?:{bytes:number;originalBytes:number;orderHash?:string;queryScope:"bounded"|"rolling"|"filtered"};
  reflection?:"skipped"|"invalid"|"failed"|"retained"|"budget";
  projection?:{at?:number;version:string;signature:string;source:string;ref:string;start:number;end:number;count:number;queryHash:string};
  lookup?:{mode:"search"|"read"|"applied"|"repeated";version:string};
  assessment?:{result:"supported"|"refuted"|"inconclusive";gap?:string;revision?:string};
  usage?:{input:number;output:number;cachedInput?:number;reasoning?:number};
};
export type ManualDrill = {
  origin:"manual_drill"; runId:string; mandate:string; operator:number; revision:number; rootWork:string;
  effect:"observe"|"hide_fields"|"hide_one_source"|"withhold_later"|"deny_memory_read"|"fail_first_read";
  reviewWork?:string; reflect?:boolean;
  group:string; cutoff:number; volumeClose?:number; includeNews?:boolean; createdAt:number; expiresAt:number; startedAt?:number; endedAt?:number; withdrawnAt?:number;
  snapshot:string; questionHash:string; identityVersion:string; agent:string; selectionHash:string;
  state:"prepared"|"running"|"completed"|"stopped"|"withdrawn"; stop?:string; effectUses:0|1; receipts:DrillReceipt[];
};
export type DrillAttribution = Pick<ManualDrill,"origin"|"mandate"|"runId"|"rootWork"|"revision"> & {receipt:string};
export type Mandate = {
  drills?:ManualDrill[];
  id: string; owner?: number; domain: Domain; created: number; updated: number;
  status: "active" | "paused" | "closed"; revisions: Change[];
  topics?:ResearchTopic[];
  topicHistory?:ResearchTopic[];
  skills?:ResearchSkill[];
  ignoredMemory?:{slug:string;at:number}[];
  signalCursor?:number;
  signalSince?:number;
  scan?:{at:number;macroAt?:number;seen:string[];revision:number;error?:string;lastEvent?:number;summary?:string;
    portfolio?:PortfolioState;observed?:string[];retryAfter?:number};
  work: Work[]; views: Report[]; questions: Question[]; studies: Study[];
  receipts: Receipt[]; knowledge: Knowledge[]; attachments: Attachment[];
  delivery?: Delivery;
  pendingDeliveries?: Delivery[];
};
export function uncertainInference(status:string){
  return ["requested","unknown","unavailable","professional_deadline_exceeded","professional_provider_timeout",
    "professional_provider_unknown","professional_provider_stream_interrupted","professional_provider_connection",
    "professional_provider_http_408","professional_provider_http_504"].includes(status);
}

export type JudgmentHealth={
  state:"pending"|"current"|"waiting"|"blocked";
  inference:"idle"|"requested"|"received"|"rejected"|"failed"|"unknown"|"invalid"|"accepted";
  work?:string; due?:number; accepted?:number;
};
export function judgmentText(j:JudgmentHealth) {
  const status={pending:"判断待完成",current:"判断已形成",waiting:"等待下次条件",blocked:"判断受阻"}[j.state];
  const detail={idle:"未发起推理",requested:"推理中",received:"已收答，待有效判断",rejected:"HTTP 400 拒收，需修正请求",
    failed:"推理失败",unknown:"推理结果未知，禁止重送",invalid:"答复校验未通过",accepted:"已核验判断"}[j.inference];
  return status+" · "+detail;
}
export type OperationStatus = { judgment?:JudgmentHealth; tracking:string; healthy:boolean; protection:string; delivery:string; unknown:number;
  uncertainWork?:string; pendingCommit?:boolean };
// Only a filtered owner response needs this map. Never write it to the ledger.
export type MandateHistory = Mandate & {viewNumbers?:Record<string,number>};
export function decisionNumber(m:MandateHistory,v:Report) {
  return m.viewNumbers?.[v.id]??m.views.findIndex(row=>row.id===v.id)+1;
}
export function numberedDecision(m:MandateHistory,n:number) {
  if(!Number.isSafeInteger(n) || n<1)return;
  return m.viewNumbers?m.views.find(v=>m.viewNumbers![v.id]===n):m.views[n-1];
}
export type DecisionRow = Pick<Report,"id"|"at"|"action"|"claim"|"revision"> & {
  sequence:number; kind:"regular"|"once"|"scenario"|"revisit"|"paper";
  risk?:string; execution?:string; next:Condition["kind"];
};
export type DecisionTimeline = {
  mandate:string; revision:number; watermark:number; total:number; items:DecisionRow[]; cursor?:string;
};
export type DecisionPreview = {
  id:string; view:Report;
  work:Pick<Work,"id"|"parent"|"evidence"|"context"|"tradeList">[];
  receipts:Pick<Receipt,"work"|"kind"|"action"|"status"|"input">[];
};
export type ResultVersions = {access:string;results:string;settings?:string};
export type Summary = Pick<Mandate, "id" | "domain" | "created" | "updated" | "status"> &
  { history?:ResultVersions; operation?:OperationStatus; inference?: {success?:number; failure?:number; error?:string; retry?:number; pending:number}; pendingRepairs?:{id:string;problem:string}[]; onceCompleted?:boolean; topics?: ResearchTopic[]; scan?: Mandate["scan"]; current: Change; latest?: Report; latestScope?: MarketContext; active?: Work; questions: number; tasks: number };
export type Bar = { taker_buy_ratio?:number; taker_buy_volume?:number; taker_sell_volume?:number; flow_available_at?:number; source?:string; sources?:string[]; quote_unit?:string; t: number; close_at: number; c: number; o: number; h: number; l: number; v: number; q: number; available_at: number; session: string };
export type Collection = {
  source:string;market:string;as_of:number;enabled:boolean|null;status:"AVAILABLE"|"UNAVAILABLE";
  selected_symbols:string[];retention_days:number|null;
  backfill_tasks:{id:number;status:string;progress:number;symbols:string[];start?:number;end?:number;
    created_at?:number;updated_at?:number;results:{symbol:string;kline_count:number;missing_minutes:number;status:string}[]}[];
  coverage:{product:string;symbol:string;venue_symbol:string;selected:boolean|null;requested:number;
    closed:number|null;missing:number|null;last_close:number|null;available_at:number|null}[];
};
export type Observation = {
  accountGrant?:AccountGrant;
  collection?:Collection|null;
  later_evidence?:Observation|null;
  original_as_of?:number;
  origin?:string;
  unavailable?:Record<string,string>;
  id: string; as_of: number; fetched_at: number; scope: MarketContext;
  discovery?: Discovery | null;
  portfolio: { status: string; accounts: {id: number}[]; blockers: string[]; positions?: unknown[]; orders?: unknown[] } & Record<string, unknown>;
  instruments: {product: Product; quote?:PublicQuote;
    trading_terms?:{step_size?:string;min_qty?:string;min_notional?:string;tick_size?:string;filters_at?:number;venue_leverage?:number;leverage_at?:number};
    study_costs?:{feeBps:number;slippageBps:number;fee_source:string;slippage_source:string;as_of:number;realized:false};
    recent_factors?: {factor_name:string;unit:string;period:string;source:string;value:number;close_at:number;available_at:number}[];
    backfill?:{source:string;venue:string;symbol:string;interval:number;start:number;end_exclusive:number;
      added:number;missing:number;fetched_at:number;status:"COMPLETE"|"PARTIAL"}; closed: number; requested: number; gaps: number; missing: Source[];
    data: Partial<Record<Exclude<Source, "bars">, unknown[]>> & { bars?: Bar[] };
    issues?: Partial<Record<Source | "fx",string>>; error?: string; fx: unknown; units: unknown }[];
};
export type AgentChoice = { id: string; name: string; model?: ModelSelection; thread?: string; selectedModel?: string; canDelegate: boolean };

// 只从本人目标和约束识别限制。角色里的条件说明不能授予或取消账户权限。
const READ_ONLY_RESTRICTION_RE = /只读(?:观察|模式)?|(?:只|仅)(?:做|作|进行)?(?:模拟|观察|研究(?!\s*[a-zA-Z0-9])|分析(?!\s*[a-zA-Z0-9]))|仅限观察|观察模式|(?:不(?:得|要|允许|能|可|做|进行|再|准|许)?|禁止|严禁|不得|勿|切勿|暂停)(?:自动|真实|实际|实盘|任何|进行|向交易所|\s)*(?:下单|交易|开仓|提交订单|执行订单|派单|发单|实盘)|read[\s-]*only|no[\s-]*(?:live\s+)?(?:orders?|trading)|(?:do\s+not|don't|never)\s+(?:trade|(?:place|send|submit|execute)\s+(?:any\s+|live\s+)?(?:orders?|trades?))|(?:observ(?:e|ation)|research|paper[\s-]+trading)[\s-]*only/i;

export function findReadOnlyRestriction(text?: string | null): string | undefined {
  if(!text)return;
  // A request to remove a restriction is not itself a new restriction. It cannot lift a saved one.
  const plain=text.replace(/(?:取消|解除|撤销|去掉|不要|不再)(?:原有|之前的|原)?[「“"]?(?:只读观察|只观察|仅观察|观察模式|只读|不下单)[」”"]?(?:限制|约束)?/g,"");
  const match=plain.match(READ_ONLY_RESTRICTION_RE);
  if(!match || match.index==null)return;
  return plain.slice(Math.max(0,match.index-12),match.index+match[0].length+24).replace(/\s+/g," ").trim();
}

type Instructions=Partial<Pick<Profile,"goal"|"constraints"|"executionPolicy">>;
export const restrictionText=(p:Instructions)=>findReadOnlyRestriction(p.constraints)??findReadOnlyRestriction(p.goal);
export const observationMandate=(p:Instructions)=>p.executionPolicy==="observe" || !!restrictionText(p) ||
  // Legacy text may be ambiguous. A parser upgrade alone must not lift an existing veto.
  !p.executionPolicy && [p.constraints,p.goal].some(value=>value && READ_ONLY_RESTRICTION_RE.test(value));

export function restrictionSince(changes:Change[]){
  let since:number|undefined;
  for(const change of changes)since=observationMandate(change.profile)?since??change.version:undefined;
  return since;
}

// Only whole, standalone observation clauses can be offered for removal. Conditional limits stay verbatim.
export function withoutObservationClauses(text:string) {
  return (text.match(/[^，,。；;\n]+[，,。；;\n]*/g)??[]).filter(part=>
    !/^(?:本轮|本次|当前|本委托|此次)?(?:只读(?:观察)?|只观察|仅观察|仅限观察|观察模式|不下单|不可下单|禁止下单|只做观察|禁止交易|不交易|不做实盘)[，,。；;]*$/u.test(part.trim())
  ).join("").replace(/[，,；;]\s*$/u,"").trim();
}

export function revisionPolicy(previous:Instructions|undefined, next:Instructions, useAccount=false):Profile["executionPolicy"] {
  if(restrictionText(next))return "observe";
  if(previous && observationMandate(previous) && !useAccount)return "observe";
  return "account";
}

export type AccountGrant = Pick<LivePool,"enabled"|"supported"|"revision"|"updated"|"account_id">;
export type InvestmentMode = {
  tracking:Mandate["status"]; authorized:boolean|null; grantRevision?:number;
  eligible:boolean; reason:string; restricted:boolean;
};

// “具备执行核验资格”只表明可向独立风险与执行器提交意图。调用模型不能改变资格。
export function investmentMode(profile:Profile, tracking:Mandate["status"], grant?:AccountGrant,
    work?:Partial<Work>, settingsError?:string, now=Date.now()):InvestmentMode {
  const restricted=observationMandate(profile);
  const reason=work?.revisit?"历史复看":work?.scenario?"现金情景":
    isReserveReview(work)?"现金预留复核":
    work?.once || work?.trigger==="ask"?"单次提问或观察":
    work?.stage || work?.parent || work?.observationOnly || ["paper","research","review"].includes(work?.trigger??"")?"仅供研究":
    tracking!=="active"?tracking==="closed"?"委托已结束":"跟踪已暂停":
    profile.until && profile.until<=now?"委托已到期":
    restricted?"本人委托限制为观察":settingsError?"交易名单暂不可用":
    !profile.market?"未指定资金池":!grant?"账户授权待核实":!grant.supported?"真实连接未核实":
    !grant.enabled?"本人未开启实盘":"";
  return {tracking,authorized:grant?.enabled??null,grantRevision:grant?.revision,restricted,
    eligible:!reason,reason:reason||"可提交独立执行核验"};
}

export function modeText(mode:InvestmentMode){
  const auth=mode.authorized==null?"授权未核实":mode.authorized?"账户实盘已开":"账户实盘已关";
  return auth+" · "+mode.reason;
}

export function liveReadOnlyConflicts(input: {
  constraints?: string; soulSnippet?: string; goal?: string; liveEnabled?: boolean;
  assessmentScope?: Profile["assessmentScope"]; executionPolicy?:Profile["executionPolicy"];
}): string[] {
  if(!observationMandate(input))return [];
  const hit=restrictionText(input);
  return [hit?"观察限制来自"+(findReadOnlyRestriction(input.constraints)?"其他约束":"投资目标")+"「"+hit+"」。":"本委托保留原观察限制。"];
}
export type InferenceChoice = ModelSelection & { provider?: string };
export type InvestmentDefaults = { style?: InvestmentStyle; agent: string; model?: ModelSelection; tradeListRevision?: number; tradeList?: string[] };
export type EfficiencyWindow = {
  judgments:number; perJudgment:number|null; waits:number; progress:number; unchanged:number; inconclusive:number;
  works:number; results:number; perResult:number|null; failures:number; withEvidence:number;
  counterexamples:number; risks:number; reviewed:number; since:number; until:number;
  requests:number; unknownUsage:number; manualResumes:number; scripts:number; fields:number; elapsedMedianMs:number|null;
};
export type InferenceSpend = {
  requests:number;unknown:number;input:number;output:number;cacheReports:number;cachedInput:number|null;
  calls:Record<string,number>;
};
export type Efficiency = {
  recentWindows?:Array<InferenceSpend & {start:number;works:number;judgments:number}>;
  recentWork?:Array<InferenceSpend & {work:string;trigger:string;finished:number;interval?:number}>;
  requests:number; reported:number; cacheReports:number; input:number; output:number; cached:number|null; failures:number; completed:number;
  net:number|null; judgments:number; progress:number; waits:number; unchanged:number; inconclusive:number; unresolved:number; failedWork:number; perJudgment:number|null;
  measuredWorks:number; sampleWorks:number; median:number|null; p95:number|null; perResult:number|null; reused:number; retries:number;replays:number;resumeCalls:number;
  comparisons:{pool:string;trigger:string;mode:string;model:string;interval:number;products:number;
    current:EfficiencyWindow;prior?:EfficiencyWindow;example:{mandate:string;work:string;view?:string}}[];
  groups:{source:string;instance?:string;model:string;actualModel?:string;effort?:string;trigger:string;failures:number;requests:number;reported:number;cacheReports:number;input:number;output:number;cached:number|null}[];
  opportunities:string[];
};
export type Desk = { hostRepairs?:import("./telegram.ts").RepairChange[]; settingsError?:string; agents: AgentChoice[]; collaborators?: AgentChoice[]; models: InferenceChoice[]; channels: Topic[]; mandates: Summary[]; memory: string; defaults?: InvestmentDefaults };
