import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ColorType, AreaSeries, createChart, type UTCTimestamp } from "lightweight-charts";
import { RotateCw, Inbox, Wallet, Landmark, Shield, ChartNoAxesCombined, ArrowUpRight, ArrowDownRight } from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useColorScheme } from "@/lib/color-scheme";
import type { QuantAccount, QuantSource } from "../../../shared/quant-market";
import type {
  FillAttribution, FillShortfall, EquityRiskObservations, PortfolioSource, PositionCoverage, QuantEquityReview, QuantMarketCapitalObservation,
  TradingAttribution, TradingBinding, TradingConnection, TradingEquity,
  TradingConnectionObservation, TradingFill, TradingOrderReview, TradingPortfolio, TradingPosition, TradingRisk,
  TradingRiskReview, TradingTrader, LiveMandateLimits, TradingRun, TradingOverview,
} from "../../../shared/quant-trading";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery, useQuantStream } from "./query";
import { AssistantReports } from "./AssistantReports";
import { CollectionTimeline } from "./CollectionTimeline";
import { quantHref, quantAccountId, useQuantMarket, useQuantTheme, type PortfolioTab } from "./location";
import { QuantKpiTile, QuantMarketToggle, QuantPageBanner, QuantPagination, formatQuantState, qtr } from "./quant-ui";
import "./portfolio.css";

const PORTFOLIO_LISTS = ["positions", "orders", "fills"] as const;
const EQUITY_CAPITAL_LISTS = ["identities"] as const;
const EQUITY_ORDERS_LISTS = ["orders"] as const;
const EQUITY_REVIEW_LISTS = ["fills", "funding_receipts", "events"] as const;
const TRADER_LISTS = ["agents", "bindings", "active_strategies", "cycles"] as const;
const RISK_LISTS = ["admissions", "events", "journals", "bindings", "review_snapshots"] as const;
const ATTRIBUTION_LISTS = ["decisions", "reflections", "plans", "live_ledgers", "strategy_performance", "plan_events"] as const;
const ACCOUNT_LISTS = ["accounts"] as const;
const ITEMS = ["items"] as const;
const PORTFOLIO_SOURCES: readonly PortfolioSource[] = ["hyperliquid", "binance", "ledger"];
const CONTROL = "min-h-9 rounded-lg border border-hairline bg-card px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus sm:text-sm";
const PAGE = "w-full space-y-3";

type LocaleKey = Parameters<typeof t>[0];

function venue(source: PortfolioSource | null) {
  if (source === "hyperliquid") return "Hyperliquid";
  if (source === "binance") return "Binance";
  return source === "ledger" ? t("trading.ledger") : "—";
}

function formatNumber(value: string | number | null | undefined, percentage = false) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return new Intl.NumberFormat(intlLocale(), {
    style: percentage ? "percent" : "decimal", maximumFractionDigits: percentage ? 2 : 8,
  }).format(Number(value));
}

function formatTime(value: string | number | null | undefined) {
  if (value == null) return "—";
  const date = new Date(typeof value === "number" ? value * 1_000 : value);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(intlLocale(), {
    dateStyle: "short", timeStyle: "short",
  }).format(date) : "—";
}

function status(value: boolean) {
  return t(value ? "trading.enabled" : "trading.disabled");
}

function executionMode(value: string | null | undefined) {
  switch (value) {
    case "SHADOW": case "SHADOW_ONLY": case "NATIVE_SHADOW": return t("trading.simulatedTrading");
    case "LIVE": case "AUTO_LIVE": return t("trading.liveTrading");
    default: return value ?? "—";
  }
}

function engineType(value: string | null | undefined) {
  return value === "FACTOR_DRIVEN" ? t("trading.factorEngine") :
    value === "CONFIG_DRIVEN" ? t("trading.configEngine") : value ?? "—";
}

function admissionState(value: string) {
  switch (value) {
    case "SHADOW_PROBATION": return t("trading.validationInProgress");
    case "SHADOW_GATE_PASSED": case "SHADOW_VALIDATED": return t("trading.validationPassed");
    case "LIVE_ELIGIBLE": return t("trading.liveEligible");
    default: return executionMode(value);
  }
}

const VALIDATION_REASONS:Record<string,LocaleKey>={
  SHADOW_OBSERVATION_TOO_SHORT:"trading.validationTooShort",
  SHADOW_OBSERVATION_NOT_CURRENT:"trading.validationNotCurrent",
  SHADOW_TRADES_INSUFFICIENT:"trading.validationInsufficientTrades",
  SHADOW_RECONCILIATION_REQUIRED:"trading.validationReconciliation",
  SHADOW_NET_RETURN_NOT_POSITIVE:"trading.validationReturn",
  SHADOW_COST_PROOF_INCOMPLETE:"trading.validationCosts",
  SHADOW_DRAWDOWN_POLICY_UNCONFIGURED:"trading.validationDrawdownPolicy",
  SHADOW_DRAWDOWN_LIMIT:"trading.validationDrawdown",
  SHADOW_OBSERVATION_CONFIGURATION_CHANGED:"trading.validationConfigChanged",
  LIVE_SHADOW_GATE_FAILED:"trading.validationNotPassed",
  SHADOW_POSITION_PENDING:"trading.validationPositionPending",
  SHADOW_CYCLE_COMPLETED:"trading.simulationCycleCompleted",
};

function businessState(value:string|null|undefined) {
  if(!value)return "—";
  const label=VALIDATION_REASONS[value];
  return label?t(label):admissionState(value);
}

function Panel({ title, children }: { title: LocaleKey; children: ReactNode }) {
  return <section className="q-panel min-w-0 space-y-3 rounded-xl border border-hairline bg-card p-4">
    <h3 className="text-sm font-semibold text-ink">{t(title)}</h3>
    {children}
  </section>;
}

function Fields({ fields }: { fields: [LocaleKey, ReactNode][] }) {
  return <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-4">
    {fields.map(([label, value]) => <div key={label} className="min-w-0">
      <dt className="text-xs text-ink-secondary">{t(label)}</dt>
      <dd className="mt-0.5 break-words font-medium tabular-nums">{value ?? "—"}</dd>
    </div>)}
  </dl>;
}

function Records({ columns, records, defaultPageSize = 10, pageSizes = [10, 20, 50], fillHeight = false }: {
  columns: LocaleKey[];
  records: { key: string | number; cells: ReactNode[] }[];
  defaultPageSize?: number;
  pageSizes?: readonly number[];
  fillHeight?: boolean;
}) {
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(defaultPageSize);
  const safePage = Math.min(page, Math.max(0, Math.ceil(records.length / pageSize) - 1));
  const paged = records.slice(safePage * pageSize, (safePage + 1) * pageSize);

  if (!records.length) {
    return (
      <div className={`flex flex-col items-center justify-center gap-2 text-xs text-ink-secondary ${fillHeight ? "min-h-24 flex-1" : "min-h-28"}`}>
        <Inbox size={20} aria-hidden="true" />
        {t("trading.empty")}
      </div>
    );
  }
  return (
    <div className={fillHeight ? "flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-hairline/60" : "overflow-hidden rounded-md border border-hairline/60"}>
      <div className={`q-records overflow-auto overscroll-contain ${fillHeight ? "min-h-0 flex-1" : "max-h-[46vh]"}`}>
        <table className="w-full text-start text-xs tabular-nums">
          <thead className="sticky top-0 z-[1] border-b border-hairline bg-panel text-ink-secondary"><tr>
            {columns.map((column) => <th key={column} scope="col" className="whitespace-nowrap px-2.5 py-2 text-start text-[11px] font-medium">
              {t(column)}
            </th>)}
          </tr></thead>
          <tbody className="divide-y divide-hairline text-ink">
            {paged.map((entry) => <tr key={entry.key} className="hover:bg-raised/50">
              {entry.cells.map((cell, index) => index === 0
                ? <th key={index} scope="row" className="px-2.5 py-1.5 text-start font-medium">{cell ?? "—"}</th>
                : <td key={index} className="px-2.5 py-1.5">{cell ?? "—"}</td>)}
            </tr>)}
          </tbody>
        </table>
      </div>
      <QuantPagination
        page={safePage}
        pageSize={pageSize}
        total={records.length}
        pageSizes={pageSizes}
        onPageChange={setPage}
        onPageSizeChange={(next) => { setPageSize(next); setPage(0); }}
      />
    </div>
  );
}

function QueryStatus({ error, loading }: { error?: string; loading: boolean }) {
  if (error) return <p role="alert" className="break-words text-sm text-danger">{error}</p>;
  return loading ? <p role="status" className="text-sm text-ink-secondary">{t("trading.loading")}</p> : null;
}

function useAccountWorkspace<T>(name: string, lists: readonly (keyof T)[], staleAfter: number, enabled = true) {
  const [accountId, selectAccount] = useState(quantAccountId);
  const [revision, setRevision] = useState(0);
  const accountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(enabled ? "/api/quant/accounts" : null, revision, ACCOUNT_LISTS);
  const accounts = accountsQuery?.data?.accounts;
  const account = accounts?.find((item) => String(item.id) === accountId) ?? accounts?.[0];
  const path = enabled && account ? "/api/quant/trading/" + name + "?account_id=" + account.id : null;
  const streamPath = enabled && account && name === "portfolio" ? "/api/quant/trading/portfolio-stream?account_id=" + account.id : null;
  const stream = useQuantStream<T>(streamPath, revision);
  const snapshot = useQuantQuery<T>(!streamPath || stream?.error ? path : null, revision, lists, staleAfter);
  const query = streamPath && !stream?.error ? stream : snapshot;
  return {
    accounts, account, selectAccount, query, revision,
    error: accountsQuery?.error ?? query?.error,
    loading: enabled && (!accountsQuery || (Boolean(account) && !query)),
    refresh: () => setRevision((value) => value + 1),
  };
}

function AccountToolbar({ title, titleText, accounts, account, selectAccount, refresh }: {
  title: LocaleKey; titleText?: string; accounts?: QuantAccount[]; account?: QuantAccount;
  selectAccount: (account: string) => void; refresh: () => void;
}) {
  return <header className="flex min-w-0 flex-wrap items-center justify-between gap-3">
    <h2 className="text-base font-semibold text-ink">{titleText ?? t(title)}</h2>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <label className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-ink-secondary">
        {t("quant.account")}
        <select className={CONTROL + " max-w-full"} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => selectAccount(event.target.value)}>
          {!account && <option value="">—</option>}
          {accounts?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <button type="button" className={CONTROL + " inline-flex items-center gap-2 hover:bg-raised"} onClick={refresh}>
        <RotateCw aria-hidden="true" size={15} />{t("quant.refresh")}
      </button>
    </div>
  </header>;
}

function RunRecords({runs}:{runs:TradingRun[]}) {
  return <Records columns={["trading.role","trading.model","trading.state","trading.observedAt","trading.executionEvidence"]}
    records={runs.map(run=>({key:run.run_id,cells:[run.agent_key,run.actual_model,run.status,formatTime(run.started_at),
      <details><summary className="cursor-pointer">{run.error_code??t("trading.executionEvidence")}</summary>
        <p className="break-all text-xs">{run.task_id??run.run_id}</p>
        {run.result!=null && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(run.result,null,2)}</pre>}
      </details>]}))}/>
}

function CognitionPreviews({account,symbols}:{account:number;symbols:string[]}){
  const [open,setOpen]=useState(false);
  const [symbol,setSymbol]=useState(symbols[0]??"BTC");
  const [role,setRole]=useState<"analysis"|"decision">("analysis");
  const [revision,refresh]=useState(0);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [submitted,setSubmitted]=useState("");
  const pending=useRef<{key:string;id:string}|null>(null);
  const query=useQuantQuery<{items:{id:string;agent_key:string;state:string;error_code?:string;result:unknown;created_at:string}[]}>(
    open?"/api/quant/trading/cognition-previews?account_id="+account:null,revision,ITEMS,10_000);
  async function submit(){
    const key=role+":"+symbol;
    if(pending.current?.key!==key)pending.current={key,id:crypto.randomUUID()};
    setBusy(true);setError("");setSubmitted("");
    try{
      const reply=await api<{id:string;state:string}>("/api/quant/trading/cognition-preview",{method:"POST",
        body:JSON.stringify({account_id:account,role,symbol,request_id:pending.current.id})});
      setSubmitted(reply.id);pending.current=null;refresh(n=>n+1);
    }catch(e){setError(e instanceof ApiError?e.message:t("quant.unavailable"));}
    finally{setBusy(false);}
  }
  return <details className="rounded-lg border border-hairline p-3 space-y-2" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">{t("trading.cognitionPreview")}</summary>
    <p className="text-xs text-ink-secondary">{t("trading.cognitionPreviewHelp")}</p>
    <form className="flex flex-wrap gap-2" onSubmit={e=>{e.preventDefault();void submit();}}>
      <input className={CONTROL} aria-label={t("quant.symbol")} value={symbol} maxLength={20} pattern="[A-Z0-9]+" required onChange={e=>setSymbol(e.target.value.toUpperCase())}/>
      <select className={CONTROL} aria-label={t("trading.role")} value={role} onChange={e=>setRole(e.target.value as "analysis"|"decision")}><option value="analysis">analysis</option><option value="decision">decision</option></select>
      <button className={CONTROL} type="submit" disabled={busy||!symbol}>{t("trading.cognitionSubmit")}</button>
    </form>
    {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
    {submitted&&<p role="status" className="text-xs break-all">{submitted}</p>}
    <QueryStatus error={query?.error} loading={open&&!query}/>
    {query?.data&&<Records columns={["trading.role","trading.state","trading.executionEvidence"]} records={query.data.items.map(item=>({key:item.id,cells:[item.agent_key,item.state,
      <details><summary className="cursor-pointer break-all text-xs">{item.error_code??item.id}</summary><pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(item.result,null,2)}</pre></details>]}))}/>}
  </details>;
}

function LegacyBridgeHistory({account}:{account:number}){
  const [open,setOpen]=useState(false);
  const [offset,setOffset]=useState(0);
  const query=useQuantQuery<{items:{business_id:string;kind:string;role:string;state:string;legacy_key:string;ack_event_id?:string;error_code?:string;created_at?:string;xbrain_handoff?:{id:string;state:string;identity_basis:string;history:{version:number;action:string;from_state?:string;to_state:string;created_at:string}[]}}[];coverage:Record<string,string>;next_offset:number|null}>(
    open?"/api/quant/trading/legacy-bridge-history?"+new URLSearchParams({account_id:String(account),offset:String(offset)}):null,0,ITEMS);
  return <details className="rounded-lg border border-hairline p-3 space-y-2" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">{t("trading.legacyBridgeHistory")}</summary>
    <p className="text-xs text-ink-secondary">{t("trading.legacyBridgeHelp")}</p>
    <QueryStatus error={query?.error} loading={open&&!query}/>
    {query?.data&&<>
      <p className="text-xs break-all">{Object.entries(query.data.coverage).map(([name,state])=>name+": "+state).join(" · ")}</p>
      <Records columns={["trading.role","trading.state","trading.executionEvidence"]} records={query.data.items.map((item,index)=>({key:item.kind+":"+item.business_id+":"+index,cells:[item.role,item.state,<div className="break-all text-xs">{[item.kind,item.business_id,item.legacy_key,item.ack_event_id,item.error_code].filter(Boolean).join(" · ")}
        {item.xbrain_handoff&&<details><summary className="cursor-pointer">X-Brain · {item.xbrain_handoff.state} · {item.xbrain_handoff.identity_basis}</summary>
          {item.xbrain_handoff.history.map(event=><p key={event.version}>{event.version} · {event.action} · {event.from_state??"—"} → {event.to_state} · {formatTime(event.created_at)}</p>)}</details>}
      </div>]}))}/>
      <div className="flex gap-2"><button type="button" className={CONTROL} disabled={!offset} onClick={()=>setOffset(Math.max(0,offset-50))}>←</button>
        <button type="button" className={CONTROL} disabled={query.data.next_offset==null} onClick={()=>setOffset(query.data!.next_offset!)}>→</button></div>
    </>}
  </details>;
}

function AccountLinks({ accountId }: { accountId: number }) {
  return <nav className="flex flex-wrap gap-2" aria-label={t("quant.account")}>
    {([
      ["trader", qtr("Trading Center", "交易中心"), undefined],
      ["strategy", qtr("Factor Strategy Lab", "因子策略实验室"), undefined],
      ["attribution", qtr("Attribution Analysis", "归因分析"), undefined],
      ["settings", qtr("Exchanges", "交易所接入"), "exchanges"],
      ["settings", qtr("Risk Parameters", "风险参数"), "risk"],
      ["portfolio", qtr("Data Dashboard", "数据看板"), undefined],
    ] as const).map(([page, label, section]) => (
      <a key={`${page}:${section ?? ""}`} className={CONTROL + " inline-flex items-center hover:bg-raised"}
        href={quantHref(page, accountId, undefined, section)}>{label}</a>
    ))}
  </nav>;
}

function PortfolioAccountStatus({ error, loading, accounts }: { error?: string; loading: boolean; accounts?: QuantAccount[] }) {
  return <>
    <QueryStatus error={error} loading={loading} />
    {accounts?.length === 0 && <p className="text-sm text-ink-secondary">{t("trading.noAccounts")}</p>}
  </>;
}

function PositionRecords({ positions }: { positions: TradingPosition[] }) {
  return <Records columns={["quant.symbol", "trading.source", "trading.evidenceBasis", "trading.side",
    "trading.quantity", "trading.entryPrice", "trading.markPrice", "trading.unrealizedPnl", "trading.observedAt"]}
    records={positions.map((position) => ({
      key: (position.source ?? "ledger") + "/" + position.id,
      cells: [position.symbol, venue(position.source ?? "ledger"),
        t(position.basis === "historical_snapshot" ? "trading.historicalSnapshot"
          : position.basis === "exchange_observation" ? "trading.exchangeObservation" : "trading.ledger"),
        position.side, formatNumber(position.quantity), formatNumber(position.entry_price),
        formatNumber(position.mark_price), formatNumber(position.unrealized_pnl), formatTime(position.observed_at)],
    }))} />;
}

const POSITION_STATES = {
  available: "trading.positionAvailable", partial: "trading.positionPartial",
  not_configured: "trading.positionNotConfigured", unavailable: "trading.positionUnavailable",
} as const;

function PositionObservations({ coverage }: { coverage: PositionCoverage }) {
  return <ul className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-ink-secondary">
    {(["hyperliquid", "binance"] as const).map((source) => {
      const state = coverage[source];
      return state && <li key={source}>{venue(source)} · {t(POSITION_STATES[state])}</li>;
    })}
  </ul>;
}

export function MarketAccountPositions({ accountId, source, symbol, revision }: {
  accountId: number; source: QuantSource; symbol: string; revision: number;
}) {
  const search = new URLSearchParams({ account_id: String(accountId), source, symbol });
  type Positions = {items: TradingPosition[]; coverage: PositionCoverage};
  const stream = useQuantStream<Positions>("/api/quant/trading/positions-stream?" + search, revision);
  const snapshot = useQuantQuery<Positions>(stream?.error ? "/api/quant/trading/positions?" + search : null,
    revision, ITEMS, 30_000);
  const query = stream?.error ? snapshot : stream;
  return <Panel title="trading.positions">
    <QueryStatus error={query?.error} loading={!query} />
    {query?.data && <>
      <PositionObservations coverage={query.data.coverage} />
      <PositionRecords positions={query.data.items} />
    </>}
  </Panel>;
}

function EquityChart({ series }: { series: TradingEquity[] }) {
  const host = useRef<HTMLDivElement>(null);
  const locale = intlLocale();
  const theme = useColorScheme();

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const points = new Map<UTCTimestamp, number>();
    for (const observation of series) {
      const timestamp = Date.parse(observation.observed_at) / 1_000;
      const equity = Number(observation.equity);
      if (observation.equity != null && Number.isFinite(timestamp) && Number.isFinite(equity)) {
        const time = Math.floor(timestamp) as UTCTimestamp;
        if (!points.has(time)) points.set(time, equity);
      }
    }
    if (points.size === 0) return;
    const style = getComputedStyle(element);
    const color = (name: string) => style.getPropertyValue("--color-" + name).trim();
    const grid = style.getPropertyValue("--q-line").trim() || color("hairline");
    const page = style.getPropertyValue("--q-page").trim() || color("card");
    const accent = style.getPropertyValue("--q-accent").trim() || color("accent");
    const muted = style.getPropertyValue("--q-muted").trim() || color("ink-secondary");
    const units = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    const chart = createChart(element, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: page }, textColor: muted, fontSize: 12 },
      grid: { vertLines: { color: grid }, horzLines: { color: grid } },
      rightPriceScale: { borderColor: grid },
      timeScale: { borderColor: grid, timeVisible: true },
      localization: { locale, priceFormatter: (value: number) => units.format(value) },
    });
    chart.addSeries(AreaSeries, { lineColor: accent, lineWidth: 2, topColor: "rgba(128,80,232,0.25)", bottomColor: "rgba(128,80,232,0.015)", priceLineVisible: false, lastValueVisible: false }).setData(
      Array.from(points, ([time, value]) => ({ time, value })).sort((left, right) => left.time - right.time),
    );
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [locale, series, theme]);

  return <div className="q-chart-canvas" ref={host} role="img" aria-label={t("trading.equityHistory")} />;
}

function SnapshotStatus({ status }: { status: TradingPortfolio["hyperliquid_equity"] }) {
  if (status === "available") return null;
  return <p role="status" className="text-sm text-ink-secondary">
    {t(status === "not_configured" ? "trading.snapshotNotConfigured" : "trading.snapshotUnavailable")}
  </p>;
}

function EquitySourceSelect({source, select}: {source:PortfolioSource; select:(source:PortfolioSource)=>void}) {
  return <label className="flex items-center gap-2 text-xs text-ink-secondary">
    {t("trading.source")}
    <select className="h-8 rounded-md border border-hairline bg-card px-2 text-sm text-ink" value={source}
      onChange={event=>select(event.target.value as PortfolioSource)}>
      {PORTFOLIO_SOURCES.map(item=><option key={item} value={item}>{venue(item)}</option>)}
    </select>
  </label>;
}

function EquityHistory({history,snapshot,source,select}: {
  history:TradingPortfolio["equity_history"];snapshot:TradingPortfolio["hyperliquid_equity"];
  source:PortfolioSource;select:(source:PortfolioSource)=>void;
}) {
  const series=history[source]??[];
  return <Panel title="trading.equityDetails">
    <EquitySourceSelect source={source} select={select}/>
    {source==="hyperliquid" && <SnapshotStatus status={snapshot}/>}
    <Records columns={["trading.observedAt","trading.equity","trading.availableBalance","trading.usedMargin"]}
      records={series.map((point,index)=>({key:point.observed_at+"/"+index,cells:[
        formatTime(point.observed_at),formatNumber(point.equity),formatNumber(point.available_balance),formatNumber(point.used_margin)
      ]}))}/>
  </Panel>;
}

function PortfolioAssets({data,source,select,compactChartOnly = false}: {
  data:TradingPortfolio;source:PortfolioSource;select:(source:PortfolioSource)=>void;compactChartOnly?:boolean;
}) {
  const current=source==="ledger"?undefined:data.venue_balances?.[source];
  const latest=current?.observation??data.equity_history[source]?.[0];
  const series=data.equity_history[source]??[];
  // Change is strictly between recorded points, not investment return or PnL.
  const observed=series.filter(point=>point.equity!=null&&Number.isFinite(Number(point.equity))&&Number.isFinite(Date.parse(point.observed_at)))
    .sort((a,b)=>Date.parse(a.observed_at)-Date.parse(b.observed_at));
  const first=observed[0], last=observed.at(-1);
  const change=observed.length>1&&Number(first.equity)>0?(Number(last!.equity)-Number(first.equity))/Number(first.equity):null;
  const money=(value:string|number|null|undefined)=>value==null||!Number.isFinite(Number(value))?"—":new Intl.NumberFormat(intlLocale(),{minimumFractionDigits:2,maximumFractionDigits:2}).format(Number(value));
  const chartBlock = (
    <section className="q-chart">
      <div className="q-section-head">
        <div className="flex flex-wrap items-center gap-2.5">
          <h3 className="q-section-title">{t("trading.equityHistory")}</h3>
          <span className="q-chart-value" title={formatNumber(last?.equity)}>{money(last?.equity)}</span>
          {change!=null&&<span className="q-delta" data-negative={change<0}>{change<0?<ArrowDownRight size={14}/>:<ArrowUpRight size={14}/>} {change>0?"+":""}{formatNumber(change,true)}</span>}
        </div>
        <EquitySourceSelect source={source} select={select}/>
      </div>
      {source==="hyperliquid" && <SnapshotStatus status={data.hyperliquid_equity}/>}
      {observed.length ? <EquityChart series={series}/> : <div className="q-chart-canvas flex items-center justify-center q-subtitle">{t("trading.empty")}</div>}
      <div className="q-chart-foot">
        <span>{t("trading.observationCount")} · {observed.length}{change!=null ? ` · ${formatTime(first?.observed_at)} – ${formatTime(last?.observed_at)}` : ""}</span>
        <span>{t("trading.historicalSnapshot")}</span>
      </div>
    </section>
  );
  if (compactChartOnly) return chartBlock;
  const metrics=[
    {label:current?.status==="available"&&current.observation?"trading.currentVenueEquity":"trading.latestVenueEquity",value:latest?.equity,note:venue(source)+" · "+formatTime(latest?.observed_at),icon:ChartNoAxesCombined},
    {label:"trading.availableBalance",value:latest?.available_balance,note:venue(source),icon:Wallet},
    {label:"trading.usedMargin",value:latest?.used_margin,note:venue(source),icon:Shield},
    {label:"trading.ledgerCash",value:data.account.current_cash,note:t("trading.ledgerIndependent"),icon:Landmark},
  ] as const;
  return <div>
    <div className="q-statusline">
      <span className="q-status-tag"><i/>{engineType(data.account.engine_type)}</span>
      <span>{t("trading.autoTrading")} <b>{status(data.account.auto_trading_enabled)}</b></span>
      <span>{t("trading.initialCapital")} <b>{money(data.account.initial_capital)}</b></span>
      <span>{t("trading.frozenCash")} <b>{money(data.account.frozen_cash)}</b></span>
    </div>
    <div className="q-kpis">
      {metrics.map(({label,value,note,icon:Icon})=><section key={label} className="q-kpi">
        <div className="q-kpi-label"><span className="q-kpi-icon"><Icon size={15} aria-hidden="true"/></span>{t(label)}</div>
        <span className="q-kpi-value" title={formatNumber(value)}>{money(value)}</span>
        <div className="q-kpi-note">{note}</div>
      </section>)}
    </div>
    <div className="q-analysis">
      {chartBlock}
      <section className="q-venues">
        <div className="q-section-head"><h3 className="q-section-title">{t("trading.latestVenueEquity")}</h3></div>
        {(["binance","hyperliquid","ledger"] as const).map(item=>{
          const live=item==="ledger"?undefined:data.venue_balances?.[item];
          const observation=live?.observation??data.equity_history[item]?.[0];
          return <button type="button" key={item} onClick={()=>select(item)} aria-pressed={item===source} className="q-venue focus-visible:outline-2 focus-visible:outline-focus">
            <div className="flex items-center justify-between gap-2">
              <span className="q-venue-name"><span className="q-venue-dot" style={{background:item==="binance"?"#eba542":item==="hyperliquid"?"#b5e47d":undefined}}/>{venue(item)}</span>
              {item===source&&<span className="q-status-tag">{t("trading.selectedSource")}</span>}
            </div>
            <p className="q-venue-value" title={formatNumber(observation?.equity)}>{money(observation?.equity)}</p>
            <p className="q-venue-details">{observation?(t(live?.status==="available"&&live.observation?"trading.currentVenueEquity":"trading.historicalSnapshot")+" · "+formatTime(observation.observed_at)):t(item==="hyperliquid"&&data.hyperliquid_equity==="not_configured"?"trading.positionNotConfigured":"trading.empty")}</p>
            {observation&&<div className="q-venue-details-grid q-venue-details"><div>{t("trading.availableBalance")}<b>{money(observation.available_balance)}</b></div><div>{t("trading.usedMargin")}<b>{money(observation.used_margin)}</b></div></div>}
          </button>;
        })}
        <p className="q-section-note">{t("trading.separateEquityHelp")}</p>
      </section>
    </div>
  </div>;
}

function FillRecords({ fills }: { fills: TradingFill[] }) {
  return <Records columns={["quant.symbol", "trading.order", "trading.side", "trading.quantity",
    "trading.price", "trading.fee", "trading.observedAt"]}
    records={fills.map((fill) => ({ key: fill.id, cells: [
      fill.symbol, fill.order_id, fill.side, formatNumber(fill.quantity), formatNumber(fill.price),
      formatNumber(fill.fee), formatTime(fill.observed_at),
    ] }))} />;
}

const OVERVIEW_LISTS=["items"] as const;
function AllAccountOverview({revision,select}:{revision:number;select:(id:string)=>void}) {
  const [all,setAll]=useState(false);
  const stream=useQuantStream<TradingOverview>("/api/quant/trading/overview-stream",revision);
  const snapshot=useQuantQuery<TradingOverview>(stream?.error?"/api/quant/trading/overview":null,revision,OVERVIEW_LISTS,30_000);
  const overview=stream?.error?snapshot:stream;
  const data=overview?.data;
  return <Panel title="trading.allAccounts">
    <QueryStatus error={overview?.error} loading={!overview}/>
    <label className="flex gap-2 items-center text-sm"><input type="checkbox" checked={all} onChange={event=>setAll(event.target.checked)}/>{t("trading.showHiddenAccounts")}</label>
    <p className="text-xs text-ink-secondary">{t("trading.separateEquityHelp")}</p>
    {data && <Records columns={["quant.account","trading.ledger","trading.binanceEquity","trading.hyperliquidEquity"]}
      records={data.items.filter(item=>all||item.show_on_dashboard).map(item=>({key:item.id,cells:[
        <button className="text-start underline underline-offset-2" onClick={()=>select(String(item.id))}>{item.name}</button>,
        ...(["ledger","binance","hyperliquid"] as const).map(source=><div key={source}>
          <div>{formatNumber(item.equity[source]?.equity)}</div><time className="text-xs text-ink-secondary">{formatTime(item.equity[source]?.observed_at)}</time>
        </div>)
      ]}))}/>}
    {data?.hyperliquid_equity!=="available" && data && <p className="text-xs text-ink-secondary">{t("trading.snapshotUnavailable")} · Hyperliquid</p>}
  </Panel>;
}

function DecisionFeedCards({ runs }: { runs: TradingRun[] }) {
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(4);
  const safePage = Math.min(page, Math.max(0, Math.ceil(runs.length / pageSize) - 1));
  const paged = runs.slice(safePage * pageSize, (safePage + 1) * pageSize);

  if (!runs.length) {
    return <p className="flex flex-1 items-center justify-center py-6 text-xs text-ink-tertiary">{qtr("No recent agent decisions recorded.", "暂无最新智能体决策记录。")}</p>;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ul className="min-h-0 flex-1 space-y-1.5 overflow-auto px-3 py-2 text-xs">
        {paged.map((run) => {
          const isFail = /fail|error/i.test(run.status);
          const isOk = /complete|success|ok|done/i.test(run.status);
          return (
            <li key={run.run_id} className="rounded-lg border border-hairline bg-control p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-semibold text-ink" translate="no">{run.agent_key}</span>
                <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  isFail ? "bg-danger/15 text-danger" : isOk ? "bg-success/15 text-success" : "bg-raised text-ink-secondary"
                }`}>
                  {formatQuantState(run.status)}
                </span>
              </div>
              <div className="mt-0.5 flex items-center justify-between gap-2 text-[10px] text-ink-tertiary">
                <span className="truncate font-mono">{run.actual_model || "—"}</span>
                <span className="shrink-0 font-mono">{formatTime(run.started_at)}</span>
              </div>
              {(run.error_code || run.result != null) && (
                <details className="mt-1">
                  <summary className="cursor-pointer truncate text-[11px] text-ink-secondary">{run.error_code ?? t("trading.executionEvidence")}</summary>
                  <p className="mt-1 break-all font-mono text-[10px] text-ink-tertiary">{run.task_id ?? run.run_id}</p>
                  {run.result != null && <pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] text-ink-secondary">{JSON.stringify(run.result, null, 2)}</pre>}
                </details>
              )}
            </li>
          );
        })}
      </ul>
      <QuantPagination
        page={safePage}
        pageSize={pageSize}
        total={runs.length}
        pageSizes={[4, 8, 16]}
        onPageChange={setPage}
        onPageSizeChange={(n) => { setPageSize(n); setPage(0); }}
      />
    </div>
  );
}

export function PortfolioWorkspace({ tab, setTab: _setTab }: { tab: PortfolioTab; setTab: (tab: PortfolioTab) => void }) {
  const market = useQuantMarket();
  const equity = market === "US_EQUITY";
  const scheme = useColorScheme();
  const { theme } = useQuantTheme();
  const [sourceSelection, setSource] = useState<PortfolioSource>();
  const [timelineSource, setTimelineSource] = useState<QuantSource>("binance");
  const [recordTab, setRecordTab] = useState<"positions" | "openorders" | "orders" | "fills" | "exchangefills" | "history" | "timeline" | "accounts">(
    tab === "overview" || tab === "decisions" ? "positions" : tab,
  );
  const [eqAccountId, setEqAccountId] = useState("");
  const [eqRevision, setEqRevision] = useState(0);
  const [eqRecordTab, setEqRecordTab] = useState<"positions" | "fills" | "funding" | "identities">("positions");

  const workspace = useAccountWorkspace<TradingPortfolio>("portfolio", PORTFOLIO_LISTS, 30_000, !equity);
  const eqAccountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(equity ? "/api/quant/accounts?market_type=US_EQUITY" : null, eqRevision, ACCOUNT_LISTS);
  const eqAccounts = eqAccountsQuery?.data?.accounts ?? [];
  const eqAccount = eqAccounts.find((item) => String(item.id) === eqAccountId) ?? eqAccounts[0];
  const eqCapitalQuery = useQuantQuery<QuantMarketCapitalObservation>(
    equity && eqAccount ? "/api/quant/trading/market-capital?account_id=" + eqAccount.id : null,
    eqRevision, EQUITY_CAPITAL_LISTS, 60_000,
  );
  const eqCapital = eqCapitalQuery?.data;
  const eqTotals = eqCapital?.observed_physical_capital;
  const eqPositions = eqAccount && eqCapital
    ? eqCapital.identities.flatMap((identity) => identity.verified_account_ids?.includes(eqAccount.id)
      ? (identity.positions ?? []).filter((position) => position.market_type === "US_EQUITY") : [])
    : [];
  const eqFills = eqCapital?.recent_fills ?? [];
  const eqFunding = eqCapital?.recent_funding ?? [];

  const data = workspace.query?.data;
  const source = sourceSelection ?? (["binance", "hyperliquid", "ledger"] as const).find((item) =>
    (item !== "ledger" && data?.venue_balances?.[item]?.observation) || data?.equity_history[item]?.length) ?? "binance";
  const look = theme === "daylight" ? "studio" : theme === "obsidian" || theme === "slate" ? "midnight" : scheme === "dark" ? "midnight" : "studio";

  const toNum = (v: string | number | null | undefined): number | null => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const fmtUsd = (v: string | number | null | undefined) => {
    const n = toNum(v);
    return n == null ? "—" : new Intl.NumberFormat(intlLocale(), { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(n);
  };
  const fmtNative = (v: string | number | null | undefined, cur?: string | null) => {
    const n = toNum(v);
    if (n == null) return "—";
    const s = formatNumber(n);
    return cur ? `${s} ${cur}` : s;
  };

  const activeBalance = source === "ledger" ? null : data?.venue_balances?.[source]?.observation;
  const latestHistory = data?.equity_history[source] ?? [];
  const totalEquity = equity ? toNum(eqTotals?.observed_collateral_adjusted_equity_usd ?? eqCapital?.physical_equity_usd) : (activeBalance?.equity ?? latestHistory.at(-1)?.equity ?? data?.account.current_cash ?? null);
  const availableFunds = equity ? toNum(eqTotals?.observed_available_usd) : (activeBalance?.available_balance ?? data?.account.current_cash ?? null);
  const marginOrFrozen = equity ? toNum(eqTotals?.observed_initial_margin_usd) : (activeBalance?.used_margin ?? data?.account.frozen_cash ?? null);
  const unrealizedTotal = equity
    ? (eqPositions.length ? eqPositions.reduce((sum, p) => sum + (toNum(p.venue_reported_unrealized_pnl) ?? 0), 0) : toNum(eqTotals?.observed_standard_dex_equity_usd))
    : (data?.positions.reduce((sum, p) => sum + (toNum(p.unrealized_pnl) ?? 0), 0) ?? null);
  const openOrderCount = data ? Object.values(data.open_orders).reduce((s, o) => s + o.items.length, 0) : 0;

  // Daily equity deltas for mini bar chart (real history / fills only)
  const histEquities = latestHistory.slice(-14).map((pt) => toNum(pt.equity)).filter((v): v is number => v !== null);
  const dailyDeltas = equity
    ? eqFills.slice(-12).map((f) => toNum(f.venue_realized_pnl ?? f.venue_closed_pnl)).filter((v): v is number => v !== null)
    : histEquities.map((val, idx, arr) => idx === 0 ? 0 : val - arr[idx - 1]!).slice(1);
  const maxAbsDelta = Math.max(1e-6, ...dailyDeltas.map((d) => Math.abs(d)));

  // Position exposure shares for donut chart (real positions only)
  const exposureSlices = equity
    ? eqPositions.map((p) => ({ label: p.venue_symbol, value: Math.abs(toNum(p.gross_notional_usd) ?? toNum(p.venue_reported_notional) ?? 0) })).filter((s) => s.value > 0).slice(0, 4)
    : (data?.positions ?? []).map((p) => ({
      label: p.symbol,
      value: Math.abs((toNum(p.mark_price) ?? toNum(p.entry_price) ?? 0) * (toNum(p.quantity) ?? 0)),
    })).filter((s) => s.value > 0).slice(0, 4);
  const totalExposure = exposureSlices.reduce((s, x) => s + x.value, 0);
  const sliceColors = ["var(--qx-cyan)", "var(--qx-mint)", "var(--qx-violet)", "var(--qx-amber)"];

  // Positive vs negative positions count for win/loss donut
  const posProfit = equity
    ? eqPositions.filter((p) => (toNum(p.venue_reported_unrealized_pnl) ?? 0) >= 0).length
    : (data?.positions ?? []).filter((p) => (toNum(p.unrealized_pnl) ?? 0) >= 0).length;
  const posLoss = equity
    ? eqPositions.filter((p) => (toNum(p.venue_reported_unrealized_pnl) ?? 0) < 0).length
    : (data?.positions ?? []).filter((p) => (toNum(p.unrealized_pnl) ?? 0) < 0).length;
  const posTotal = posProfit + posLoss;
  const winPct = posTotal > 0 ? Math.round((posProfit / posTotal) * 100) : null;

  const recordTabs: Array<{ id: typeof recordTab; label: string }> = [
    { id: "positions", label: `${t("trading.positions")}${data ? ` (${data.positions.length})` : ""}` },
    { id: "openorders", label: `${t("trading.venueOpenOrders")}${data ? ` (${openOrderCount})` : ""}` },
    { id: "orders", label: `${t("trading.orders")}${data ? ` (${data.orders.length})` : ""}` },
    { id: "fills", label: `${t("trading.fills")}${data ? ` (${data.fills.length})` : ""}` },
    { id: "exchangefills", label: t("trading.exchangeFillsTab") },
    { id: "history", label: t("trading.equityDetails") },
    { id: "timeline", label: t("trading.dataTimeline") },
    { id: "accounts", label: t("trading.accountOverview") },
  ];
  const eqRecordTabs: Array<{ id: typeof eqRecordTab; label: string }> = [
    { id: "positions", label: `${t("trading.positions")}${eqCapital ? ` (${eqPositions.length})` : ""}` },
    { id: "fills", label: `${t("trading.fills")}${eqCapital ? ` (${eqFills.length})` : ""}` },
    { id: "funding", label: `${qtr("Funding Receipts", "资金费记录")}${eqCapital ? ` (${eqFunding.length})` : ""}` },
    { id: "identities", label: `${qtr("Exchange Identities", "交易所身份")}${eqCapital ? ` (${eqCapital.identities.length})` : ""}` },
  ];

  const activeAccount = equity ? eqAccount : workspace.account;
  const activeAccounts = equity ? eqAccounts : (workspace.accounts ?? []);
  const activeError = equity ? (eqAccountsQuery?.error || eqCapitalQuery?.error) : workspace.error;
  const activeLoading = equity ? (!eqAccountsQuery || (Boolean(eqAccount) && !eqCapitalQuery)) : workspace.loading;

  return (
    <section className="qx-page qx-page-fit">
      {/* Top Run & Account Status Strip matching v17_10_data_dashboard.png */}
      <header className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold text-success">
            <span className="inline-block size-2 rounded-full bg-success" />
            {qtr("Live Sync", "运行正常 · 实时同步")}
          </span>
          <span className="text-ink-secondary">{qtr("Account:", "账户:")} <strong className="text-ink">{activeAccount?.name ?? "—"}</strong></span>
          <span className="text-ink-secondary">{qtr("Source:", "数据源:")} <strong className="text-accent-text">{equity ? (eqCapital?.status ?? "US_EQUITY") : venue(source)}</strong></span>
          {equity
            ? (eqCapital?.as_of != null && <span className="font-mono text-ink-tertiary">{formatTime(eqCapital.as_of)}</span>)
            : (activeBalance?.observed_at != null && <span className="font-mono text-ink-tertiary">{formatTime(activeBalance.observed_at)}</span>)}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <QuantMarketToggle compact />
          {!equity && (
            <div className="inline-flex rounded-lg border border-hairline bg-control p-0.5 text-xs">
              {(["binance", "hyperliquid", "ledger"] as const).map((src) => (
                <button key={src} type="button" onClick={() => setSource(src)}
                  className={`rounded-md px-2.5 py-1 font-medium transition ${source === src ? "qx-pill-active" : "text-ink-secondary hover:text-ink"}`}>
                  {venue(src)}
                </button>
              ))}
            </div>
          )}
          <select aria-label={t("quant.account")} className="min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink" value={activeAccount?.id ?? ""} disabled={!activeAccount}
            onChange={(event) => equity ? setEqAccountId(event.target.value) : workspace.selectAccount(event.target.value)}>
            {!activeAccount && <option value="">—</option>}
            {activeAccounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <button type="button" className="min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink hover:bg-raised inline-flex items-center gap-1.5"
            onClick={() => equity ? setEqRevision((n) => n + 1) : workspace.refresh()}>
            <RotateCw size={13} aria-hidden="true" />{t("quant.refresh")}
          </button>
        </div>
      </header>

      {equity ? (
        <>
          {activeError && <p role="alert" className="shrink-0 text-xs text-danger">{activeError}</p>}
          {activeLoading && <p role="status" className="shrink-0 text-xs text-ink-secondary">{t("trading.loading")}</p>}
          {eqAccountsQuery?.data && !eqAccount && <p className="shrink-0 text-xs text-ink-secondary">{t("quant.noAccounts")}</p>}
        </>
      ) : (
        <PortfolioAccountStatus {...workspace} />
      )}

      {/* 6 Glowing KPI Metric Cards Row */}
      <div className="shrink-0 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <QuantKpiTile label={equity ? qtr("Collateral-Adj Equity", "账户总权益 (抵押调整)") : qtr("Total Account Equity", "账户总权益")} value={totalEquity != null ? (equity ? fmtUsd(totalEquity) : formatNumber(totalEquity)) : "—"} sub={equity ? qtr("Shared collateral deduped", "共享抵押品仅计一次") : venue(source)} tone="cyan" />
        <QuantKpiTile label={equity ? qtr("Unrealized / Std DEX", "持仓浮盈 / 独立 DEX") : qtr("Unrealized PnL", "持仓未实现盈亏")} value={unrealizedTotal != null && (equity ? true : Boolean(data?.positions.length)) ? (equity ? fmtUsd(unrealizedTotal) : formatNumber(unrealizedTotal)) : "—"} sub={qtr("Open positions", "当前持仓浮盈亏")} tone={unrealizedTotal != null && unrealizedTotal < 0 ? "coral" : "mint"} />
        <QuantKpiTile label={qtr("Available Balance", "可用资金")} value={availableFunds != null ? (equity ? fmtUsd(availableFunds) : formatNumber(availableFunds)) : "—"} sub={equity ? qtr("Observed available", "交易所已观察可用") : t("trading.ledgerCash")} tone="cyan" />
        <QuantKpiTile label={qtr("Margin / Frozen", "占用保证金 / 冻结")} value={marginOrFrozen != null ? (equity ? fmtUsd(marginOrFrozen) : formatNumber(marginOrFrozen)) : "—"} sub={equity ? qtr("Observed initial margin", "已观察初始保证金") : t("trading.frozenCash")} tone="amber" />
        <QuantKpiTile label={qtr("Positions / Fills", "持仓 / 成交数")} value={equity ? (eqCapital ? `${eqPositions.length} / ${eqFills.length}` : "—") : (data ? `${data.positions.length} / ${data.fills.length}` : "—")} sub={equity ? `${eqFunding.length} ${qtr("funding", "笔资金费")}` : `${openOrderCount} ${qtr("open orders", "挂单")}`} tone="violet" />
        <QuantKpiTile label={qtr("Engine / Mode", "引擎 / 运行态")} value={equity ? (eqCapital?.status ?? "—") : (data ? engineType(data.account.engine_type) : "—")} sub={equity ? qtr("US Equity Observed", "交易所实时观测") : (data ? executionMode(data.account.execution_mode) : "—")} tone="mint" />
      </div>

      {/* Main 2-Column Adaptive X-Arena Dashboard Grid */}
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1.85fr)_clamp(285px,24cqw,400px)]">
        {/* Left Main Column: Equity Curve + 3 Mini Analytical Panels + Unified Paginated Table */}
        <div className="flex min-h-0 min-w-0 flex-col gap-2.5">
          <section className="quant-portfolio shrink-0" data-look={look}>
            <div role="region" aria-label={qtr("Equity Curve & Venues", "账户权益曲线")} id="portfolio-panel-overview" className="q-body">
              {equity ? (
                eqCapital ? (
                  <div className="space-y-2 py-0.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-2">
                      <div>
                        <strong className="text-xs font-semibold text-ink sm:text-sm">{qtr("Observed Exchange Capital & Balances", "账户权益与交易所已观察资金")}</strong>
                        <p className="text-[11px] text-ink-secondary">{qtr("Shared collateral is counted once. Exchange coverage", "共享抵押品仅计一次。交易所覆盖状态")} · {eqCapital.status} · {formatTime(eqCapital.as_of)}</p>
                      </div>
                      <span className="rounded border border-accent-border/40 bg-raised px-2 py-0.5 text-[11px] font-medium text-accent-text" translate="no">US_EQUITY</span>
                    </div>
                    <dl className="grid grid-cols-2 gap-2.5 text-xs tabular-nums sm:grid-cols-4">
                      <div className="rounded-lg border border-hairline bg-control p-2"><dt className="text-[11px] text-ink-tertiary">{qtr("Collateral-Adj Equity", "抵押调整后权益")}</dt><dd className="mt-0.5 text-sm font-bold text-ink">{fmtUsd(eqTotals?.observed_collateral_adjusted_equity_usd)}</dd></div>
                      <div className="rounded-lg border border-hairline bg-control p-2"><dt className="text-[11px] text-ink-tertiary">{qtr("Standard DEX Equity", "独立账户权益")}</dt><dd className="mt-0.5 text-sm font-bold text-ink">{fmtUsd(eqTotals?.observed_standard_dex_equity_usd)}</dd></div>
                      <div className="rounded-lg border border-hairline bg-control p-2"><dt className="text-[11px] text-ink-tertiary">{qtr("Observed Available", "已观察可用余额")}</dt><dd className="mt-0.5 text-sm font-bold text-success">{fmtUsd(eqTotals?.observed_available_usd)}</dd></div>
                      <div className="rounded-lg border border-hairline bg-control p-2"><dt className="text-[11px] text-ink-tertiary">{qtr("Initial Margin", "已观察初始保证金")}</dt><dd className="mt-0.5 text-sm font-bold text-warning">{fmtUsd(eqTotals?.observed_initial_margin_usd)}</dd></div>
                    </dl>
                  </div>
                ) : (
                  <div className="flex h-36 flex-col items-center justify-center gap-1.5 text-xs text-ink-tertiary">
                    <strong className="text-sm text-ink">{qtr("Account Equity Curve", "账户权益曲线")}</strong>
                    <span>{activeLoading ? t("factor.loading") : qtr("Connect a US_EQUITY account to observe live exchange balances.", "绑定美股账户并同步交易所后将展示实时权益与余额。")}</span>
                  </div>
                )
              ) : data ? (
                <PortfolioAssets data={data} source={source} select={setSource} compactChartOnly />
              ) : (
                <div className="flex h-36 flex-col items-center justify-center gap-1.5 text-xs text-ink-tertiary">
                  <strong className="text-sm text-ink">{qtr("Account Equity Curve", "账户权益曲线")}</strong>
                  <span>{workspace.loading ? t("factor.loading") : qtr("Connect an account to render live equity history.", "绑定账户并同步主库行情后将展示实时权益曲线。")}</span>
                </div>
              )}
            </div>
          </section>

          {/* 3 Side-by-Side Analytical Mini Panels */}
          <div className="shrink-0 grid gap-2.5 md:grid-cols-3">
            <section className="qx-card p-2.5">
              <h3 className="mb-1.5 text-xs font-semibold text-ink">{qtr("Daily Equity Change", "每日盈亏分布")}</h3>
              {dailyDeltas.length > 0 ? (
                <div className="flex h-16 items-center justify-around gap-1">
                  {dailyDeltas.map((d, idx) => {
                    const pct = Math.max(12, Math.round((Math.abs(d) / maxAbsDelta) * 88));
                    return (
                      <div key={idx} className="flex h-full flex-1 flex-col justify-center">
                        <div className="w-full rounded-xs" style={{ height: `${pct}%`, background: d >= 0 ? "var(--qx-mint)" : "var(--qx-coral)" }} title={formatNumber(d)} />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="flex h-16 items-center justify-center text-xs text-ink-tertiary">{qtr("No daily equity series yet", "暂无逐日权益变化")}</p>
              )}
            </section>

            <section className="qx-card p-2.5">
              <h3 className="mb-1.5 text-xs font-semibold text-ink">{qtr("Position Profit Ratio", "持仓盈亏占比")}</h3>
              <div className="flex h-16 items-center justify-center gap-3">
                <svg viewBox="0 0 80 80" className="size-16 shrink-0">
                  <circle cx="40" cy="40" r="28" fill="none" stroke="var(--color-raised)" strokeWidth="10" />
                  {winPct != null && (
                    <circle cx="40" cy="40" r="28" fill="none" stroke="var(--qx-mint)" strokeWidth="10"
                      strokeDasharray={`${(winPct / 100) * 175.9} 175.9`} transform="rotate(-90 40 40)" />
                  )}
                  <text x="40" y="44" textAnchor="middle" fill="var(--color-ink)" fontSize="13" fontWeight="700">
                    {winPct != null ? `${winPct}%` : "—"}
                  </text>
                </svg>
                <div className="space-y-1 text-xs text-ink-secondary">
                  <p><span className="inline-block size-2 rounded-full bg-success me-1.5" />{qtr("Profit", "盈利")}: {posProfit}</p>
                  <p><span className="inline-block size-2 rounded-full bg-danger me-1.5" />{qtr("Loss", "亏损")}: {posLoss}</p>
                </div>
              </div>
            </section>

            <section className="qx-card p-2.5">
              <h3 className="mb-1.5 text-xs font-semibold text-ink">{qtr("Position Exposure", "持仓敞口分布")}</h3>
              {exposureSlices.length > 0 && totalExposure > 0 ? (
                <div className="flex h-16 items-center gap-2.5">
                  <svg viewBox="0 0 80 80" className="size-16 shrink-0">
                    <circle cx="40" cy="40" r="28" fill="none" stroke="var(--color-raised)" strokeWidth="10" />
                    {exposureSlices.map((s, idx) => {
                      const prev = exposureSlices.slice(0, idx).reduce((a, b) => a + b.value, 0);
                      const dash = (s.value / totalExposure) * 175.9;
                      const offset = -((prev / totalExposure) * 175.9);
                      return <circle key={s.label} cx="40" cy="40" r="28" fill="none" stroke={sliceColors[idx % sliceColors.length]} strokeWidth="10"
                        strokeDasharray={`${dash} 175.9`} strokeDashoffset={offset} transform="rotate(-90 40 40)" />;
                    })}
                  </svg>
                  <ul className="min-w-0 flex-1 space-y-0.5 text-[11px] text-ink-secondary">
                    {exposureSlices.map((s, idx) => (
                      <li key={s.label} className="flex items-center justify-between gap-1">
                        <span className="truncate"><span className="me-1 inline-block size-2 rounded-full" style={{ background: sliceColors[idx % sliceColors.length] }} />{s.label}</span>
                        <span className="font-mono text-ink">{Math.round((s.value / totalExposure) * 100)}%</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="flex h-16 items-center justify-center text-xs text-ink-tertiary">{qtr("No open exposure", "当前无持仓敞口")}</p>
              )}
            </section>
          </div>

          {/* Unified Bottom Tabbed Positions / Orders / Fills / Events Panel (Flex-Fill + Paginated) */}
          <section className="qx-card flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-3">
            {equity ? (
              <>
                <div role="tablist" aria-label={qtr("Dashboard record views", "看板明细页签")} className="shrink-0 flex flex-wrap gap-1.5 border-b border-hairline pb-2">
                  {eqRecordTabs.map((item) => (
                    <button key={item.id} type="button" role="tab" aria-selected={eqRecordTab === item.id} onClick={() => setEqRecordTab(item.id)}
                      className={`min-h-7 rounded-lg border px-2.5 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-focus ${
                        eqRecordTab === item.id ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"
                      }`}>
                      {item.label}
                    </button>
                  ))}
                </div>
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {!eqCapital ? (
                  <p className="py-6 text-center text-xs text-ink-tertiary">{activeLoading ? t("factor.loading") : t("trading.empty")}</p>
                ) : eqRecordTab === "positions" ? (
                  <Records fillHeight columns={["quant.symbol", "trading.quantity", "quant.markPrice", "trading.unrealizedPnl", "trading.usedMargin"]}
                    records={eqPositions.map((p, i) => ({
                      key: `${p.venue}:${p.venue_symbol}:${i}`,
                      cells: [`${p.venue} · ${p.venue_symbol}`, formatNumber(p.quantity), formatNumber(p.mark_price), fmtNative(p.venue_reported_unrealized_pnl, p.pnl_currency), fmtNative(p.venue_reported_margin, p.pnl_currency)],
                    }))} />
                ) : eqRecordTab === "fills" ? (
                  <Records fillHeight columns={["quant.symbol", "quant.time", "trading.quantity", "trading.price", "trading.fee", "trading.realizedPnl"]}
                    records={eqFills.map((f) => ({
                      key: f.fill_id,
                      cells: [f.symbol, formatTime(f.at), formatNumber(f.quantity), formatNumber(f.price), fmtNative(f.fee, f.fee_currency), fmtNative(f.venue_realized_pnl ?? f.venue_closed_pnl, f.pnl_currency)],
                    }))} />
                ) : eqRecordTab === "funding" ? (
                  <Records fillHeight columns={["quant.venue", "quant.symbol", "quant.time", "trading.fundingPaid"]}
                    records={eqFunding.map((r, i) => ({
                      key: `${r.venue}:${r.symbol}:${i}`,
                      cells: [r.venue, r.symbol, formatTime(r.at_ms / 1000), fmtNative(r.amount, r.currency)],
                    }))} />
                ) : (
                  <Records fillHeight columns={["quant.venue", "trading.state", "quant.marketScope", "trading.equity", "trading.observedAt"]}
                    records={eqCapital.identities.map((id, i) => ({
                      key: `${id.venue}:${i}`,
                      cells: [id.venue, id.status, id.markets.join(", "), fmtNative(id.venue_reported_equity), formatTime(id.observed_at)],
                    }))} />
                )}
                </div>
              </>
            ) : (
              <>
                <div role="tablist" aria-label={qtr("Dashboard record views", "看板明细页签")} className="shrink-0 flex flex-wrap gap-1.5 border-b border-hairline pb-2">
                  {recordTabs.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={recordTab === item.id}
                      onClick={() => setRecordTab(item.id)}
                      className={`min-h-7 rounded-lg border px-2.5 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-focus ${
                        recordTab === item.id ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                <div className="flex min-h-0 flex-1 flex-col overflow-auto">
                {!data ? (
                  <p className="py-6 text-center text-xs text-ink-tertiary">{workspace.loading ? t("factor.loading") : t("trading.empty")}</p>
                ) : (
                  <>
                    {recordTab === "positions" && (
                      <div className="flex min-h-0 flex-1 flex-col gap-1.5">
                        <PositionObservations coverage={data.position_coverage} />
                        <PositionRecords positions={data.positions} />
                      </div>
                    )}
                    {recordTab === "openorders" && (
                      <div className="flex min-h-0 flex-1 flex-col gap-1.5">
                        <PositionObservations coverage={{ hyperliquid: data.open_orders.hyperliquid.status, binance: data.open_orders.binance.status }} />
                        <Records fillHeight columns={["trading.order", "trading.source", "quant.symbol", "trading.side", "trading.orderType",
                          "trading.quantity", "trading.price", "trading.triggerPrice", "trading.reduceOnly", "trading.observedAt"]}
                          records={Object.values(data.open_orders).flatMap((observation) => observation.items.map((order) => ({
                            key: order.id, cells: [
                              order.order_id, venue(order.source), order.symbol, order.side, order.order_type,
                              formatNumber(order.quantity), formatNumber(order.price), formatNumber(order.trigger_price),
                              status(order.reduce_only), formatTime(order.observed_at),
                            ],
                          })))} />
                      </div>
                    )}
                    {recordTab === "orders" && (
                      <Records fillHeight columns={["trading.order", "quant.symbol", "trading.side", "trading.quantity",
                        "trading.executedQuantity", "trading.price", "trading.state", "trading.observedAt"]}
                        records={data.orders.map((order) => ({ key: order.id, cells: [
                          order.order_no, order.symbol, order.side, formatNumber(order.quantity), formatNumber(order.filled_quantity),
                          formatNumber(order.price), formatQuantState(order.state), formatTime(order.observed_at),
                        ] }))} />
                    )}
                    {recordTab === "fills" && <FillRecords fills={data.fills} />}
                    {recordTab === "exchangefills" && (
                      data.exchange_fills.status === "available" ? <FillRecords fills={data.exchange_fills.items} /> :
                        <p className="py-4 text-xs text-ink-secondary">
                          {t(data.exchange_fills.status === "not_configured" ? "trading.snapshotNotConfigured" : "trading.snapshotUnavailable")}
                        </p>
                    )}
                    {recordTab === "history" && <EquityHistory history={data.equity_history} snapshot={data.hyperliquid_equity} source={source} select={setSource} />}
                    {recordTab === "timeline" && (
                      <div className="space-y-2">
                        <label className="flex items-center gap-2 text-xs text-ink-secondary">{t("trading.source")}
                          <select className={CONTROL} value={timelineSource} onChange={(event) => setTimelineSource(event.target.value as QuantSource)}>
                            <option value="binance">Binance</option><option value="hyperliquid">Hyperliquid</option>
                          </select>
                        </label>
                        <CollectionTimeline key={data.account.id + ":" + timelineSource} source={timelineSource} revision={workspace.revision} fixedAccount={data.account.id} />
                      </div>
                    )}
                    {recordTab === "accounts" && (
                      <AllAccountOverview revision={workspace.revision} select={(id) => { workspace.selectAccount(id); setRecordTab("positions"); }} />
                    )}
                  </>
                )}
                </div>
              </>
            )}
          </section>
        </div>

        {/* Right Secondary Column: Compact Paginated Decision Cards + 6-Role Status + Venue Snapshot */}
        <aside className="flex min-h-0 min-w-0 flex-col gap-2.5 overflow-hidden">
          <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3.5 py-2">
              <h3 className="text-sm font-semibold text-ink">{qtr("Latest Agent Decisions", "最新智能体决策")}</h3>
              <span className="text-[11px] text-ink-tertiary tabular-nums">
                {equity ? eqFills.length : (data?.decisions?.length ?? 0)}
              </span>
            </div>
            {equity ? (
              eqFills.length ? (
                <ul className="min-h-0 flex-1 divide-y divide-hairline overflow-auto px-3.5 py-1 text-xs">
                  {eqFills.slice(0, 10).map((f) => (
                    <li key={f.fill_id} className="flex items-center justify-between gap-2 py-2">
                      <span className="font-medium text-ink">{f.symbol} · {formatNumber(f.quantity)}</span>
                      <span className="font-mono text-ink-secondary">{fmtNative(f.venue_realized_pnl ?? f.venue_closed_pnl, f.pnl_currency)}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="flex flex-1 items-center justify-center py-6 text-xs text-ink-tertiary">{qtr("No recent agent decisions recorded.", "暂无最新智能体决策记录。")}</p>
            ) : (
              <DecisionFeedCards runs={data?.decisions ?? []} />
            )}
          </section>

          <section className="qx-card shrink-0 space-y-2 p-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-ink sm:text-sm">{qtr("Agent Team Status", "智能体运行状态")}</h3>
              <a href={quantHref("trader", undefined, market)} className="text-xs text-accent-text hover:underline">{qtr("Trading Hall →", "进入大厅 →")}</a>
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-xs">
              {[
                [qtr("Market Analysis", "行情分析"), "bg-accent"],
                [qtr("Strategy Research", "策略研究"), "bg-accent"],
                [qtr("Macro News", "新闻宏观"), "bg-success"],
                [qtr("Risk Control", "风控审批"), "bg-warning"],
                [qtr("Trade Decision", "交易决策"), "bg-success"],
                [qtr("Memory Review", "复盘记忆"), "bg-accent"],
              ].map(([roleName, dot]) => (
                <a key={roleName} href={quantHref("trader", undefined, market)} className="flex items-center gap-1.5 rounded-lg border border-hairline bg-control px-2.5 py-1.5 text-ink hover:bg-raised">
                  <span className={`inline-block size-2 shrink-0 rounded-full ${dot}`} />
                  <span className="truncate">{roleName}</span>
                </a>
              ))}
            </div>
          </section>

          <section className="qx-card shrink-0 space-y-1.5 p-3">
            <h3 className="text-xs font-semibold text-ink sm:text-sm">{qtr("Venue & Account Snapshot", "核心账户与交易所快照")}</h3>
            {equity ? (
              <dl className="divide-y divide-hairline text-xs tabular-nums">
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">Binance</dt><dd className="font-mono text-ink">{fmtNative(eqCapital?.identities.find((i) => i.venue === "binance")?.venue_reported_equity)}</dd></div>
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">Hyperliquid</dt><dd className="font-mono text-ink">{fmtNative(eqCapital?.identities.find((i) => i.venue === "hyperliquid")?.venue_reported_equity)}</dd></div>
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{qtr("Standard DEX Equity", "独立 DEX 权益")}</dt><dd className="font-mono text-ink">{fmtUsd(eqTotals?.observed_standard_dex_equity_usd)}</dd></div>
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{qtr("Coverage Status", "覆盖状态")}</dt><dd className="font-medium text-ink" translate="no">{eqCapital?.status ?? "—"}</dd></div>
              </dl>
            ) : (
              <dl className="divide-y divide-hairline text-xs tabular-nums">
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">Binance</dt><dd className="font-mono text-ink">{data?.venue_balances?.binance?.observation ? formatNumber(data.venue_balances.binance.observation.equity) : "—"}</dd></div>
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">Hyperliquid</dt><dd className="font-mono text-ink">{data?.venue_balances?.hyperliquid?.observation ? formatNumber(data.venue_balances.hyperliquid.observation.equity) : "—"}</dd></div>
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{t("trading.initialCapital")}</dt><dd className="font-mono text-ink">{data ? formatNumber(data.account.initial_capital) : "—"}</dd></div>
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{t("trading.autoTrading")}</dt><dd className="font-medium text-ink">{data ? status(data.account.auto_trading_enabled) : "—"}</dd></div>
              </dl>
            )}
          </section>
        </aside>
      </div>
    </section>
  );
}

export function ManualTradingWorkspace() {
  const workspace=useAccountWorkspace<TradingPortfolio>("portfolio",PORTFOLIO_LISTS,30_000);
  const [source,setSource]=useState<QuantSource>("binance");
  const data=workspace.query?.data;
  return <section className={PAGE}>
    <AccountToolbar title="trading.manualTrading" {...workspace}/>
    <PortfolioAccountStatus {...workspace}/>
    {data && <>
      <AccountLinks accountId={data.account.id}/>
      <Panel title="trading.manualTrading">
        <p className="text-sm text-ink-secondary">{t("trading.manualReadOnly")}</p>
        <p className="text-xs text-ink-secondary">{t(data.venue_balances?.[source]?.status==="available"?"trading.currentVenueEquity":"trading.latestVenueEquity")}</p>
        <label className="flex flex-wrap items-center gap-2 text-sm">{t("trading.source")}
          <select className={CONTROL} value={source} onChange={event=>setSource(event.target.value as QuantSource)}>
            <option value="binance">Binance</option><option value="hyperliquid">Hyperliquid</option>
          </select>
        </label>
        <Fields fields={[
          ["trading.engineType",engineType(data.account.engine_type)],
          ["trading.executionMode",executionMode(data.account.execution_mode)],
          ["trading.equity",formatNumber((data.venue_balances?.[source]?.observation??data.equity_history[source][0])?.equity)],
          ["trading.availableBalance",formatNumber((data.venue_balances?.[source]?.observation??data.equity_history[source][0])?.available_balance)],
          ["trading.usedMargin",formatNumber((data.venue_balances?.[source]?.observation??data.equity_history[source][0])?.used_margin)],
          ["trading.observedAt",formatTime((data.venue_balances?.[source]?.observation??data.equity_history[source][0])?.observed_at)]
        ]}/>
      </Panel>
      <Panel title="trading.positions"><PositionObservations coverage={{[source]:data.position_coverage[source]}}/>
        <PositionRecords positions={data.positions.filter(position=>position.source===source)}/>
      </Panel>
      <Panel title="trading.venueOpenOrders">
        <PositionObservations coverage={{[source]:data.open_orders[source]?.status}}/>
        <Records columns={["trading.order","quant.symbol","trading.side","trading.orderType","trading.quantity","trading.price","trading.triggerPrice","trading.reduceOnly"]}
          records={(data.open_orders[source]?.items??[]).map(order=>({key:order.id,cells:[order.order_id,order.symbol,
            order.side,order.order_type,formatNumber(order.quantity),formatNumber(order.price),formatNumber(order.trigger_price),status(order.reduce_only)]}))}/>
      </Panel>
      {source==="hyperliquid" && <Panel title="trading.exchangeFills">
        {data.exchange_fills.status==="available" ? <FillRecords fills={data.exchange_fills.items}/> :
          <p className="text-sm text-ink-secondary">{t("trading.snapshotUnavailable")}</p>}
      </Panel>}
    </>}
  </section>;
}

function BindingRecords({ bindings }: { bindings: TradingBinding[] }) {
  return <Records columns={["trading.source", "trading.environment", "trading.engineType",
    "trading.authorized", "trading.state", "trading.observedAt"]}
    records={bindings.map((item) => ({ key: item.id, cells: [
      venue(item.exchange), item.environment, engineType(item.engine_type), status(item.write_enabled), item.status, formatTime(item.verified_at),
    ] }))} />;
}

export function TraderWorkspace() {
  const workspace = useAccountWorkspace<TradingTrader>("trader", TRADER_LISTS, 60_000);
  const data = workspace.query?.data;
  return <section className={PAGE}>
    <AccountToolbar title="trading.trader" {...workspace} />
    <CreateTrader onCreated={(id) => { workspace.selectAccount(String(id)); workspace.refresh(); }} />
    <DeletionReceipts/>
    <PortfolioAccountStatus {...workspace} />
    {data && <>
      <AccountLinks accountId={data.account.id}/>
      <Panel title="trading.accountStatus">
        <Fields fields={[
          ["trading.engineType", engineType(data.account.engine_type)],
          ["trading.accountActive", status(data.account.is_active)], ["trading.autoTrading", status(data.account.auto_trading_enabled)],
          ["trading.maxLeverage", formatNumber(data.account.max_leverage)], ["trading.defaultLeverage", formatNumber(data.account.default_leverage)],
        ]} />
      </Panel>
      {workspace.account && <RenameTrader key={workspace.account.id+":"+workspace.account.name}
        account={workspace.account.id} name={workspace.account.name} onSaved={workspace.refresh}/>}
      {data.account.engine_type==="CONFIG_DRIVEN" && <Panel title="trading.classicSettings">
        {data.classic_strategy && <Fields fields={[
          ["trading.state",status(data.classic_strategy.enabled)],
          ["trading.triggerInterval",formatNumber(data.classic_strategy.trigger_interval)],
          ["trading.source",venue(data.classic_strategy.exchange)]
        ]}/>}
        <ClassicSettingsEditor key={data.account.id+":"+JSON.stringify(data.classic_strategy)} data={data} onSaved={workspace.refresh}/>
      </Panel>}
      {data.account.engine_type === "FACTOR_DRIVEN" && <Panel title="trading.adaptiveSettings">
        {data.adaptive_settings && <Fields fields={[
          ["trading.source", venue(data.adaptive_settings.market_source)],
          ["trading.executionVenue", venue(data.adaptive_settings.execution_exchange)],
          ["trading.matching", data.adaptive_settings.auto_match == null ? null : status(data.adaptive_settings.auto_match)],
          ["trading.symbols", data.adaptive_settings.symbols?.join(", ")],
          ["trading.revision", data.adaptive_settings.revision],
        ]} />}
        <TraderSettingsForm key={data.account.id + "/" + (data.adaptive_settings?.revision ?? 0)}
          account={data.account.id} settings={data.adaptive_settings} onSaved={workspace.refresh} />
      </Panel>}
      {data.account.engine_type === "FACTOR_DRIVEN" && <Panel title="trading.cycleHistory">
        <Fields fields={[["trading.workerHeartbeat", formatTime(data.worker_heartbeat_at)]]} />
        <Records columns={["trading.event", "trading.source", "quant.symbol", "trading.state", "trading.reason", "trading.observedAt"]}
          records={data.cycles.map((item) => ({ key: item.id, cells: [
            businessState(item.event_type), venue(item.market_source), item.symbol, businessState(item.status), businessState(item.reason), formatTime(item.occurred_at),
          ] }))} />
      </Panel>}
      {data.account.engine_type==="FACTOR_DRIVEN" && <MarketProfilePanel key={data.account.id} account={data.account.id}/>}
      <Panel title="trading.roleSettings">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {(data.account.engine_type==="FACTOR_DRIVEN"?["analysis","decision","reflection","news","research","approval"]:["analysis","decision","reflection","news"]).map(role=>
            <RoleSettings key={data.account.id+":"+role+":"+JSON.stringify(data.agents.find(agent=>agent.agent_key===role)??null)} account={data.account.id} role={role}
              stored={data.agents.find(agent=>agent.agent_key===role)} onSaved={workspace.refresh}/>)}
        </div>
      </Panel>
      <DashboardVisibility key={data.account.id+":"+data.account.show_on_dashboard} account={data.account.id} visible={data.account.show_on_dashboard} onSaved={workspace.refresh}/>
      <AccountDeletionPanel key={data.account.id} account={data.account.id} onDeleted={workspace.refresh}/>
      {!!data.legacy_profiles?.length && <Panel title="trading.legacyProfiles">
        <p className="text-sm text-ink-secondary">{t("trading.legacyProfilesHelp")}</p>
        {data.legacy_profiles.map(profile=><details key={profile.key}>
          <summary className="cursor-pointer break-all text-xs">{profile.key}</summary>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(profile.value,null,2)}</pre>
        </details>)}
      </Panel>}
      {data.account.engine_type==="FACTOR_DRIVEN"&&<CognitionPreviews key={data.account.id} account={data.account.id} symbols={data.adaptive_settings?.symbols??[]}/>}
      <Panel title="trading.runHistory"><RunRecords runs={data.runs??[]}/></Panel>
      <LegacyBridgeHistory key={data.account.id} account={data.account.id}/>
      <Panel title="trading.agentBindings">
        <p className="text-sm text-ink-secondary">{t("trading.modelBindingHelp")}</p>
        <Records columns={["trading.role", "trading.state", "trading.model", "trading.timeout", "trading.retries"]}
          records={data.agents.map((agent) => ({ key: agent.id, cells: [
            agent.agent_key, status(agent.enabled), agent.model_bindings.filter((item) => item.enabled)
              .map((item) => item.display_name || item.model_key).join(", ") || "—",
            formatNumber(agent.timeout_seconds), formatNumber(agent.max_retries),
          ] }))} />
      </Panel>
      <Panel title="trading.bindings">
        <BindingRecords bindings={data.bindings} />
        <VerifyExecutionIdentity key={data.account.id} account={data.account.id} onVerified={workspace.refresh} />
      </Panel>
      <Panel title="trading.activeStrategies">
        <Records columns={["quant.symbol", "trading.source", "trading.strategy", "trading.state", "trading.revision"]}
          records={data.active_strategies.map((item) => ({ key: item.id, cells: [
            item.symbol, venue(item.market_source), item.strategy_name, item.state, item.revision,
          ] }))} />
      </Panel>
    </>}
  </section>;
}

const MATCH_PERIODS = ["3m", "5m", "15m", "1h", "4h", "1d"];
const EXECUTION_PERIODS = ["3m", "5m", "15m", "1h"];
const TRADER_NUMBERS = [
  ["max_wait_seconds", "trading.maxWait", 600, 3600, "1"],
  ["min_score", "trading.minScore", .6, 1, "any"],
  ["min_improvement", "trading.minImprovement", .1, 1, "any"],
  ["cooldown_seconds", "trading.cooldownSeconds", 3600, 86400, "1"],
] as const;

type MarketProfile = {
  revision:number; source:string; supported_points:string[]; counts:number[];
  legacy_models?:Array<{id:number;model_key:string;key:string}>;
  record_presets:Record<string,number[]>;top_periods:string[];top_forwards:string[];top_counts:number[];
  config:{timeframes:Record<string,{enabled:boolean;kline_count:number}>;data_points:string[];record_limits:Record<string,number>;evidence?:{enabled:boolean;max_kline_count:number};top_factors:{enabled:boolean;period:string;forward_period:string;top_n:number}};
};
const PROFILE_LISTS=["supported_points","counts"] as const;

function ClassicSettingsEditor({data,onSaved}:{data:TradingTrader;onSaved:()=>void}) {
  const stored=data.classic_strategy;
  const [source,setSource]=useState<QuantSource>(stored?.exchange??"hyperliquid");
  const [selected,setSelected]=useState<number[]>(()=>{
    try {
      const ids=JSON.parse(stored?.signal_pool_ids??"null");
      return Array.isArray(ids)?ids.filter(id=>Number.isInteger(id)):stored?.signal_pool_id?[stored.signal_pool_id]:[];
    } catch {return stored?.signal_pool_id?[stored.signal_pool_id]:[];}
  });
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  async function save(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setPending(true);setError("");
    const fields=new FormData(event.currentTarget);
    try{
      await api("/api/quant/trading/classic-settings",{method:"POST",body:JSON.stringify({
        account_id:data.account.id,exchange:source,price_threshold:Number(fields.get("price_threshold")),
        trigger_interval:Number(fields.get("trigger_interval")),scheduled_trigger_enabled:fields.get("scheduled")==="on",
        signal_pool_ids:selected})});
      onSaved();
    }catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  return <form className="space-y-3" onSubmit={event=>void save(event)}>
    <p className="text-sm text-ink-secondary">{t("trading.classicOwnerHelp")}</p>
    <fieldset disabled={pending||data.account.auto_trading_enabled} className="grid gap-2 sm:grid-cols-2">
      <label className="grid gap-1 text-sm">{t("trading.source")}
        <select className={CONTROL} value={source} onChange={event=>{setSource(event.target.value as QuantSource);setSelected([]);}}>
          <option value="binance">Binance</option><option value="hyperliquid">Hyperliquid</option>
        </select>
      </label>
      <label className="grid gap-1 text-sm">{t("trading.triggerInterval")}
        <input className={CONTROL} name="trigger_interval" type="number" min={30} max={86400} defaultValue={stored?.trigger_interval??150} required/>
      </label>
      <label className="grid gap-1 text-sm">{t("trading.priceThreshold")}
        <input className={CONTROL} name="price_threshold" type="number" step="any" min={0.0001} max={10} defaultValue={stored?.price_threshold??1} required/>
      </label>
      <label className="flex gap-2 items-center text-sm"><input name="scheduled" type="checkbox" defaultChecked={stored?.scheduled_trigger_enabled??true}/>{t("trading.scheduledTrigger")}</label>
      <fieldset className="space-y-1 sm:col-span-2"><legend>{t("trading.signalPools")}</legend>
        {(data.signal_pools??[]).filter(pool=>pool.exchange===source).map(pool=><label key={pool.id} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={selected.includes(pool.id)} onChange={event=>setSelected(old=>event.target.checked?[...old,pool.id]:old.filter(id=>id!==pool.id))}/>{pool.pool_name}
        </label>)}
      </fieldset>
      <button className={CONTROL} type="submit">{t("trading.saveTraderSettings")}</button>
    </fieldset>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
}

type ProfileRole="analysis"|"decision";
function MarketProfilePanel({account}:{account:number}) {
  const [revision,setRevision]=useState(0);
  const [role,setRole]=useState<ProfileRole|"">("");
  const query=useQuantQuery<MarketProfile>("/api/quant/trading/market-profile?"+new URLSearchParams({
    account_id:String(account),...(role?{role}:{})}),revision,PROFILE_LISTS);
  return <Panel title="trading.marketProfile">
    <label className="grid gap-1 text-sm">{t("trading.profileScope")}
      <select className={CONTROL} value={role} onChange={event=>setRole(event.target.value as ProfileRole|"")}>
        <option value="">{t("trading.accountProfile")}</option>
        <option value="analysis">{t("collection.timelineAnalysis")}</option>
        <option value="decision">{t("collection.timelineDecision")}</option>
      </select>
    </label>
    <p className="text-sm text-ink-secondary">{t("trading.roleProfileHelp")}</p>
    <QueryStatus error={query?.error} loading={!query}/>
    {query?.data && <MarketProfileEditor key={role+":"+query.data.revision} account={account} role={role||undefined} data={query.data}
      onSaved={()=>setRevision(value=>value+1)}/>}
  </Panel>;
}

function MarketProfileEditor({account,role,data,onSaved}:{account:number;role?:ProfileRole;data:MarketProfile;onSaved:()=>void}) {
  const [timeframes,setTimeframes]=useState(data.config.timeframes);
  const [points,setPoints]=useState(data.config.data_points);
  const [recordLimits,setRecordLimits]=useState(data.config.record_limits);
  const [top,setTop]=useState(data.config.top_factors);
  const [evidence,setEvidence]=useState(data.config.evidence??{enabled:false,max_kline_count:100});
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();setPending(true);setError("");
    try {
      await api("/api/quant/trading/market-profile",{method:"POST",body:JSON.stringify({
        account_id:account,role,expected_revision:data.revision,timeframes,data_points:points,record_limits:recordLimits,evidence,top_factors:{period:top.period,forward_period:top.forward_period,top_n:top.top_n}})});
      onSaved();
    } catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  async function importProfile(modelId:number|null) {
    if(!role)return;
    setPending(true);setError("");
    try{
      await api("/api/quant/trading/market-profile-import",{method:"POST",body:JSON.stringify({
        account_id:account,role,model_id:modelId,expected_revision:data.revision})});
      onSaved();
    }catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  return <form className="space-y-3" onSubmit={event=>void save(event)}>
    {role && <div className="flex flex-wrap gap-2 items-end">
      <label className="grid gap-1 text-sm">{t("trading.importLegacyProfile")}
        <select className={CONTROL} disabled={pending} value="" onChange={event=>{
          if(event.target.value)void importProfile(Number(event.target.value));
        }}>
          <option value="">—</option>
          {(data.legacy_models??[]).map(model=><option value={model.id} key={model.id}>{model.model_key}</option>)}
        </select>
      </label>
      <button className={CONTROL} type="button" disabled={pending||data.revision===0} onClick={()=>void importProfile(null)}>
        {t("trading.inheritAccountProfile")}
      </button>
    </div>}
    <fieldset disabled={pending} className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {Object.entries(timeframes).map(([period,selection])=><div key={period} className="flex items-center gap-2">
        <label className="flex items-center gap-2"><input type="checkbox" checked={selection.enabled}
          onChange={event=>setTimeframes(old=>({...old,[period]:{...selection,enabled:event.target.checked}}))}/>{period}</label>
        <select aria-label={period+" "+t("trading.klineCount")} className={CONTROL} value={selection.kline_count}
          onChange={event=>setTimeframes(old=>({...old,[period]:{...selection,kline_count:Number(event.target.value)}}))}>
          {data.counts.map(count=><option key={count} value={count}>{count}</option>)}
        </select>
      </div>)}
    </fieldset>
    <fieldset disabled={pending} className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from(new Set([...data.supported_points,...points])).sort().map(point=><label key={point} className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={points.includes(point)}
          onChange={event=>setPoints(old=>event.target.checked?[...old,point]:old.filter(value=>value!==point))}/>
        <span className="break-all">{point}{!data.supported_points.includes(point)&&" · "+t("trading.profileUnavailablePoint")}</span>
      </label>)}
    </fieldset>
    <fieldset disabled={pending} className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      <legend className="font-medium text-sm">{t("trading.recordLimits")}</legend>
      {Object.entries(data.record_presets).map(([key,choices])=><label key={key} className="grid gap-1 text-sm">
        {t(({indicator_values:"trading.recordLimit.indicator_values",flow:"trading.recordLimit.flow",derivatives:"trading.recordLimit.derivatives",orderbook:"trading.recordLimit.orderbook",news:"trading.recordLimit.news"} as Record<string,Parameters<typeof t>[0]>)[key])}<select className={CONTROL} value={recordLimits[key]} onChange={event=>setRecordLimits(old=>({...old,[key]:Number(event.target.value)}))}>
          {choices.map(count=><option key={count}>{count}</option>)}
        </select></label>)}
    </fieldset>
    {role!=="decision"&&<fieldset disabled={pending} className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={evidence.enabled} onChange={e=>setEvidence({...evidence,enabled:e.target.checked})}/>{t("trading.cognitionEvidence")}</label>
      <input className={CONTROL} aria-label={t("trading.klineCount")} type="number" min={1} max={100} required value={evidence.max_kline_count} onChange={e=>setEvidence({...evidence,max_kline_count:Number(e.target.value)})}/>
    </fieldset>}
    {points.includes("factors.top")&&<fieldset disabled={pending} className="grid gap-2 sm:grid-cols-3">
      <legend className="font-medium text-sm">{t("trading.topFactorConfig")}</legend>
      <label className="grid gap-1 text-sm">{t("quant.period")}<select className={CONTROL} value={top.period} onChange={event=>setTop(old=>({...old,period:event.target.value}))}>{data.top_periods.map(value=><option key={value}>{value}</option>)}</select></label>
      <label className="grid gap-1 text-sm">{t("factor.forward")}<select className={CONTROL} value={top.forward_period} onChange={event=>setTop(old=>({...old,forward_period:event.target.value}))}>{data.top_forwards.map(value=><option key={value}>{value}</option>)}</select></label>
      <label className="grid gap-1 text-sm">{t("trading.topFactorCount")}<select className={CONTROL} value={top.top_n} onChange={event=>setTop(old=>({...old,top_n:Number(event.target.value)}))}>{data.top_counts.map(value=><option key={value}>{value}</option>)}</select></label>
    </fieldset>}
    <button className={CONTROL} type="submit" disabled={pending||!points.length||!Object.values(timeframes).some(value=>value.enabled)}>
      {t("trading.saveMarketProfile")}
    </button>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
}

function RoleSettings({account,role,stored,onSaved}:{account:number;role:string;stored?:TradingTrader["agents"][number];onSaved:()=>void}) {
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values=new FormData(event.currentTarget);
    setPending(true);setError("");
    try {
      await api("/api/quant/trading/role-settings",{method:"POST",body:JSON.stringify({
        account_id:account,role,enabled:values.get("enabled")==="on",
        timeout_seconds:Number(values.get("timeout")),memory_read_enabled:values.get("read")==="on",
        memory_write_enabled:values.get("write")==="on"})});
      onSaved();
    }catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  return <form onSubmit={event=>void save(event)} className="space-y-2 rounded-lg border border-hairline p-3">
    <h4 className="font-medium">{role}</h4>
    <fieldset disabled={pending} className="space-y-2">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="enabled" defaultChecked={stored?.enabled??false}/>{t("trading.enabled")}</label>
      <label className="grid gap-1 text-sm">{t("trading.timeout")}<input className={CONTROL} type="number" name="timeout" min={1} max={3600} required defaultValue={stored?.timeout_seconds??60}/></label>
      {role!=="analysis" && <label className="flex gap-2 items-center text-sm"><input type="checkbox" name="read" defaultChecked={stored?.memory_read_enabled??false}/>{t("trading.memoryRead")}</label>}
      {!["analysis","decision"].includes(role) && <label className="flex gap-2 items-center text-sm"><input type="checkbox" name="write" defaultChecked={stored?.memory_write_enabled??false}/>{t("trading.memoryWrite")}</label>}
    </fieldset>
    <button className={CONTROL} disabled={pending} type="submit">{t("trading.saveRole")}</button>
    {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
}

type AccountDeletionDependencies={
  items:Array<{store:string;table:string;count:number;count_basis?:string}>;
  blockers:string[];coverage:Record<string,string>;can_delete:boolean;can_prepare_cleanup?:boolean;memory_cleanup?:{status:string;counts:Record<string,number|null>;blockers:string[];coverage_complete:boolean;remote_coverage:string;native_inventory?:{owner_review:Array<{source_id:string;fact_id:string;entity:string;status:string}>}|null};
  local_plan?:{mode:string;postgresql_order:string[];unresolved_tables:string[];preserve_validation_exposure:boolean;
    artifact_count:number;trace_run_count:number;trace_snapshot_count:number;manifest_hash:string;row_fingerprint?:string;row_counts?:Record<string,number>;preserved_exposure_count?:number;reconstructed_exposure_count?:number;
    historical_cleanup_receipts:{id:string;state:string;artifact_count:number;trace_run_count:number}[]};
};
const DELETION_LISTS=["items","blockers"] as const;
function DeletionReceipts(){
  const [open,setOpen]=useState(false);
  const [revision,refresh]=useState(0);
  const [busy,setBusy]=useState("");
  const [error,setError]=useState("");
  const query=useQuantQuery<{items:{id:string;account_id?:number;state:string;error?:string}[]}>(
    open?"/api/quant/trading/account-deletion-receipts":null,revision,ITEMS);
  async function retry(id:string){
    setBusy(id);setError("");
    try{await api("/api/quant/trading/account-deletion-retry",{method:"POST",body:JSON.stringify({cleanup_id:id})});}
    catch(e){setError(e instanceof ApiError?e.message:t("quant.unavailable"));}
    finally{setBusy("");refresh(n=>n+1);}
  }
  return <details className="rounded-lg border border-hairline p-3 space-y-2" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">{t("trading.deletionReceipts")}</summary>
    <QueryStatus error={query?.error} loading={open&&!query}/>
    {error&&<p role="alert" className="text-danger text-sm">{error}</p>}
    {query?.data&&<Records columns={["trading.dependency","trading.state","trading.executionEvidence"]} records={query.data.items.map(item=>({key:item.id,cells:[
      <div className="text-xs break-all">{item.account_id??"—"} · {item.id}</div>,item.state,
      item.state!=="COMPLETE"?<button type="button" className={CONTROL} disabled={!!busy} onClick={()=>void retry(item.id)}>{t("trading.retryDeletionCleanup")}</button>:item.error??"—"]}))}/>}
  </details>;
}

function AccountDeletionPanel({account,onDeleted}:{account:number;onDeleted:()=>void}){
  const [open,setOpen]=useState(false);
  const [revision,refresh]=useState(0);
  const query=useQuantQuery<AccountDeletionDependencies>(open?"/api/quant/trading/account-deletion-dependencies?account_id="+account:null,revision,DELETION_LISTS);
  const [confirm,setConfirm]=useState<"prepare"|"delete"|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function execute(){
    const fingerprint=query?.data?.local_plan?.row_fingerprint;
    if(!confirm||!fingerprint)return;
    setBusy(true);setError("");
    try{
      const action=confirm;
      const reply=await api<{deleted?:boolean;status?:string}>("/api/quant/trading/account-deletion-"+(action==="prepare"?"prepare":"confirm"),{method:"POST",
        body:JSON.stringify({account_id:account,expected_fingerprint:fingerprint,...(action==="prepare"?{request_id:crypto.randomUUID()}:{})})});
      if(reply.deleted)onDeleted();
    }catch(e){setError(e instanceof ApiError?e.message:t("quant.unavailable"));}
    finally{setBusy(false);setConfirm(null);refresh(n=>n+1);}
  }
  return <Panel title="trading.accountDeletion">
    <p className="text-sm text-ink-secondary">{t("trading.accountDeletionHelp")}</p>
    <button type="button" className={CONTROL} onClick={()=>{setOpen(true);refresh(value=>value+1);}}>{t("trading.inspectDeletionDependencies")}</button>
    {open&&<QueryStatus error={query?.error} loading={!query}/>}
    {query?.data&&<>
      <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        {Object.entries(query.data.coverage).map(([store,state])=><div key={store}><dt className="text-ink-secondary">{store}</dt><dd>{state}</dd></div>)}
      </dl>
      <Records columns={["trading.source","trading.dependency","trading.recordCount"]}
        records={query.data.items.map(item=>({key:item.store+":"+item.table,cells:[item.store,item.table,
          String(item.count)+(item.count_basis==="returned_only"?" (≥)":item.count_basis==="references_only"?" ("+t("trading.artifactReferences")+")":"")]}))}/>
      {query.data.local_plan&&<details className="space-y-2">
        <summary className="cursor-pointer text-sm font-medium">{t("trading.localDeletionPlan")}</summary>
        <p className="text-xs break-all">{query.data.local_plan.mode} · {query.data.local_plan.row_fingerprint??query.data.local_plan.manifest_hash}</p>
        <p className="text-xs break-all">{query.data.local_plan.postgresql_order.map(name=>name+(query.data!.local_plan?.row_counts?.[name]!=null?" ("+query.data!.local_plan.row_counts[name]+")":"")).join(" → ")}</p>
        {!!query.data.local_plan.unresolved_tables.length&&<p className="text-xs text-danger">{query.data.local_plan.unresolved_tables.join(", ")}</p>}
        <p className="text-xs">{t("trading.preserveValidationExposure")} · {query.data.local_plan.artifact_count} artifacts · {query.data.local_plan.trace_run_count} runs · {query.data.local_plan.trace_snapshot_count} snapshots</p>
        {query.data.local_plan.historical_cleanup_receipts.map(receipt=><p key={receipt.id} className="text-xs break-all">{receipt.id} · {receipt.state} · {receipt.artifact_count} artifacts · {receipt.trace_run_count} runs</p>)}
      </details>}
      {query.data.memory_cleanup&&<div className="space-y-1 text-sm">
        <p>GBrain · {query.data.memory_cleanup.status} · {query.data.memory_cleanup.remote_coverage}</p>
        {!query.data.memory_cleanup.coverage_complete&&<p className="text-danger text-xs">{t("sharedMemory.cleanupCoverageUnverified")}</p>}
        {!!query.data.memory_cleanup.native_inventory?.owner_review.length&&<details className="text-xs space-y-1">
          <summary className="cursor-pointer">{t("sharedMemory.nativeOwnerReview")} ({query.data.memory_cleanup.native_inventory.owner_review.length})</summary>
          <p>{t("sharedMemory.nativeOwnerReviewHelp")}</p>
          <ul className="max-h-48 overflow-auto divide-y divide-hairline" translate="no">
            {query.data.memory_cleanup.native_inventory.owner_review.map(item=><li key={item.source_id+":"+item.fact_id} className="py-1 break-all">{item.source_id} · #{item.fact_id} · {item.entity} · {item.status}</li>)}
          </ul>
        </details>}
      </div>}
      {error&&<p role="alert" className="text-danger text-sm">{error}</p>}
      {query.data.can_prepare_cleanup&&<button type="button" className={CONTROL} disabled={busy} onClick={()=>setConfirm("prepare")}>{t("trading.prepareMemoryCleanup")}</button>}
      {query.data.can_delete&&<button type="button" className={CONTROL+" text-danger"} disabled={busy} onClick={()=>setConfirm("delete")}>{t("trading.confirmAccountDeletion")}</button>}
      {confirm&&<div className="border border-hairline rounded p-3 space-y-2">
        <p className="text-sm">{t(confirm==="prepare"?"trading.prepareMemoryCleanupWarning":"trading.confirmAccountDeletionWarning")}</p>
        <div className="flex gap-2"><button type="button" className={CONTROL+" text-danger"} disabled={busy} onClick={()=>void execute()}>{t("trading.confirmAccountDeletion")}</button>
          <button type="button" className={CONTROL} disabled={busy} onClick={()=>setConfirm(null)}>{t("common.cancel")}</button></div>
      </div>}
      <ul className="space-y-1 text-sm text-ink-secondary">{query.data.blockers.map(reason=><li key={reason} className="break-all">{reason}</li>)}</ul>
    </>}
  </Panel>;
}

function DashboardVisibility({account,visible,onSaved}:{account:number;visible:boolean;onSaved:()=>void}){
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  async function change(){
    setPending(true);setError("");
    try{
      await api("/api/quant/trading/dashboard-visibility",{method:"POST",body:JSON.stringify({account_id:account,show_on_dashboard:!visible})});
      onSaved();
    }catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  return <label className="flex flex-wrap items-center gap-2 text-sm">
    <input type="checkbox" checked={visible} disabled={pending} onChange={()=>void change()}/>{t("trading.dashboardVisibility")}
    {error&&<span role="alert" className="text-danger">{error}</span>}
  </label>;
}

function RenameTrader({account,name,onSaved}:{account:number;name:string;onSaved:()=>void}) {
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value=String(new FormData(event.currentTarget).get("name")).trim();
    setPending(true);setError("");
    try {
      await api("/api/quant/trading/trader-rename",{method:"POST",body:JSON.stringify({account_id:account,name:value})});
      onSaved();
    } catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally {setPending(false);}
  }
  return <form className="flex flex-wrap gap-2 items-end" onSubmit={event=>void save(event)}>
    <label className="grid gap-1 text-sm">{t("trading.traderName")}
      <input className={CONTROL} name="name" defaultValue={name} required maxLength={100} disabled={pending}/>
    </label>
    <button className={CONTROL} disabled={pending} type="submit">{t("trading.renameTrader")}</button>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
}

function VerifyExecutionIdentity({ account, onVerified }: { account: number; onVerified: () => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [verified, setVerified] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const exchange = new FormData(event.currentTarget).get("exchange");
    setPending(true);
    setVerified(false);
    setError("");
    try {
      await api("/api/quant/trading/verify-identity", {
        method: "POST", body: JSON.stringify({ account_id: account, exchange }),
      });
      setVerified(true);
      onVerified();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }
  return <form onSubmit={(event) => void submit(event)} className="space-y-2">
    <fieldset disabled={pending} className="flex flex-wrap items-end gap-2">
      <TraderMarketSelect name="exchange" />
      <button type="submit" className={CONTROL + " hover:bg-raised"}>
        {t(pending ? "trading.verifyingIdentity" : "trading.verifyIdentity")}
      </button>
    </fieldset>
    {verified && <p role="status" className="text-sm">{t("trading.identityVerified")}</p>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
}

function PeriodSelect({ label, name, values, selected }: {
  label: LocaleKey; name: string; values: string[]; selected?: string | null;
}) {
  return <label className="grid gap-1 text-xs text-ink-secondary">{t(label)}
    <select name={name} className={CONTROL} defaultValue={selected ?? "3m"}>
      {values.map((value) => <option key={value}>{value}</option>)}
    </select>
  </label>;
}

function TraderMarketSelect({ name, selected }: { name: string; selected?: QuantSource | null }) {
  return <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.source")}
    <select name={name} className={CONTROL} defaultValue={selected ?? "hyperliquid"}>
      <option value="hyperliquid">Hyperliquid</option><option value="binance">Binance</option>
    </select>
  </label>;
}

function CreateTrader({ onCreated }: { onCreated: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const values = new FormData(event.currentTarget);
    try {
      const { id } = await api<{ id: number }>("/api/quant/trading/trader-create", {
        method: "POST", body: JSON.stringify({ name: values.get("name"), initial_capital: Number(values.get("initial_capital")),
          exchange: values.get("exchange"), matching_timeframe: values.get("matching_timeframe"),engine_type:values.get("engine_type") }),
      });
      setOpen(false);
      onCreated(id);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }
  return <div className="space-y-3">
    <button type="button" className={CONTROL + " hover:bg-raised"} aria-expanded={open} disabled={pending}
      onClick={() => { setError(""); setOpen((value) => !value); }}>{t("trading.createTrader")}</button>
    {open && <Panel title="trading.createTrader">
      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.traderName")}
            <input name="name" className={CONTROL} maxLength={100} required />
          </label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.initialCapital")}
            <input name="initial_capital" className={CONTROL} type="number" min="0.01" step="0.01"
              max={100_000_000} defaultValue={10_000} required />
          </label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.engineType")}
            <select className={CONTROL} name="engine_type" defaultValue="FACTOR_DRIVEN">
              <option value="FACTOR_DRIVEN">{t("trading.factorEngine")}</option>
              <option value="CONFIG_DRIVEN">{t("trading.configEngine")}</option>
            </select>
          </label>
          <TraderMarketSelect name="exchange" />
          <PeriodSelect name="matching_timeframe" label="trading.matchingTimeframe" values={MATCH_PERIODS} />
        </fieldset>
        <button type="submit" className={CONTROL + " hover:bg-raised"} disabled={pending}>
          {t(pending ? "trading.saving" : "trading.saveTrader")}
        </button>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      </form>
    </Panel>}
  </div>;
}

function TraderSettingsForm({ account, settings, onSaved }: {
  account: number; settings: TradingTrader["adaptive_settings"]; onSaved: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const symbols = String(values.get("symbols")).toUpperCase().split(/[\s,，]+/).filter(Boolean);
    if (!symbols.length || symbols.length > 20 || new Set(symbols).size !== symbols.length
        || symbols.some((symbol) => !/^[A-Z0-9]{1,20}$/.test(symbol))) {
      setError(t("trading.invalidSymbols"));
      return;
    }
    setPending(true);
    setError("");
    try {
      await api("/api/quant/trading/trader-settings", {
        method: "POST", body: JSON.stringify({ account_id: account, expected_revision: settings?.revision ?? 0,
          symbols, market_source: values.get("market_source"), default_timeframe: values.get("default_timeframe"),
          execution_timeframe: values.get("execution_timeframe"),
          auto_match:values.get("auto_match")==="on",memory_enabled:values.get("memory_enabled")==="on",
          symbol_overrides:Object.fromEntries(symbols.flatMap(symbol=>{
            const period=values.get("override_"+symbol);
            return period && period!=="default" ? [[symbol,String(period)]] : [];
          })),

          ...Object.fromEntries(TRADER_NUMBERS.map(([name]) => [name, Number(values.get(name))])),
        }),
      });
      onSaved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }
  return <form onSubmit={(event) => void submit(event)} className="space-y-3">
    <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.symbols")}
        <input name="symbols" className={CONTROL} defaultValue={settings?.symbols?.join(", ") ?? "BTC, ETH"}
          maxLength={419} spellCheck={false} required />
      </label>
      <TraderMarketSelect name="market_source" selected={settings?.market_source ?? "binance"} />
      <PeriodSelect name="default_timeframe" label="trading.matchingTimeframe" values={MATCH_PERIODS}
        selected={settings?.default_timeframe} />
      <PeriodSelect name="execution_timeframe" label="trading.executionTimeframe" values={EXECUTION_PERIODS}
        selected={settings?.execution_timeframe} />
      <label className="flex items-center gap-2 text-sm">
        <input name="auto_match" type="checkbox" defaultChecked={settings?.auto_match??false}/>{t("trading.matching")}
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input name="memory_enabled" type="checkbox" defaultChecked={settings?.memory_enabled??false}/>{t("trading.roleMemory")}
      </label>
      {TRADER_NUMBERS.map(([name, label, fallback, max, step]) =>
        <label key={name} className="grid gap-1 text-xs text-ink-secondary">{t(label)}
          <input name={name} className={CONTROL} type="number" min="0" max={max} step={step}
            defaultValue={settings?.[name] ?? fallback} required />
        </label>)}
    </fieldset>
    <div className="grid gap-2 sm:grid-cols-3">
      {(settings?.symbols??["BTC","ETH"]).map(symbol=><label key={symbol} className="grid gap-1 text-sm">
        {symbol} · {t("trading.symbolMatchingPeriod")}
        <select name={"override_"+symbol} className={CONTROL} defaultValue={settings?.symbol_overrides?.[symbol]??"default"}>
          <option value="default">{t("trading.matchingTimeframe")}</option>
          {MATCH_PERIODS.map(period=><option key={period} value={period}>{period}</option>)}
        </select>
      </label>)}
    </div>
    <button type="submit" className={CONTROL + " hover:bg-raised"} disabled={pending}>
      {t(pending ? "trading.saving" : "trading.saveTraderSettings")}
    </button>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
}

export function ExchangeWorkspace() {
  const [source, select] = useState("");
  const [revision, setRevision] = useState(0);
  const [managedId, setManagedId] = useState<number>();
  const [creating, setCreating] = useState(false);
  const query = useQuantQuery<{ items: TradingConnection[] }>("/api/quant/trading/connections"
    + (source ? "?source=" + source : ""), revision, ITEMS, 60_000);
  const managed = query?.data?.items.find((item) => item.id === managedId);
  const refresh = () => setRevision((value) => value + 1);
  return <section className={PAGE}>
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-base font-semibold text-ink">{t("trading.exchanges")}</h2>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm text-ink-secondary">
          {t("trading.source")}
          <select className={CONTROL} value={source} onChange={(event) => {
            select(event.target.value); setManagedId(undefined); setCreating(false);
          }}>
            <option value="">{t("trading.allVenues")}</option>
            <option value="hyperliquid">Hyperliquid</option>
            <option value="binance">Binance</option>
          </select>
        </label>
        <button type="button" className={CONTROL + " inline-flex items-center gap-2 hover:bg-raised"}
          onClick={refresh}>
          <RotateCw aria-hidden="true" size={15} />{t("quant.refresh")}
        </button>
      </div>
    </header>
    <QueryStatus error={query?.error} loading={!query} />
    {query?.data && <Panel title="trading.connectionList">
      <button type="button" className={CONTROL + " hover:bg-raised"} onClick={() => {
        setManagedId(undefined); setCreating((value) => !value);
      }}>{t(creating ? "trading.hideLimitsEditor" : "trading.createConnection")}</button>
      <Records columns={["trading.connection", "trading.source", "trading.environment", "trading.state",
        "trading.maxLeverage", "trading.defaultLeverage", "trading.boundTraders", "trading.publicAddress"]}
        records={query.data.items.map((item) => ({ key: item.id, cells: [
          <button type="button" className={CONTROL + " text-start hover:bg-raised"} disabled={!item.is_active}
            aria-pressed={item.id === managedId} onClick={() => {
              setCreating(false); setManagedId((current) => current === item.id ? undefined : item.id);
            }}>{item.name}</button>, venue(item.exchange), item.environment, status(item.is_active),
          formatNumber(item.max_leverage), formatNumber(item.default_leverage),
          item.bound_traders.map((account) => account.name + (account.market_type ? ` (${account.market_type})` : "")).join(", ") || "—",
          <span className="break-all">{item.public_address}</span>,
        ] }))} />
    </Panel>}
    {(creating || managed) && <Panel title={creating ? "trading.createConnection" : "trading.editConnection"}>
      <ConnectionEditor key={managed?.id ?? "create"} connection={managed} preferredSource={source}
        onSaved={(id) => { setCreating(false); setManagedId(id); select(""); refresh(); }} />
      {managed && <ConnectionProbe key={managed.id + "/" + revision} id={managed.id} />}
      {managed && <ConnectionLinks key={managed.id} connection={managed} revision={revision} onChanged={refresh}
        onRemoved={() => { setManagedId(undefined); refresh(); }} />}
    </Panel>}
  </section>;
}

function ConnectionProbe({ id }: { id: number }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<TradingConnectionObservation>();
  async function check() {
    setPending(true);
    setError("");
    setResult(undefined);
    try {
      setResult(await api<TradingConnectionObservation>("/api/quant/trading/connection-probe", {
        method: "POST", body: JSON.stringify({ id }),
      }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }
  return <div className="space-y-3 border-t border-hairline pt-3">
    <button type="button" className={CONTROL + " hover:bg-raised"} disabled={pending} onClick={() => void check()}>
      {t(pending ? "trading.checkingConnection" : "trading.checkConnection")}
    </button>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {result && <div role="status">
      <Fields fields={[
        ["trading.venueCapability", status(result.venue_capable)],
        ["trading.equity", result.equity != null ? formatNumber(result.equity) + (result.balance_currency ? ` ${result.balance_currency}` : "") : "—"],
        ["trading.availableBalance", formatNumber(result.available_balance)],
        ["trading.usedMargin", formatNumber(result.used_margin)],
        ["trading.state", [result.balance_scope, result.budget_complete === false ? "partial" : result.budget_complete === true ? "complete" : null].filter(Boolean).join(" · ") || null],
        ["trading.observedAt", formatTime(result.observed_at)],
      ]} />
    </div>}
  </div>;
}

export function ConnectionEditor({ connection, preferredSource, onSaved }: {
  connection?: TradingConnection; preferredSource: string; onSaved: (id: number) => void;
}) {
  const [exchange, selectExchange] = useState<QuantSource>(connection?.exchange ?? (preferredSource === "binance" ? "binance" : "hyperliquid"));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    function value(field: string) {
      return String(fields.get(field) ?? "").trim();
    }
    const venueFields = exchange === "hyperliquid"
      ? { master_wallet_address: value("master_wallet_address") || null, private_key: value("private_key") || undefined }
      : { api_key: value("api_key") || undefined, secret_key: value("secret_key") || undefined };
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const response = await api<{ id: number }>("/api/quant/trading/connection-save", {
        method: "POST", body: JSON.stringify({ id: connection?.id, name: value("name"), exchange, environment: "mainnet",
          max_leverage: Number(fields.get("max_leverage")), default_leverage: Number(fields.get("default_leverage")), ...venueFields }),
      });
      form.reset();
      setSaved(true);
      onSaved(response.id);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSaving(false);
    }
  }
  return <form autoComplete="off" className="space-y-3" onSubmit={(event) => void submit(event)}>
    <fieldset disabled={saving} className="grid gap-3 sm:grid-cols-2">
      <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.source")}
        <select name="exchange" className={CONTROL} disabled={Boolean(connection)} value={exchange}
          onChange={(event) => selectExchange(event.target.value as QuantSource)}>
          <option value="hyperliquid">Hyperliquid</option><option value="binance">Binance</option>
        </select>
      </label>
      <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.connection")}
        <input name="name" className={CONTROL + " min-w-0"} defaultValue={connection?.name} maxLength={100} required />
      </label>
      {exchange === "hyperliquid" ? <>
        <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.masterAddress")}
          <input name="master_wallet_address" className={CONTROL + " min-w-0"} defaultValue={connection?.master_wallet_address ?? ""}
            maxLength={100} spellCheck={false} />
        </label>
        <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.privateKey")}
          <input name="private_key" className={CONTROL + " min-w-0"} type="password" autoComplete="new-password"
            maxLength={500} required={!connection} />
        </label>
      </> : <>
        <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.apiKey")}
          <input name="api_key" className={CONTROL + " min-w-0"} type="password" autoComplete="new-password"
            maxLength={500} required={!connection} />
        </label>
        <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.secretKey")}
          <input name="secret_key" className={CONTROL + " min-w-0"} type="password" autoComplete="new-password"
            maxLength={500} required={!connection} />
        </label>
      </>}
      <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.maxLeverage")}
        <input name="max_leverage" className={CONTROL + " min-w-0"} type="number" min={1}
          max={exchange === "hyperliquid" ? 50 : 125} defaultValue={connection?.max_leverage ?? 3} required />
      </label>
      <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.defaultLeverage")}
        <input name="default_leverage" className={CONTROL + " min-w-0"} type="number" min={1}
          max={exchange === "hyperliquid" ? 50 : 125} defaultValue={connection?.default_leverage ?? 1} required />
      </label>
    </fieldset>
    <button type="submit" className={CONTROL + " hover:bg-raised"} disabled={saving}>{t(saving ? "trading.saving" : "trading.saveConnection")}</button>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {saved && <p role="status" className="text-sm">{t("trading.connectionSaved")}</p>}
  </form>;
}

function ConnectionLinks({ connection, revision, onChanged, onRemoved }: {
  connection: TradingConnection; revision: number; onChanged: () => void; onRemoved: () => void;
}) {
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts", revision, ACCOUNT_LISTS);
  const [accountId, setAccountId] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [remove, setRemove] = useState(false);
  async function change(action: "link" | "remove", payload: object) {
    setPending(true);
    setError("");
    try {
      await api("/api/quant/trading/connection-" + action, {
        method: "POST", body: JSON.stringify({ id: connection.id, ...payload }),
      });
      if (action === "remove") onRemoved();
      else { setAccountId(""); onChanged(); }
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setRemove(false);
      setPending(false);
    }
  }
  return <div className="space-y-3 border-t border-hairline pt-3">
    <h4 className="text-sm font-semibold">{t("trading.boundTraders")}</h4>
    {connection.bound_traders.length > 0 && <ul className="space-y-2 text-sm">
      {connection.bound_traders.map((account) => <li key={account.id + "/" + account.role}
        className="flex flex-wrap items-center gap-2">
        <span>{account.name}{account.market_type ? ` (${account.market_type})` : ""}</span>
        {account.role === "execution" && <button type="button" className={CONTROL + " hover:bg-raised"} disabled={pending}
          onClick={() => void change("link", { account_id: account.id, bind: false })}>{t("trading.unlink")}</button>}
      </li>)}
    </ul>}
    <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (accountId) void change("link", { account_id: Number(accountId), bind: true });
    }}>
      <label className="grid gap-1 text-xs text-ink-secondary">{t("quant.account")}
        <select name="account" className={CONTROL} value={accountId} onChange={(event) => setAccountId(event.target.value)} disabled={pending}>
          <option value="">—</option>
          {accounts?.data?.accounts.filter((account) =>
            !connection.bound_traders.some((bound) => bound.id === account.id)).map((account) => (
            <option value={account.id} key={account.id}>{account.name}</option>
          ))}
        </select>
      </label>
      <button type="submit" className={CONTROL + " hover:bg-raised"} disabled={!accountId || pending}>{t("trading.link")}</button>
    </form>
    <button type="button" className={CONTROL + " text-danger hover:bg-raised"} disabled={pending || connection.bound_traders.length > 0}
      onClick={() => setRemove(true)}>{t("trading.removeConnection")}</button>
    {(error || accounts?.error) && <p role="alert" className="text-sm text-danger">{error || accounts?.error}</p>}
    <ConfirmDialog open={remove} pending={pending} title={t("trading.removeConnection")}
      body={t("trading.removeConnectionNamed", { name: connection.name })}
      confirmLabel={t("trading.removeConnection")} onConfirm={() => void change("remove", {})}
      onCancel={() => { if (!pending) setRemove(false); }} />
  </div>;
}

const MANDATE_DEFAULTS: LiveMandateLimits = {
  symbols: ["BTC", "ETH"], max_trade_risk: .005, max_daily_loss: .02, max_drawdown: .1,
  max_slippage: .002, max_positions: 2, max_orders_per_hour: 4, max_consecutive_losses: 3, cooldown_seconds: 3600,
};
const MANDATE_FIELDS = [
  ["max_trade_risk","trading.mandateTradeRisk",.000001,.05,.000001],
  ["max_daily_loss","trading.dailyLossLimit",.000001,.2,.000001],
  ["max_drawdown","trading.drawdownLimit",.000001,.5,.000001],
  ["max_slippage","trading.mandateSlippage",.000001,.02,.000001],
  ["max_positions","trading.mandatePositions",1,20,1],
  ["max_orders_per_hour","trading.mandateOrderRate",1,100,1],
  ["max_consecutive_losses","trading.mandateLossStreak",1,20,1],
  ["cooldown_seconds","trading.mandateCooldown",0,86400,1],
] as const;

function LiveMandateEditor({accountId,data,onSaved}: {accountId:number;data:TradingRisk;onSaved:()=>void}) {
  const [exchange,setExchange]=useState<QuantSource>(data.mandate?.exchange ?? "binance");
  const [draft,setDraft]=useState<LiveMandateLimits>(data.mandate?.limits ?? MANDATE_DEFAULTS);
  const [symbols,setSymbols]=useState(draft.symbols.join(", "));
  const [enabled,setEnabled]=useState(false);
  const [confirm,setConfirm]=useState<"save"|"stop"|null>(null);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  async function submit(action:"save"|"stop") {
    setPending(true);setError("");
    try {
      const body=action==="stop"?{account_id:accountId}:{
        account_id:accountId,expected_revision:data.mandate?.revision??0,exchange,enabled,
        authorization:enabled?"AUTO_LIVE":"SHADOW_ONLY",
        limits:{...draft,symbols:symbols.split(",").map(value=>value.trim().toUpperCase()).filter(Boolean)},
      };
      await api("/api/quant/trading/"+(action==="stop"?"emergency-stop":"live-mandate"),{
        method:"POST",body:JSON.stringify(body),
      });
      setEnabled(false);onSaved();
    } catch (failure) {
      setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));
    } finally {setPending(false);setConfirm(null);}
  }
  return <Panel title="trading.mandateSettings">
    <p className="text-sm text-ink-secondary">{t("trading.mandateSettingsHelp")}</p>
    <form className="space-y-3" onSubmit={event=>{
      event.preventDefault();
      if(enabled || data.mandate?.enabled)setConfirm("save");else void submit("save");
    }}>
      <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.source")}
          <select className={CONTROL} value={exchange} disabled={Boolean(data.mandate)}
            onChange={event=>setExchange(event.target.value as QuantSource)}>
            <option value="binance">Binance</option><option value="hyperliquid">Hyperliquid</option>
          </select>
        </label>
        <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.mandateSymbols")}
          <input className={CONTROL} value={symbols} required onChange={event=>setSymbols(event.target.value)} />
        </label>
        {MANDATE_FIELDS.map(([key,label,min,max,step])=><label key={key} className="grid gap-1 text-xs text-ink-secondary">
          {t(label)}
          <input className={CONTROL} type="number" min={min} max={max} step={step} required
            value={draft[key]} onChange={event=>setDraft(old=>({...old,[key]:Number(event.target.value)}))}/>
        </label>)}
      </fieldset>
      <label className="flex gap-2 items-center text-sm">
        <input type="checkbox" checked={enabled} disabled={pending}
          onChange={event=>setEnabled(event.target.checked)}/>{t("trading.explicitLiveAuthorization")}
      </label>
      <div className="flex flex-wrap gap-2">
        <button className={CONTROL} type="submit" disabled={pending}>{t("trading.saveMandate")}</button>
        {data.mandate && <button className={CONTROL+" text-danger"} type="button" disabled={pending}
          onClick={()=>setConfirm("stop")}>{t("trading.emergencyStop")}</button>}
      </div>
    </form>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    <ConfirmDialog open={confirm!==null} pending={pending}
      title={t(confirm==="stop"?"trading.emergencyStop":"trading.saveMandate")}
      body={t(confirm==="stop"||!enabled?"trading.emergencyStopHelp":"trading.explicitLiveHelp")}
      confirmLabel={t(confirm==="stop"?"trading.emergencyStop":"trading.saveMandate")}
      onConfirm={()=>{if(confirm)void submit(confirm);}} onCancel={()=>{if(!pending)setConfirm(null);}}/>
  </Panel>;
}

export function RiskWorkspace() {
  const workspace = useAccountWorkspace<TradingRisk>("risk", RISK_LISTS, 30_000);
  const data = workspace.query?.data;
  return <section className={PAGE}>
    <AccountToolbar title="trading.risk" {...workspace} />
    <PortfolioAccountStatus {...workspace} />
    {data && <>
      {workspace.account && <AccountLinks accountId={workspace.account.id}/>}
      <Panel title="trading.riskConstraints">
        <Fields fields={[
          ["trading.maxLeverage", formatNumber(data.limits.max_leverage)],
          ["trading.marginPerEntry", formatNumber(data.limits.margin_per_entry, true)],
          ["trading.marginTotal", formatNumber(data.limits.margin_total, true)],
          ["trading.stopRisk", formatNumber(data.limits.stop_risk, true)],
          ["trading.minStopDistance", formatNumber(data.limits.stop_min, true)],
          ["trading.minTakeProfitDistance", formatNumber(data.limits.take_profit_min, true)],
          ["trading.entryDeviation", formatNumber(data.limits.entry_deviation, true)],
        ]} />
        {workspace.account && <RiskSettingsEditor key={workspace.account.id} accountId={workspace.account.id}
          limits={data.limits} onSaved={workspace.refresh} />}
      </Panel>
      {workspace.account && <RiskReviewPanel key={workspace.account.id} account={workspace.account.id}
        snapshots={data.review_snapshots} />}
      <Panel title="trading.riskRuntime">
        <Fields fields={[
          ["trading.engineType", engineType(data.engine_type)],
          ["trading.source",venue(data.risk_source??null)],
          ["trading.reportedReady", data.heartbeat && status(data.heartbeat.reported_ready)],
          ["trading.latestHeartbeat", formatTime(data.heartbeat?.completed_at)],
          ["trading.liveMandate", data.mandate && status(data.mandate.enabled)],
          ["trading.executionVenue", data.mandate && venue(data.mandate.exchange)],
          ["trading.identityStatus", data.mandate?.identity_status],
          ["trading.writeEnabled", data.mandate && status(data.mandate.identity_write_enabled)],
          ["trading.verifiedAt", formatTime(data.mandate?.identity_verified_at)],
          ["trading.dailyLossLimit", formatNumber(data.mandate?.max_daily_loss_ratio, true)],
          ["trading.drawdownLimit", formatNumber(data.mandate?.max_drawdown_ratio, true)],
          ["trading.consecutiveLosses", formatNumber(data.capital?.consecutive_losses)],
          ["trading.cooldownUntil", formatTime(data.capital?.cooldown_until || null)],
        ]} />
      </Panel>
      {data.runtime_policy && <Panel title="trading.runtimeLimits">
        <Fields fields={[
          ["trading.riskTick",formatNumber(data.runtime_policy.risk_tick_interval_seconds)],
          ["trading.riskMaxDelay",formatNumber(data.runtime_policy.risk_max_delay_seconds)],
          ["trading.riskHeartbeatTimeout",formatNumber(data.runtime_policy.risk_heartbeat_timeout_seconds)],
          ["trading.reconcileInterval",formatNumber(data.runtime_policy.reconcile_interval_seconds)],
          ["trading.maxGrossExposure",formatNumber(data.runtime_policy.max_gross_exposure_ratio,true)],
          ["trading.marginTotal",formatNumber(data.runtime_policy.max_margin_ratio,true)],
          ["trading.stopRisk",formatNumber(data.runtime_policy.max_stop_risk_ratio,true)],
          ["trading.maxLeverage",formatNumber(data.runtime_policy.leverage_cap)],
        ]}/>
      </Panel>}
      {data.capital && <Panel title="trading.capitalState">
        <Fields fields={[["trading.peakEquity",formatNumber(data.capital.peak_equity)],
          ["trading.dayStartEquity",formatNumber(data.capital.day_start_equity)],
          ["trading.equity",formatNumber(data.capital.last_equity)],
          ["trading.observedAt",formatTime(data.capital.updated_at)]]}/>
      </Panel>}
      {workspace.account && data.engine_type==="FACTOR_DRIVEN" && <LiveMandateEditor
        key={workspace.account.id+":"+ (data.mandate?.revision??0)} accountId={workspace.account.id}
        data={data} onSaved={workspace.refresh}/>}
      {data.native_live_observation && <Panel title="trading.nativeLiveObservation">
        <Fields fields={[
          ["trading.observedAt", formatTime(data.native_live_observation.completed_at)],
          ["trading.nativeObservationCurrent", status(data.native_live_observation.current)],
          ["trading.nativeObservationPassed", status(data.native_live_observation.current && data.native_live_observation.checks_passed)],
          ["trading.reason", data.native_live_observation.blockers.join(", ")],
        ]} />
        <details><summary className="cursor-pointer">{t("trading.executionEvidence")}</summary>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(data.native_live_observation, null, 2)}</pre>
        </details>
      </Panel>}
      {data.local_authorization && <Panel title="trading.localAuthorization">
        <Fields fields={[
          ["trading.state", executionMode(data.local_authorization.scope)],
          ["trading.reason", [...data.local_authorization.local_blockers, ...data.local_authorization.remaining_gates].join(", ")],
          ["trading.observedAt", formatTime(data.local_authorization.checked_at)],
        ]} />
        <details><summary className="cursor-pointer">{t("trading.executionEvidence")}</summary>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(data.local_authorization, null, 2)}</pre>
        </details>
      </Panel>}
      <Panel title="trading.bindings"><BindingRecords bindings={data.bindings} /></Panel>
      <Panel title="trading.admissions">
        <Records columns={["trading.strategy", "trading.state", "trading.reason", "trading.shadowObservedSeconds",
          "trading.shadowClosedTrades", "trading.observedAt"]}
          records={data.admissions.map((item) => ({ key: item.id, cells: [
            item.strategy_name, admissionState(item.state), <div className="space-y-1">
              <div>{item.shadow_blockers?.length ? item.shadow_blockers.map(businessState).join(" · ") : businessState(item.reason)}</div>
              {item.revalidation_required && <p>{t("trading.revalidationRequired")}</p>}
              {item.revalidation_job && <p className="break-all">{t("strategy.revalidationStatus")} · {[item.revalidation_job.state,item.revalidation_job.conclusion,item.revalidation_job.error_code,item.revalidation_job.job_id].filter(Boolean).join(" · ")}</p>}
              {item.shadow_gate_preview && <details><summary className="cursor-pointer">{t("trading.shadowGatePreview")}</summary>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(item.shadow_gate_preview,null,2)}</pre>
              </details>}
            </div>,
            formatNumber(item.observed_seconds), formatNumber(item.closed_trades),
            formatTime(item.last_observed_at || item.checked_at || item.updated_at),
          ] }))} />
      </Panel>
      <Panel title="trading.protection">
        <Records columns={["quant.symbol", "trading.action", "trading.state", "trading.protectionStatus",
          "trading.executionEvidence", "trading.observedAt"]}
          records={data.journals.map((item) => ({ key: item.id, cells: [
            item.symbol, item.position_action, item.state,
            item.protection_status == null ? null : status(item.protection_status === "true"),
            <details className="min-w-40">
              <summary className="cursor-pointer py-1 focus-visible:outline-2 focus-visible:outline-focus">
                {item.order_id ?? item.client_order_id}
              </summary>
              <Fields fields={[
                ["trading.order", item.order_id], ["trading.clientOrder", item.client_order_id],
                ["trading.executedQuantity", formatNumber(item.filled_quantity)],
                ["trading.stopPrice", formatNumber(item.stop_loss)], ["trading.takeProfitPrice", formatNumber(item.take_profit)],
                ["trading.stopOrder", item.stop_order_id], ["trading.takeProfitOrder", item.take_profit_order_id],
                ["trading.ledgerStatus", item.ledger_status ?? item.fill_cost_status],
                ["trading.reason", item.reconcile_error],
              ]} />
              {item.native_receipt_observed_at && <details className="py-1">
                <summary className="cursor-pointer">{t("trading.nativeReceiptEvidence")}</summary>
                <Fields fields={[
                  ["trading.nativeReceiptStatus", item.native_receipt_status],
                  ["trading.ledgerStatus", item.native_ledger_status],
                  ["trading.nativeFundingCoverage", item.native_funding_coverage],
                  ["trading.nativeHistoricalBinding", item.native_historical_binding_recorded == null ? null : status(item.native_historical_binding_recorded)],
                  ["trading.orderAssessment", item.native_order_assessment?.suggested_state],
                  ["trading.reason", item.native_order_assessment?.blockers.join(", ")],
                  ["trading.observedAt", formatTime(Number(item.native_receipt_observed_at))],
                ]} />
                {(() => {
                  const cf = (item as Record<string, unknown>).venue_cashflows as {
                    reported_realized_pnl?: string | number | null;
                    reported_pnl_currency?: string | null;
                    fees_by_currency?: Record<string, string>;
                    funding_receipts?: Array<{ currency: string | null; amount: string }> | null;
                  } | undefined;
                  if (!cf) return null;
                  const fees = cf.fees_by_currency
                    ? Object.entries(cf.fees_by_currency).map(([ccy, amt]) => `${formatNumber(amt)} ${ccy}`).join(", ")
                    : null;
                  const fundingByCcy = cf.funding_receipts
                    ? Object.entries(cf.funding_receipts.reduce<Record<string, number>>((acc, rec) => {
                      const key = rec.currency ?? "NATIVE";
                      const val = Number(rec.amount);
                      if (Number.isFinite(val)) acc[key] = (acc[key] ?? 0) + val;
                      return acc;
                    }, {})).map(([ccy, sum]) => `${formatNumber(sum)} ${ccy}`).join(", ")
                    : null;
                  return <Fields fields={[
                    ["trading.realizedPnl", cf.reported_realized_pnl != null ? `${formatNumber(cf.reported_realized_pnl)}${cf.reported_pnl_currency ? ` ${cf.reported_pnl_currency}` : ""}` : "—"],
                    ["trading.observedFees", fees || "—"],
                    ["trading.fundingPaid", fundingByCcy || "—"],
                  ]} />;
                })()}
              </details>}
              {item.observed_protection && <Fields fields={[
                ["trading.venueObservation", t(POSITION_STATES[item.observed_protection.coverage])],
                ["trading.observedAt", formatTime(item.observed_protection.checked_at)],
                ["trading.venueStopOrder", protectionPresence(item.observed_protection.stop_loss)],
                ["trading.venueTakeProfitOrder", protectionPresence(item.observed_protection.take_profit)],
                ["trading.protectionStatus", item.observed_protection.fully_confirmed == null ? null : status(item.observed_protection.fully_confirmed)],
              ]} />}
              {workspace.account && item.can_review_order &&
                <OrderReview account={workspace.account.id} id={item.id} />}
              {workspace.account && item.can_manage_protection && item.position_revision!=null &&
                <ProtectionChangeEditor key={item.id+":"+item.position_revision} account={workspace.account.id}
                  item={item} onSaved={workspace.refresh}/> }
            </details>,
            formatTime(item.updated_at),
          ] }))} />
      </Panel>
      <Panel title="trading.riskEvents">
        <Records columns={["trading.event", "quant.symbol", "trading.reason", "trading.observedAt"]}
          records={data.events.map((item) => ({ key: item.id, cells: [
            businessState(item.event_type), item.symbol, businessState(item.error_code ?? item.reason), formatTime(item.occurred_at),
          ] }))} />
      </Panel>
    </>}
  </section>;
}

function ProtectionChangeEditor({account,item,onSaved}:{
  account:number;item:TradingRisk["journals"][number];onSaved:()=>void;
}) {
  const [action,setAction]=useState<"MOVE_STOP"|"ADJUST_TAKE_PROFIT">("MOVE_STOP");
  const [price,setPrice]=useState(String(item.stop_loss??""));
  const [pending,setPending]=useState(false);
  const [confirm,setConfirm]=useState(false);
  const [error,setError]=useState("");
  const [requestId,setRequestId]=useState(()=>crypto.randomUUID());
  async function submit() {
    setPending(true);setError("");
    try {
      await api("/api/quant/trading/protection-change",{method:"POST",body:JSON.stringify({
        account_id:account,root_id:item.id,expected_revision:item.position_revision,
        request_id:requestId,action,price:Number(price),
      })});
      setRequestId(crypto.randomUUID());setConfirm(false);onSaved();
    } catch (failure) {setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally {setPending(false);}
  }
  return <div className="space-y-2 border-t border-hairline pt-2">
    <form className="flex flex-wrap gap-2 items-end" onSubmit={event=>{event.preventDefault();setConfirm(true);}}>
      <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.protectionChange")}
        <select className={CONTROL} value={action} disabled={pending} onChange={event=>{
          const next=event.target.value as typeof action;setAction(next);
          setPrice(String((next==="MOVE_STOP"?item.stop_loss:item.take_profit)??""));
          setRequestId(crypto.randomUUID());
        }}>
          <option value="MOVE_STOP">{t("trading.stopPrice")}</option>
          <option value="ADJUST_TAKE_PROFIT">{t("trading.takeProfitPrice")}</option>
        </select>
      </label>
      <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.protectionNewPrice")}
        <input className={CONTROL+" w-32"} type="number" min={Number.MIN_VALUE} step="any" value={price}
          disabled={pending} required onChange={event=>{setPrice(event.target.value);setRequestId(crypto.randomUUID());}}/>
      </label>
      <button className={CONTROL} disabled={pending} type="submit">{t("trading.protectionSubmit")}</button>
    </form>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    <ConfirmDialog open={confirm} pending={pending} title={t("trading.protectionChange")}
      body={t("trading.protectionChangeHelp")} confirmLabel={t("trading.protectionSubmit")}
      onConfirm={()=>void submit()} onCancel={()=>{if(!pending)setConfirm(false);}}/>
  </div>;
}

function OrderReview({ account, id }: { account: number; id: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<TradingOrderReview>();
  async function check() {
    setPending(true);
    setResult(undefined);
    setError("");
    try {
      setResult(await api<TradingOrderReview>("/api/quant/trading/review-order", {
        method: "POST", body: JSON.stringify({ account_id: account, id }),
      }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }
  return <div className="space-y-2 py-2">
    <button type="button" className={CONTROL + " hover:bg-raised"} disabled={pending} onClick={() => void check()}>
      {t(pending ? "trading.checkingOrder" : "trading.checkOrder")}
    </button>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {result && <div role="status"><Fields fields={[
      ["trading.order", result.order_id], ["trading.venueOrderStatus", result.status],
      ["trading.executedQuantity", formatNumber(result.filled_quantity)],
      ["trading.journalFilledQuantity", formatNumber(result.recorded_quantity)],
      ["trading.orderAssessment", result.assessment?.suggested_state],
      ["trading.reason", result.assessment?.blockers.join(", ")],
      ["trading.observedAt", formatTime(result.observed_at)],
    ]} /></div>}
    {result?.quantity_differs && <p className="text-sm text-warning">{t("trading.orderQuantityDiffers")}</p>}
  </div>;
}

function RiskReviewPanel({ account, snapshots }: {
  account: number; snapshots: TradingRisk["review_snapshots"];
}) {
  const [snapshotId, select] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<TradingRiskReview>();
  const selected = snapshots.find((item) => item.snapshot_id === snapshotId) ?? snapshots[0];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    setPending(true);
    setResult(undefined);
    setError("");
    try {
      setResult(await api<TradingRiskReview>("/api/quant/trading/review-risk", {
        method: "POST", body: JSON.stringify({ account_id: account, source: selected.source,
          symbol: selected.symbol, snapshot_id: selected.snapshot_id }),
      }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }

  return <Panel title="trading.riskReview">
    {selected ? <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void submit(event)}>
      <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.recordedSnapshot")}
        <select className={CONTROL} value={selected.snapshot_id} disabled={pending} onChange={(event) => {
          select(event.target.value); setResult(undefined); setError("");
        }}>
          {snapshots.map((item) => <option value={item.snapshot_id} key={item.snapshot_id}>
            {item.symbol} · {venue(item.source)} · {formatTime(item.observed_at)}
          </option>)}
        </select>
      </label>
      <button className={CONTROL + " hover:bg-raised"} type="submit" disabled={pending}>
        {t(pending ? "trading.reviewingRisk" : "trading.runRiskReview")}
      </button>
    </form> : <p className="text-sm text-ink-secondary">{t("trading.noRiskReviewEvidence")}</p>}
    {error && <p className="text-sm text-danger" role="alert">{error}</p>}
    {result && <div role="status"><Fields fields={[
      ["trading.executionVenue", venue(result.exchange)], ["trading.observedAt", formatTime(result.observed_at)],
      ["trading.priorRiskReason", result.prior_reason], ["trading.reason", result.reason],
      ["trading.leverage", formatNumber(result.leverage)],
      ["trading.targetPortion", formatNumber(result.target_portion, true)],
    ]} /></div>}
  </Panel>;
}

function protectionPresence(value: boolean | null) {
  return t(value === true ? "trading.protectionPresent"
    : value === false ? "trading.protectionAbsent" : "trading.protectionUnknown");
}

const RISK_FIELDS = [
  ["max_leverage", "trading.maxLeverage", "1", "100"],
  ["margin_per_entry", "trading.marginPerEntry", "0.0001", "1"],
  ["margin_total", "trading.marginTotal", "0.0001", "1"],
  ["position_portion_tolerance", "trading.positionTolerance", "0", "1"],
  ["entry_deviation", "trading.entryDeviation", "0.0001", "0.01"],
  ["stop_min", "trading.minStopDistance", "0.0001", "0.1"],
  ["take_profit_min", "trading.minTakeProfitDistance", "0.0001", "1"],
  ["stop_risk", "trading.stopRisk", "0.0001", "0.4"],
] as const;

function RiskSettingsEditor({ accountId, limits, onSaved }: {
  accountId: number; limits: TradingRisk["limits"]; onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; failed: boolean }>();
  return <div className="space-y-3 border-t border-hairline pt-3">
    <button className={CONTROL + " hover:bg-raised"} type="button" onClick={() => setEditing((open) => !open)}
      aria-expanded={editing} disabled={pending}>
      {t(editing ? "trading.hideLimitsEditor" : "trading.editLimits")}
    </button>
    {editing && <form className="space-y-3" onSubmit={async (event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const values = Object.fromEntries(RISK_FIELDS.map(([field]) => [field, Number(fields.get(field))]));
      if (values.margin_per_entry! > values.margin_total!) {
        setMessage({ text: t("trading.marginBudgetError"), failed: true });
        return;
      }
      setPending(true);
      setMessage(undefined);
      try {
        await api("/api/quant/trading/risk-settings", {
          method: "POST", body: JSON.stringify({ account_id: accountId, limits: values }),
        });
        setMessage({ text: t("trading.riskSaved"), failed: false });
        setEditing(false);
        onSaved();
      } catch (error) {
        setMessage({ text: error instanceof ApiError ? error.message : t("quant.unavailable"), failed: true });
      } finally {
        setPending(false);
      }
    }}>
      <p className="text-xs text-ink-secondary">{t("trading.ratioInput")}</p>
      <fieldset disabled={pending} className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {RISK_FIELDS.map(([field, label, minimum, maximum]) => <label key={field} className="grid gap-1 text-xs text-ink-secondary">
          {t(label)}
          <input className={CONTROL + " min-w-0 tabular-nums"} name={field} type="number" required min={minimum}
            max={maximum} step={field === "max_leverage" ? "1" : "any"} defaultValue={limits[field]} />
        </label>)}
      </fieldset>
      <button className={CONTROL + " hover:bg-raised"} type="submit" disabled={pending}>{t("trading.saveLimits")}</button>
    </form>}
    {message && <p role={message.failed ? "alert" : "status"} className={message.failed ? "text-sm text-danger" : "text-sm text-ink"}>
      {message.text}
    </p>}
  </div>;
}

type ClassicAttribution={
  items:Array<{id:number;symbol:string;operation:string;realized_pnl:string;observed_at:string;reason:string;
    entry_price:string|number|null;stop_loss:string|number|null;take_profit:string|number|null;observed_fees:string|null;signal:unknown}>;
  total:number;fee_status:string;
  groups:Array<{kind:string;key:string;count:number;win_rate:number;gross_pnl:string;observed_fees:string|null;fee_covered:number;net_pnl:string|null}>;
};
const CLASSIC_ATTRIBUTION_LISTS=["items","groups"] as const;
function ClassicAttributionPanel({account}:{account:number}){
  const [source,setSource]=useState<QuantSource>("hyperliquid");
  const [days,setDays]=useState("30");
  const [outcome,setOutcome]=useState("all");
  const query=useQuantQuery<ClassicAttribution>("/api/quant/trading/classic-attribution?"+new URLSearchParams({account_id:String(account),source,days,outcome}),0,CLASSIC_ATTRIBUTION_LISTS);
  return <Panel title="trading.classicAttribution">
    <div className="flex flex-wrap gap-2">
      <select aria-label={t("trading.source")} className={CONTROL} value={source} onChange={event=>setSource(event.target.value as QuantSource)}><option value="hyperliquid">Hyperliquid</option><option value="binance">Binance</option></select>
      <select aria-label={t("trading.attributionDays")} className={CONTROL} value={days} onChange={event=>setDays(event.target.value)}>{[7,30,90].map(n=><option key={n} value={n}>{n}</option>)}</select>
      <select aria-label={t("trading.attributionOutcome")} className={CONTROL} value={outcome} onChange={event=>setOutcome(event.target.value)}><option value="all">{t("trading.allDecisions")}</option><option value="wins">{t("trading.winningDecisions")}</option><option value="losses">{t("trading.losingDecisions")}</option></select>
    </div>
    <QueryStatus error={query?.error} loading={!query}/>
    {query?.data&&<>
      <p className="text-xs text-ink-secondary">{t("trading.classicAttributionHelp")} · {query.data.fee_status} · {query.data.items.length}/{query.data.total}</p>
      <Records columns={["trading.group","trading.observationCount","trading.winRate","trading.realizedPnl","trading.observedFees","trading.ledgerNetPnl"]}
        records={query.data.groups.map(item=>({key:item.kind+":"+item.key,cells:[item.kind+" · "+item.key,item.count,formatNumber(item.win_rate,true),formatNumber(item.gross_pnl),formatNumber(item.observed_fees)+" ("+item.fee_covered+"/"+item.count+")",formatNumber(item.net_pnl)]}))}/>
      <div className="divide-y divide-hairline max-h-[36rem] overflow-auto">{query.data.items.map(item=><details key={item.id} className="py-2 text-sm">
        <summary className="cursor-pointer">{item.symbol} · {item.operation} · {formatNumber(item.realized_pnl)} · {formatTime(item.observed_at)}</summary>
        <p className="py-2 break-words">{item.reason}</p>
        <Fields fields={[["trading.entryPrice",formatNumber(item.entry_price)],["trading.stopPrice",formatNumber(item.stop_loss)],["trading.takeProfitPrice",formatNumber(item.take_profit)],["trading.observedFees",formatNumber(item.observed_fees)]]}/>
        {item.signal!=null&&<pre className="whitespace-pre-wrap break-all text-xs max-h-40 overflow-auto">{JSON.stringify(item.signal,null,2)}</pre>}
      </details>)}</div>
    </>}
  </Panel>;
}

type ReflectionReview={status:string;completed_count:number;items:Array<{id:string;trade_id:string;symbol:string;closed_at:string;evaluation?:unknown;post_exit?:unknown}>;
  recommendations:unknown[];research_candidates:unknown[];memory_maintenance_candidates:unknown[];regime_observations:unknown[]};
function OfflineReflectionPanel({account}:{account:number}){
  const [open,setOpen]=useState(false);
  const query=useQuantQuery<ReflectionReview>(open?"/api/quant/trading/reflection-review?account_id="+account:null,0,ITEMS);
  return <details className="rounded-xl border border-hairline bg-card p-4" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold text-sm">{t("trading.offlineReflection")}</summary>
    {query?.error&&<p className="text-danger text-sm">{query.error}</p>}
    {query?.data&&<div className="space-y-2 text-sm">
      <p>{query.data.status} · {query.data.completed_count}</p>
      <p className="text-xs text-ink-secondary">{t("trading.offlineReflectionHelp")}</p>
      {query.data.items.map(item=><details key={item.id}><summary>{item.symbol} · {item.trade_id} · {formatTime(item.closed_at)}</summary>
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify({evaluation:item.evaluation,post_exit:item.post_exit},null,2)}</pre></details>)}
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify({recommendations:query.data.recommendations,research:query.data.research_candidates,memory:query.data.memory_maintenance_candidates,regime:query.data.regime_observations},null,2)}</pre>
    </div>}
  </details>;
}

const EXPERIENCE_FIELDS=["ema20_deviation","ema50_deviation","rsi14","atr14","macd_histogram","price_atr","price_range_atr","volume_ratio_20","return_10","cvd_ratio","oi_delta"] as const;
type ExperienceCondition={field:string;operator:string;threshold:string};
type ExperienceTask={task_id:string;bot_origin?:{bot_id:string;thread_id:string}|null;status:string;frozen_at:string;frozen_rule_hash:string;train_observation_count:number;oos_observation_count:number;oos_end:number;train_data_status:string;train_data_reason?:string;publication_available:boolean;publication?:{receipt_id:string;status:string;error_code?:string;memory_id?:string};result?:{reason:string;train:ExperienceStats;oos:ExperienceStats}};
type ExperienceStats={sample_count:number;net_expectation:number|null;win_rate:number|null;max_drawdown:number|null};
type ExperienceList={items:ExperienceTask[];source_episodes:Array<{id:string;symbol:string;trade_id:string;pattern?:string}>};
const EXPERIENCE_LISTS=["items","source_episodes"] as const;

function ExperienceValidationPanel({account}:{account:number}){
  const [open,setOpen]=useState(false);
  const [revision,refresh]=useState(0);
  const query=useQuantQuery<ExperienceList>(open?"/api/quant/trading/experience-validation?account_id="+account:null,revision,EXPERIENCE_LISTS,10000);
  const [symbol,setSymbol]=useState("BTC");
  const [episode,setEpisode]=useState("");
  const [period,setPeriod]=useState("15m");
  const [direction,setDirection]=useState("long");
  const [horizon,setHorizon]=useState("1800");
  const [fee,setFee]=useState("4.5");
  const [slippage,setSlippage]=useState("2");
  const [tp,setTp]=useState("");
  const [sl,setSl]=useState("");
  const [conditions,setConditions]=useState<ExperienceCondition[]>([{field:"rsi14",operator:"lt",threshold:""}]);
  const [pending,setPending]=useState("");
  const [error,setError]=useState("");
  function edit(index:number,patch:Partial<ExperienceCondition>){
    setConditions(old=>old.map((condition,i)=>i===index?{...condition,...patch}:condition));
  }
  async function act(task?:string,publish=false){
    setPending(task??"create");setError("");
    try{
      const body=task?{account_id:account,task_id:task}:{account_id:account,...(episode?{source_episode_id:episode}:{}),
        rule:{symbol:symbol.trim().toUpperCase(),timeframe:period,direction,entry:"market",horizon_seconds:Number(horizon),
          fee_bps:Number(fee),slippage_bps:Number(slippage),take_profit_fraction:tp===""?null:Number(tp)/100,
          stop_loss_fraction:sl===""?null:Number(sl)/100,conditions:conditions.map(c=>({...c,threshold:Number(c.threshold)}))}};
      await api("/api/quant/trading/experience-validation"+(task?publish?"/publish":"/run":""),{method:"POST",body:JSON.stringify(body),timeoutMs:40_000});
      refresh(n=>n+1);
    }catch(e){setError(e instanceof ApiError?e.message:t("quant.unavailable"));}
    finally{setPending("");}
  }
  return <details className="min-w-0 space-y-3 rounded-xl border border-hairline bg-card p-4" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold text-sm">{t("trading.experienceValidation")}</summary>
    <p className="text-xs text-ink-secondary">{t("trading.experienceValidationHelp")}</p>
    <form onSubmit={event=>{event.preventDefault();void act();}} className="space-y-3">
      <fieldset disabled={Boolean(pending)} className="space-y-3">
        <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.experienceSource")}
          <select className={CONTROL} value={episode} onChange={event=>{setEpisode(event.target.value);const source=query?.data?.source_episodes.find(item=>item.id===event.target.value);if(source)setSymbol(source.symbol);}}>
            <option value="">—</option>{query?.data?.source_episodes.map(item=><option key={item.id} value={item.id}>{item.symbol} · {item.trade_id}</option>)}
          </select>
        </label>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          <label className="grid gap-1 text-xs text-ink-secondary">{t("quant.symbol")}<input required className={CONTROL} pattern="[A-Z0-9]{1,20}" value={symbol} disabled={Boolean(episode)} onChange={event=>setSymbol(event.target.value.toUpperCase())}/></label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("quant.period")}<select className={CONTROL} value={period} onChange={event=>setPeriod(event.target.value)}>{["3m","15m","1h","4h"].map(item=><option key={item}>{item}</option>)}</select></label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.experienceDirection")}<select className={CONTROL} value={direction} onChange={event=>setDirection(event.target.value)}><option value="long">LONG</option><option value="short">SHORT</option></select></label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.experienceHorizon")}<input required className={CONTROL} type="number" min="60" max="86400" step="60" value={horizon} onChange={event=>setHorizon(event.target.value)}/></label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.experienceFee")}<input required className={CONTROL} type="number" min="0" max="1000" step="any" value={fee} onChange={event=>setFee(event.target.value)}/></label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.experienceSlippage")}<input required className={CONTROL} type="number" min="0" max="1000" step="any" value={slippage} onChange={event=>setSlippage(event.target.value)}/></label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.takeProfitPrice")} (%)<input className={CONTROL} type="number" min="0.0001" max="100" step="any" value={tp} onChange={event=>setTp(event.target.value)}/></label>
          <label className="grid gap-1 text-xs text-ink-secondary">{t("trading.stopPrice")} (%)<input className={CONTROL} type="number" min="0.0001" max="99.9999" step="any" value={sl} onChange={event=>setSl(event.target.value)}/></label>
        </div>
        {conditions.map((condition,index)=><div key={index} className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] gap-2">
          <select className={CONTROL} aria-label={t("trading.experienceFactor")} value={condition.field} onChange={event=>edit(index,{field:event.target.value})}>{EXPERIENCE_FIELDS.map(field=><option key={field}>{field}</option>)}</select>
          <select className={CONTROL} aria-label={t("trading.experienceOperator")} value={condition.operator} onChange={event=>edit(index,{operator:event.target.value})}>{[["gt",">"],["gte",">="],["lt","<"],["lte","<="],["eq","="]].map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
          <input className={CONTROL} aria-label={t("trading.experienceThreshold")} required type="number" step="any" value={condition.threshold} onChange={event=>edit(index,{threshold:event.target.value})}/>
          <button type="button" className={CONTROL} disabled={conditions.length===1} onClick={()=>setConditions(old=>old.filter((_,i)=>i!==index))}>×</button>
        </div>)}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={CONTROL} disabled={conditions.length>=4} onClick={()=>setConditions(old=>[...old,{field:"rsi14",operator:"lt",threshold:""}])}>{t("trading.experienceAddCondition")}</button>
          <button type="submit" className={CONTROL}>{t("trading.experienceFreeze")}</button>
        </div>
      </fieldset>
    </form>
    <QueryStatus error={error||query?.error} loading={open&&!query}/>
    {query?.data?.items.map(task=><details key={task.task_id} className="space-y-2 border-t border-hairline py-2 text-sm">
      <summary className="cursor-pointer">{task.status} · {formatTime(task.frozen_at)} · {task.train_observation_count} / {task.oos_observation_count}</summary>
      {task.bot_origin&&<p className="break-all text-xs text-ink-secondary">{t("quant.taskOrigin")} · {task.bot_origin.bot_id} / {task.bot_origin.thread_id}</p>}
      <p>{t("trading.experienceOosEnd")} · {formatTime(task.oos_end)} · {task.train_data_status} {task.train_data_reason??""}</p>
      {task.result&&<><p>{task.result.reason}</p><Records columns={["trading.group","trading.observationCount","trading.return","trading.winRate","trading.drawdown"]} records={[
        {key:"train",cells:["TRAIN",task.result.train.sample_count,formatNumber(task.result.train.net_expectation,true),formatNumber(task.result.train.win_rate,true),formatNumber(task.result.train.max_drawdown,true)]},
        {key:"oos",cells:["OOS",task.result.oos.sample_count,formatNumber(task.result.oos.net_expectation,true),formatNumber(task.result.oos.win_rate,true),formatNumber(task.result.oos.max_drawdown,true)]}
      ]}/></>}
      <button type="button" className={CONTROL} disabled={Boolean(pending)||Boolean(task.publication)} onClick={()=>void act(task.task_id)}>{t("trading.experienceEvaluate")}</button>
      {task.publication_available&&!task.publication&&<button type="button" className={CONTROL} disabled={Boolean(pending)} onClick={()=>void act(task.task_id,true)}>{t("trading.experiencePublish")}</button>}
      {task.publication&&<p className="break-all text-xs text-ink-secondary">{t("trading.experiencePublicationReceipt")} · {task.publication.status} · {task.publication.receipt_id}{task.publication.memory_id&&" · "+task.publication.memory_id}{task.publication.error_code&&" · "+task.publication.error_code}</p>}
    </details>)}
  </details>;
}

export function AttributionWorkspace() {
  const market = useQuantMarket();
  const equity = market === "US_EQUITY";
  const workspace = useAccountWorkspace<TradingAttribution>("attribution", ATTRIBUTION_LISTS, 60_000, !equity);
  const [attrTab, setAttrTab] = useState<"overview" | "dimensions" | "plans" | "ai">("overview");
  const [eqAccountId, setEqAccountId] = useState("");
  const [eqSelectedPlanId, setEqSelectedPlanId] = useState("");
  const [eqRevision, setEqRevision] = useState(0);

  const eqAccountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(equity ? "/api/quant/accounts?market_type=US_EQUITY" : null, eqRevision, ACCOUNT_LISTS);
  const eqAccounts = eqAccountsQuery?.data?.accounts ?? [];
  const eqAccount = eqAccounts.find((item) => String(item.id) === eqAccountId) ?? eqAccounts[0];
  const eqPortfolioQuery = useQuantQuery<{ orders: Array<{ id: string; state: string; instrument_id: string; created_at: number | null }>; risk_observations?: EquityRiskObservations }>(
    equity && eqAccount ? `/api/quant/trading/equity-portfolio?market_type=US_EQUITY&account_id=${eqAccount.id}` : null,
    eqRevision, EQUITY_ORDERS_LISTS,
  );
  const eqCapitalQuery = useQuantQuery<QuantMarketCapitalObservation>(
    equity && eqAccount ? `/api/quant/trading/market-capital?account_id=${eqAccount.id}` : null,
    eqRevision, EQUITY_CAPITAL_LISTS, 60_000,
  );
  const eqPlans = eqPortfolioQuery?.data?.orders ?? [];
  const eqActivePlanId = eqPlans.find((plan) => plan.id === eqSelectedPlanId)?.id ?? eqPlans[0]?.id ?? "";
  const eqReviewQuery = useQuantQuery<QuantEquityReview>(
    equity && eqAccount && eqActivePlanId
      ? `/api/quant/trading/equity-review?account_id=${eqAccount.id}&plan_id=${eqActivePlanId}`
      : null,
    eqRevision, EQUITY_REVIEW_LISTS,
  );
  const eqFills = eqCapitalQuery?.data?.recent_fills ?? [];
  const eqFunding = eqCapitalQuery?.data?.recent_funding ?? [];
  const eqReview = eqReviewQuery?.data;

  const data = workspace.query?.data;
  const risk = equity ? eqPortfolioQuery?.data?.risk_observations : data?.risk_observations;
  const eventsByPlan = new Map<string, TradingAttribution["plan_events"]>();
  for (const event of data?.plan_events ?? []) {
    const events = eventsByPlan.get(event.plan_id);
    if (events) events.push(event);
    else eventsByPlan.set(event.plan_id, [event]);
  }

  const toNum = (v: string | number | null | undefined): number | null => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const decisions = data?.decisions ?? [];
  const realizedList = equity
    ? eqFills.map((f) => toNum(f.venue_realized_pnl ?? f.venue_closed_pnl)).filter((v): v is number => v !== null)
    : decisions.map((d) => toNum(d.realized_pnl)).filter((v): v is number => v !== null);
  const netRealized = realizedList.length ? realizedList.reduce((s, v) => s + v, 0) : (equity ? toNum(eqReview?.net_pnl_usd) : null);
  const wins = realizedList.filter((v) => v > 0);
  const losses = realizedList.filter((v) => v < 0);
  const winRate = realizedList.length ? (wins.length / realizedList.length) * 100 : null;
  const avgWin = wins.length ? wins.reduce((s, v) => s + v, 0) / wins.length : 0;
  const avgLoss = losses.length ? Math.abs(losses.reduce((s, v) => s + v, 0) / losses.length) : 0;
  const profitFactor = avgLoss > 0 ? avgWin / avgLoss : null;
  const maxDd = PORTFOLIO_SOURCES.map((src) => toNum(data?.performance[src]?.max_drawdown_ratio)).filter((v): v is number => v !== null);
  const worstDd = maxDd.length ? Math.min(...maxDd) : null;

  // Symbol PnL breakdown (real decisions / venue fills only)
  const symbolTotals = new Map<string, number>();
  if (equity) {
    for (const f of eqFills) {
      const val = toNum(f.venue_realized_pnl ?? f.venue_closed_pnl);
      if (val !== null) symbolTotals.set(f.symbol, (symbolTotals.get(f.symbol) ?? 0) + val);
    }
  } else {
    for (const d of decisions) {
      const val = toNum(d.realized_pnl);
      const sym = d.symbol ?? "—";
      if (val !== null) symbolTotals.set(sym, (symbolTotals.get(sym) ?? 0) + val);
    }
  }
  const symbolRows = [...symbolTotals.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 4);
  const maxSymAbs = Math.max(1e-6, ...symbolRows.map(([, v]) => Math.abs(v)));

  // Cumulative PnL curve points (real decisions / fills only)
  const cumPoints: number[] = [];
  let running = 0;
  const pnlSeq = equity
    ? [...eqFills].reverse().map((f) => toNum(f.venue_realized_pnl ?? f.venue_closed_pnl))
    : [...decisions].reverse().map((d) => toNum(d.realized_pnl));
  for (const val of pnlSeq) {
    if (val !== null) {
      running += val;
      cumPoints.push(running);
    }
  }

  // Strategy / Instrument share for donut
  const stratRows = equity
    ? symbolRows.map(([sym, val]) => ({ strategy_version_id: sym, execution_mode: "US_EQUITY", net_pnl: val }))
    : (data?.strategy_performance ?? []).slice(0, 4);
  const stratTotalAbs = stratRows.reduce((s, item) => s + Math.abs(toNum(item.net_pnl) ?? 0), 0);
  const donutColors = ["var(--qx-mint)", "var(--qx-cyan)", "var(--qx-violet)", "var(--qx-amber)"];

  const activeAccount = equity ? eqAccount : workspace.account;
  const activeAccounts = equity ? eqAccounts : (workspace.accounts ?? []);
  const eqNetFunding = eqFunding.length ? eqFunding.reduce((s, r) => s + (toNum(r.amount) ?? 0), 0) : null;

  return (
    <section className="qx-page qx-page-fit">
      <QuantPageBanner
        icon={<ChartNoAxesCombined size={18} aria-hidden="true" />}
        title={qtr("Attribution Analysis", "归因分析", "歸因分析")}
        badge={equity ? qtr("US Equity · Multi-Dimension PnL", "美股代币 · 多维收益与复盘") : qtr("Multi-Dimension PnL & Cost", "多维收益与成本拆解")}
        subtitle={qtr("Decompose net PnL by symbol, strategy, venue, fees, funding, and AI diagnostic reflections.", "多维度拆解收益来源、滑点、手续费、资金费与策略贡献。")}
        actions={
          <>
            <QuantMarketToggle compact />
            <select aria-label={t("quant.account")} className="min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink sm:text-sm" value={activeAccount?.id ?? ""} disabled={!activeAccount}
              onChange={(event) => {
                if (equity) { setEqAccountId(event.target.value); setEqSelectedPlanId(""); }
                else workspace.selectAccount(event.target.value);
              }}>
              {!activeAccount && <option value="">—</option>}
              {activeAccounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            <button type="button" className="min-h-8 rounded-lg border border-violet-400/60 bg-violet-600/80 px-3 text-xs font-medium text-white hover:bg-violet-600"
              onClick={() => setAttrTab("ai")}>
              ✦ {qtr("AI Diagnosis", "AI 归因诊断")}
            </button>
            <button type="button" className="min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink hover:bg-raised inline-flex items-center gap-1.5"
              onClick={() => equity ? setEqRevision((n) => n + 1) : workspace.refresh()}>
              <RotateCw size={13} aria-hidden="true" />{t("quant.refresh")}
            </button>
          </>
        }
      />

      {equity ? (
        (eqAccountsQuery?.error || eqPortfolioQuery?.error || eqCapitalQuery?.error) && (
          <p role="alert" className="shrink-0 text-xs text-danger">{eqAccountsQuery?.error || eqPortfolioQuery?.error || eqCapitalQuery?.error}</p>
        )
      ) : (
        <PortfolioAccountStatus {...workspace} />
      )}

      {/* 7 Glowing KPI Cards Row */}
      <div className="shrink-0 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        <QuantKpiTile label={qtr("Net Realized PnL", "总实现盈亏")} value={netRealized != null ? formatNumber(netRealized) : "—"} tone={netRealized != null && netRealized < 0 ? "coral" : "mint"} bars={[30, 48, 42, 66, 78, 90]} />
        <QuantKpiTile label={qtr("Win Rate", "交易胜率")} value={winRate != null ? `${winRate.toFixed(1)}%` : "—"} sub={`${realizedList.length} ${qtr("trades", "笔")}`} tone="cyan" bars={[45, 52, 60, 58, 65, 70]} />
        <QuantKpiTile label={qtr("Payoff Ratio", "盈亏比")} value={profitFactor != null ? profitFactor.toFixed(2) : "—"} tone="mint" bars={[40, 55, 62, 70, 68, 76]} />
        <QuantKpiTile label={equity ? qtr("Venue Fills", "交易所成交数") : qtr("Strategies", "归因策略数")} value={equity ? (eqCapitalQuery?.data ? eqFills.length : "—") : (data ? data.strategy_performance.length : "—")} tone="violet" />
        <QuantKpiTile label={equity ? qtr("Net Funding", "资金费净额") : qtr("Max Drawdown", "最大回撤")} value={equity ? (eqNetFunding != null ? formatNumber(eqNetFunding) : "—") : (worstDd != null ? formatNumber(worstDd, true) : "—")} tone="amber" bars={[65, 50, 42, 55, 38, 30]} />
        <QuantKpiTile label={qtr("Plans", "执行计划数")} value={equity ? (eqPortfolioQuery?.data ? eqPlans.length : "—") : (data ? data.plans.length : "—")} tone="cyan" />
        <QuantKpiTile label={qtr("Reflections", "复盘记录")} value={equity ? (eqReview ? eqReview.events.length : "—") : (data ? data.reflections.length : "—")} tone="violet" />
      </div>

      {/* In-Page Dimension Sub-Tabs */}
      <div role="tablist" aria-label={qtr("Attribution dimensions", "归因分析维度")} className="shrink-0 flex flex-wrap gap-1.5 border-b border-hairline pb-2">
        {([
          ["overview", qtr("Overview Attribution", "总览归因")],
          ["dimensions", qtr("Symbol & Strategy", "品种与策略维度")],
          ["plans", qtr("Plans & Ledgers", "计划与账本拆解")],
          ["ai", qtr("AI Insights & Reflections", "AI 归因与复盘")],
        ] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={attrTab === id} onClick={() => setAttrTab(id)}
            className={`min-h-8 rounded-lg border px-3 text-xs font-medium transition ${attrTab === id ? "qx-pill-active" : "border-hairline bg-card text-ink-secondary hover:bg-raised hover:text-ink"}`}>
            {label}
          </button>
        ))}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto pe-0.5">
      {attrTab === "overview" && (
        <>
          {risk && <HourlyEquityRisk risk={risk} />}
          {/* Middle Row 1: 4-Column Dimension Breakdown Cards */}
          <div className="shrink-0 grid gap-2.5 md:grid-cols-2 xl:grid-cols-4">
            <section className="qx-card space-y-2 p-3">
              <h3 className="text-xs font-semibold text-ink">{qtr("PnL by Symbol", "品种盈亏贡献")}</h3>
              {symbolRows.length > 0 ? symbolRows.map(([sym, val]) => (
                <div key={sym} className="space-y-1 text-xs">
                  <div className="flex justify-between"><span className="font-medium text-ink">{sym}</span><span className={`font-mono ${val >= 0 ? "text-success" : "text-danger"}`}>{formatNumber(val)}</span></div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised">
                    <div className="h-full rounded-full" style={{ width: `${Math.max(8, (Math.abs(val) / maxSymAbs) * 100)}%`, background: val >= 0 ? "var(--qx-mint)" : "var(--qx-coral)" }} />
                  </div>
                </div>
              )) : <p className="py-3 text-center text-xs text-ink-tertiary">{qtr("No symbol PnL data yet", "暂无品种盈亏明细")}</p>}
            </section>

            <section className="qx-card space-y-1.5 p-3">
              <h3 className="text-xs font-semibold text-ink">{qtr("Strategy Contribution", "策略贡献拆分")}</h3>
              {stratRows.length > 0 ? stratRows.map((s) => (
                <div key={s.strategy_version_id + s.execution_mode} className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-control px-2 py-1 text-xs">
                  <span className="truncate text-ink">{s.strategy_version_id}</span>
                  <span className={`font-mono font-medium ${(toNum(s.net_pnl) ?? 0) >= 0 ? "text-success" : "text-danger"}`}>{formatNumber(s.net_pnl)}</span>
                </div>
              )) : <p className="py-3 text-center text-xs text-ink-tertiary">{qtr("No strategy performance yet", "暂无策略归因数据")}</p>}
            </section>

            <section className="qx-card space-y-2 p-3">
              <h3 className="text-xs font-semibold text-ink">{qtr("Win / Loss Split", "胜负笔数拆分")}</h3>
              {realizedList.length > 0 ? (
                <>
                  <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-raised text-[10px] font-semibold">
                    <div className="flex items-center justify-center bg-success/80 text-slate-950" style={{ width: `${winRate ?? 0}%` }}>{winRate?.toFixed(0)}%</div>
                    <div className="flex items-center justify-center bg-danger/80 text-white" style={{ width: `${100 - (winRate ?? 0)}%` }}>{(100 - (winRate ?? 0)).toFixed(0)}%</div>
                  </div>
                  <div className="flex justify-between text-xs text-ink-secondary">
                    <span>{qtr("Winning", "盈利笔数")}: <strong className="text-success">{wins.length}</strong></span>
                    <span>{qtr("Losing", "亏损笔数")}: <strong className="text-danger">{losses.length}</strong></span>
                  </div>
                </>
              ) : <p className="py-3 text-center text-xs text-ink-tertiary">{qtr("No closed decisions yet", "暂无已平仓决策")}</p>}
            </section>

            <section className="qx-card space-y-1.5 p-3">
              <h3 className="text-xs font-semibold text-ink">{qtr("Venue Performance", "交易所绩效拆解")}</h3>
              {equity ? (
                <dl className="divide-y divide-hairline text-xs tabular-nums">
                  <div className="flex justify-between py-1"><dt className="text-ink-secondary">Hyperliquid</dt><dd className="font-mono text-ink">{formatNumber(eqCapitalQuery?.data?.identities.find((i) => i.venue === "hyperliquid")?.venue_reported_equity)}</dd></div>
                  <div className="flex justify-between py-1"><dt className="text-ink-secondary">Binance</dt><dd className="font-mono text-ink">{formatNumber(eqCapitalQuery?.data?.identities.find((i) => i.venue === "binance")?.venue_reported_equity)}</dd></div>
                  <div className="flex justify-between py-1"><dt className="text-ink-secondary">{qtr("Funding Receipts", "资金费笔数")}</dt><dd className="font-mono text-ink">{eqFunding.length}</dd></div>
                </dl>
              ) : (
                <dl className="divide-y divide-hairline text-xs tabular-nums">
                  {PORTFOLIO_SOURCES.map((src) => {
                    const rec = data?.performance[src];
                    return (
                      <div key={src} className="flex justify-between py-1">
                        <dt className="text-ink-secondary">{venue(src)}</dt>
                        <dd className="font-mono text-ink">{rec ? `${formatNumber(rec.change)} (${formatNumber(rec.return_ratio, true)})` : "—"}</dd>
                      </div>
                    );
                  })}
                </dl>
              )}
            </section>
          </div>

          {/* Middle Row 2: 3-Column Visual Analytics Panels */}
          <div className="shrink-0 grid gap-2.5 lg:grid-cols-3">
            <section className="qx-card p-3">
              <h3 className="mb-1.5 text-xs font-semibold text-ink">{qtr("Cumulative Attribution PnL Curve", "累计归因收益曲线")}</h3>
              {cumPoints.length > 1 ? (() => {
                const minV = Math.min(0, ...cumPoints);
                const maxV = Math.max(0, ...cumPoints);
                const span = maxV - minV || 1;
                const pts = cumPoints.map((v, idx) => `${(idx / (cumPoints.length - 1)) * 280},${94 - ((v - minV) / span) * 80}`).join(" ");
                return (
                  <svg viewBox="0 0 280 104" className="h-24 w-full">
                    <polygon fill="rgba(0,228,175,0.12)" points={`0,94 ${pts} 280,94`} />
                    <polyline fill="none" stroke="var(--qx-mint)" strokeWidth="2.2" points={pts} />
                  </svg>
                );
              })() : <p className="flex h-24 items-center justify-center text-xs text-ink-tertiary">{qtr("Awaiting closed trade sequence", "等待真实已实现盈亏序列")}</p>}
            </section>

            <section className="qx-card p-3">
              <h3 className="mb-1.5 text-xs font-semibold text-ink">{qtr("PnL Source Breakdown", "盈亏来源占比")}</h3>
              {stratRows.length > 0 && stratTotalAbs > 0 ? (
                <div className="flex h-24 items-center gap-3">
                  <svg viewBox="0 0 80 80" className="size-20 shrink-0">
                    <circle cx="40" cy="40" r="28" fill="none" stroke="var(--color-raised)" strokeWidth="10" />
                    {stratRows.map((s, idx) => {
                      const prev = stratRows.slice(0, idx).reduce((a, b) => a + Math.abs(toNum(b.net_pnl) ?? 0), 0);
                      const dash = (Math.abs(toNum(s.net_pnl) ?? 0) / stratTotalAbs) * 175.9;
                      const offset = -((prev / stratTotalAbs) * 175.9);
                      return <circle key={s.strategy_version_id} cx="40" cy="40" r="28" fill="none" stroke={donutColors[idx % donutColors.length]} strokeWidth="10"
                        strokeDasharray={`${dash} 175.9`} strokeDashoffset={offset} transform="rotate(-90 40 40)" />;
                    })}
                  </svg>
                  <ul className="min-w-0 flex-1 space-y-1 text-xs text-ink-secondary">
                    {stratRows.map((s, idx) => (
                      <li key={s.strategy_version_id} className="flex items-center justify-between gap-2">
                        <span className="truncate"><span className="me-1.5 inline-block size-2 rounded-full" style={{ background: donutColors[idx % donutColors.length] }} />{s.strategy_version_id}</span>
                        <span className="font-mono text-ink">{Math.round((Math.abs(toNum(s.net_pnl) ?? 0) / stratTotalAbs) * 100)}%</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : <p className="flex h-24 items-center justify-center text-xs text-ink-tertiary">{qtr("No strategy share data yet", "暂无策略来源占比数据")}</p>}
            </section>

            <section className="qx-card space-y-1.5 p-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink">{qtr("AI Attribution Insights", "AI 归因洞察")}</h3>
                <button type="button" className="text-xs text-accent-text hover:underline" onClick={() => setAttrTab("ai")}>{qtr("Open Reports →", "打开诊断报告 →")}</button>
              </div>
              <div className="space-y-1.5 text-[11px]">
                <div className="rounded-lg border-s-2 border-success bg-control px-2.5 py-1.5 text-ink-secondary">
                  {symbolRows[0] ? `${qtr("Top symbol", "首要贡献品种")}: ${symbolRows[0][0]} (${formatNumber(symbolRows[0][1])})` : qtr("Symbol alpha breakdown will summarize once closed trades arrive.", "产生闭环成交后将自动提炼核心收益品种。")}
                </div>
                <div className="rounded-lg border-s-2 border-warning bg-control px-2.5 py-1.5 text-ink-secondary">
                  {equity
                    ? (eqReview?.funding_status ? `${qtr("Funding check", "资金费核验")}: ${eqReview.funding_status}` : qtr("Drawdown & funding guard monitors live venue snapshots.", "持续跟踪场所回撤、手续费与资金费拖累。"))
                    : (worstDd != null ? `${qtr("Observed max drawdown", "期间最大回撤")}: ${formatNumber(worstDd, true)}` : qtr("Drawdown & slippage guard monitors live venue snapshots.", "持续跟踪场所回撤、手续费与资金费拖累。"))}
                </div>
                <div className="rounded-lg border-s-2 border-accent bg-control px-2.5 py-1.5 text-ink-secondary">
                  {equity
                    ? (eqReview?.interpretation ?? qtr("Select a historical plan or open AI Insights to inspect settlement reviews.", "点击「计划与账本拆解」或「AI 归因与复盘」查看历史复盘明细。"))
                    : (data?.reflections[0]?.summary ?? qtr("Run AI Attribution Diagnosis to generate structured reflection notes.", "点击右上角「AI 归因诊断」发起深度复盘与经验验证。"))}
                </div>
              </div>
            </section>
          </div>

          {/* Bottom Trade Attribution Detail Table (Paginated) */}
          <section className="qx-card flex min-h-[190px] flex-1 flex-col gap-2 overflow-hidden p-3">
            <h3 className="shrink-0 text-sm font-semibold text-ink">{qtr("Trade Attribution Details", "交易归因明细")} ({equity ? eqFills.length : decisions.length})</h3>
            {equity ? (
              <Records fillHeight columns={["quant.symbol", "quant.time", "trading.quantity", "trading.price", "trading.realizedPnl", "trading.costBreakdown"]}
                records={eqFills.map((item) => ({ key: item.fill_id, cells: [
                  item.symbol, formatTime(item.at), formatNumber(item.quantity), formatNumber(item.price),
                  formatNumber(item.venue_realized_pnl ?? item.venue_closed_pnl),
                  item.shortfall ? <FillShortfallSummary shortfall={item.shortfall} /> : "—",
                ] }))} />
            ) : (
              <Records fillHeight columns={["quant.symbol", "trading.source", "trading.action", "trading.order", "trading.realizedPnl", "trading.observedAt"]}
                records={decisions.map((item) => ({ key: item.id, cells: [
                  item.symbol, venue(item.source ?? "ledger"), item.operation, item.exchange_order_id ?? item.order_id,
                  formatNumber(item.realized_pnl), formatTime(item.observed_at),
                ] }))} />
            )}
          </section>
        </>
      )}

      {attrTab === "dimensions" && (
        equity ? (
          <section className="qx-card p-4 space-y-3">
            <h3 className="text-sm font-semibold text-ink">{qtr("US Equity Funding & Symbol Breakdown", "美股品种与资金费维度拆解")}</h3>
            {eqFunding.length ? (
              <ul className="divide-y divide-hairline text-xs tabular-nums">
                {eqFunding.map((r, i) => <li key={i} className="flex justify-between py-2">
                  <span>{r.venue} · {r.symbol}</span><span>{formatTime(r.at_ms / 1000)} · {formatNumber(r.amount)} {r.currency ?? ""}</span>
                </li>)}
              </ul>
            ) : <p className="text-xs text-ink-tertiary">{t("trading.empty")}</p>}
          </section>
        ) : (
          <div className="space-y-4">
            {workspace.account && <ClassicAttributionPanel key={workspace.account.id} account={workspace.account.id} />}
            {data && (
              <>
                <Panel title="trading.performance">
                  <p className="text-xs text-ink-secondary">{qtr("Observed equity snapshots; not adjusted for deposits or withdrawals.", "基于账户净值观测快照，未扣除出入金影响。")}</p>
                  <SnapshotStatus status={data.hyperliquid_equity} />
                  <Records columns={["trading.source", "trading.equityChange", "trading.return", "trading.drawdown",
                    "trading.start", "trading.end", "trading.observationCount", "trading.longestObservedDrawdown", "trading.currentObservedDrawdown"]}
                    records={PORTFOLIO_SOURCES.flatMap((source) => {
                      const record = data.performance[source];
                      return record ? [{ key: source, cells: [venue(source), formatNumber(record.change),
                        formatNumber(record.return_ratio, true), formatNumber(record.max_drawdown_ratio, true),
                        formatTime(record.from), formatTime(record.to), record.observations, record.longest_observed_drawdown_seconds == null ? "—" : formatNumber(record.longest_observed_drawdown_seconds / 3600), record.current_observed_drawdown_seconds == null ? "—" : formatNumber(record.current_observed_drawdown_seconds / 3600)] }] : [];
                    })} />
                  <details className="mt-3 rounded-md border border-hairline p-3">
                    <summary className="cursor-pointer text-sm font-medium">{qtr("Observed equity distribution & drawdown episodes", "净值观测分布与回撤周期")}</summary>
                    <p className="mt-2 text-xs text-ink-secondary">{qtr("Adjacent UTC hours, last snapshot within 10 minutes of hour end. Missing hours are excluded; no cash-flow adjustment or annualization. The bottom 5% average needs at least 40 hourly changes.", "仅比较相邻 UTC 小时末 10 分钟内最后一次快照，缺失时段不填补，不扣除出入金、不年化。底部 5% 均值至少需要 40 个小时变化样本。")}</p>
                    {PORTFOLIO_SOURCES.map(source => {
                      const record = data.performance[source];
                      const dist = record?.observed_hourly_distribution;
                      if (!record || !dist) return null;
                      const episode = record.deepest_observed_drawdown;
                      return <section key={source} className="mt-3 border-t border-hairline pt-2 text-xs tabular-nums">
                        <h4 className="font-medium">{venue(source)} · {qtr("Hourly observations", "小时变化样本")} {dist.sample_count}</h4>
                        <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
                          {[[qtr("Median change", "变化中位数"),formatNumber(dist.median_change,true)],
                            [qtr("Sample deviation", "样本标准差"),formatNumber(dist.sample_stddev,true)],
                            [qtr("Worst change", "最小变化"),formatNumber(dist.worst_change,true)],
                            [qtr("Best change", "最大变化"),formatNumber(dist.best_change,true)],
                            [qtr("Bottom 5% mean", "底部 5% 均值"),dist.lower_tail_mean == null ? qtr("Insufficient samples", "样本不足") : formatNumber(dist.lower_tail_mean,true)],
                            [qtr("Drawdown episodes", "回撤周期数"),record.observed_drawdown_episode_count??"—"]].map(([label,value]) => <div key={label}><dt className="text-ink-secondary">{label}</dt><dd>{value}</dd></div>)}
                        </dl>
                        {episode && <div className="mt-2 break-words text-ink-secondary">{qtr("Deepest observed drawdown", "最深观测回撤")} · {formatNumber(episode.depth_ratio,true)} · {formatTime(episode.peak_at)} → {formatTime(episode.trough_at)} → {formatTime(episode.end_at)} · {episode.recovered ? qtr("Recovered", "已恢复") : qtr("Unrecovered", "未恢复")}</div>}
                      </section>;
                    })}
                  </details>
                </Panel>
                <Panel title="trading.strategyPerformance">
                  <Records columns={["trading.strategy", "trading.executionMode", "trading.reconciledLedgers", "trading.ledgerNetPnl"]}
                    records={data.strategy_performance.map((item) => ({
                      key: item.strategy_version_id + "/" + item.execution_mode,
                      cells: [item.strategy_version_id, executionMode(item.execution_mode), item.ledger_count, formatNumber(item.net_pnl)],
                    }))} />
                </Panel>
              </>
            )}
          </div>
        )
      )}

      {attrTab === "plans" && (
        equity ? (
          <section className="qx-card p-4 space-y-3">
            <h3 className="text-sm font-semibold text-ink">{qtr("Historical Research & Settlement Plans", "历史计划与结算复盘")} ({eqPlans.length})</h3>
            {eqPlans.length ? <div className="flex flex-wrap gap-2">
              {eqPlans.map((plan) => (
                <button key={plan.id} type="button" aria-pressed={eqActivePlanId === plan.id} onClick={() => setEqSelectedPlanId(plan.id)}
                  className={`min-h-9 rounded-lg border px-3 text-xs transition ${eqActivePlanId === plan.id ? "qx-pill-active" : "border-hairline bg-control text-ink hover:bg-raised"}`} translate="no">
                  {plan.instrument_id} · {plan.state} · {formatTime(plan.created_at)}
                </button>
              ))}
            </div> : <p className="text-xs text-ink-tertiary">{t("trading.empty")}</p>}
            {eqActivePlanId && eqReview && (
              <div className="space-y-2 rounded-lg border border-hairline bg-control p-3 text-xs">
                <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div><dt className="text-ink-tertiary">{t("trading.state")}</dt><dd translate="no">{eqReview.state} · {eqReview.status}</dd></div>
                  <div><dt className="text-ink-tertiary">{qtr("Funding", "资金费核验")}</dt><dd translate="no">{eqReview.funding_status ?? "—"}</dd></div>
                  <div><dt className="text-ink-tertiary">{qtr("Net PnL (USD)", "净收益 (USD)")}</dt><dd>{formatNumber(eqReview.net_pnl_usd)}</dd></div>
                  <div><dt className="text-ink-tertiary">{qtr("Closed / Exit", "平仓与原因")}</dt><dd>{formatTime(eqReview.closed_at)} · {eqReview.exit_reason ?? "—"}</dd></div>
                </dl>
                <p className="text-ink-secondary">{eqReview.interpretation}</p>
                {eqReview.attribution?.shortfall && <FillShortfallSummary shortfall={eqReview.attribution.shortfall} simulated />}
              </div>
            )}
          </section>
        ) : data && (
          <div className="space-y-4">
            <Panel title="trading.plans">
              <Records columns={["quant.symbol", "trading.strategy", "trading.executionMode", "trading.state",
                "trading.quantity", "trading.entryPrice", "trading.stopPrice", "trading.takeProfitPrice",
                "trading.expiresAt", "trading.observedAt", "trading.costBreakdown", "trading.action"]}
                records={data.plans.map((item) => ({ key: item.id, cells: [
                  item.symbol, item.origin_strategy_version_id, executionMode(item.execution_mode), item.state,
                  formatNumber(item.remaining_quantity), formatNumber(item.average_cost),
                  formatNumber(item.stop_loss), formatNumber(item.take_profit),
                  item.expires_at && formatTime(Number(item.expires_at)), formatTime(item.created_at),
                  item.attribution && <PlanAttribution attribution={item.attribution} />,
                  <div className="min-w-40 space-y-2">
                    <PlanEvents events={eventsByPlan.get(item.id) ?? []} />
                  </div>,
                ] }))} />
            </Panel>
            <Panel title="trading.liveLedger">
              <Records columns={["quant.symbol", "trading.strategy", "trading.state", "trading.ledgerStatus",
                "trading.observedAt", "trading.costBreakdown"]}
                records={data.live_ledgers.map((item) => ({ key: item.id, cells: [
                  item.symbol, item.origin_strategy_version_id, item.state, item.ledger_status, formatTime(item.updated_at),
                  item.attribution && <PlanAttribution attribution={item.attribution} />,
                ] }))} />
            </Panel>
          </div>
        )
      )}

      {attrTab === "ai" && (
        equity ? (
          <section className="qx-card p-4 space-y-3">
            <h3 className="text-sm font-semibold text-ink">{qtr("US Equity Settlement Reflection & Events", "美股复盘与反思事件明细")}</h3>
            {eqReviewQuery?.error && <p role="alert" className="text-xs text-danger">{eqReviewQuery.error}</p>}
            {eqReview ? (
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-inset p-3 text-xs text-ink-secondary">
                {JSON.stringify({ interpretation: eqReview.interpretation, fills: eqReview.fills, funding_receipts: eqReview.funding_receipts, events: eqReview.events }, null, 2)}
              </pre>
            ) : <p className="text-xs text-ink-tertiary">{eqActivePlanId && !eqReviewQuery ? t("trading.loading") : t("trading.empty")}</p>}
          </section>
        ) : (
          <div className="space-y-4">
            {workspace.account && <AssistantReports kind="attribution" accountId={workspace.account.id} />}
            {workspace.account && <OfflineReflectionPanel account={workspace.account.id} />}
            {workspace.account && <ExperienceValidationPanel key={workspace.account.id} account={workspace.account.id} />}
            {data && (
              <Panel title="trading.reflections">
                <Records columns={["quant.symbol", "trading.order", "trading.state", "trading.summary", "trading.observedAt"]}
                  records={data.reflections.map((item) => ({ key: item.id, cells: [
                    item.symbol, item.trade_id, item.status, <details><summary className="cursor-pointer">{item.summary ?? item.error_code ?? item.status}</summary>{item.reflection && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(item.reflection, null, 2)}</pre>}</details>, formatTime(item.created_at),
                  ] }))} />
              </Panel>
            )}
          </div>
        )
      )}
      </div>
    </section>
  );
}

function PlanEvents({ events }: { events: TradingAttribution["plan_events"] }) {
  if (!events.length) return null;
  return <details>
    <summary className="cursor-pointer py-1 focus-visible:outline-2 focus-visible:outline-focus">
      {t("trading.planEvents")}
    </summary>
    <Records columns={["trading.event", "trading.state", "trading.reason", "trading.revision", "trading.observedAt"]}
      records={events.map((event) => ({ key: event.id, cells: [
        businessState(event.event_type), [event.old_state, event.new_state].filter(Boolean).map(businessState).join(" → ") || null,
        event.reason, event.revision, formatTime(event.occurred_at),
      ] }))} />
  </details>;
}

function HourlyEquityRisk({ risk }: { risk: EquityRiskObservations }) {
  return <details className="qx-card shrink-0 p-3 text-xs tabular-nums">
    <summary className="cursor-pointer py-1 font-semibold focus-visible:outline-2 focus-visible:outline-focus">
      {qtr("Hourly equity risk · historical 95% VaR / ES", "账户每小时风险 · 历史 95% VaR / ES")}
    </summary>
    {Object.entries(risk.sources).map(([source, r]) => (
      <p key={source} className="border-t border-hairline py-2">
        {source} · {r.observations} {qtr("hours", "小时")} · {r.var95 == null || r.es95 == null
          ? qtr("Need 20 hourly changes", "需至少 20 个小时变动样本")
          : `VaR ${(r.var95 * 100).toFixed(2)}% · ES ${(r.es95 * 100).toFixed(2)}%`}
      </p>
    ))}
    {risk.correlation.pairs.map(pair => <p key={pair.symbols.join("/")}>
      {pair.symbols.join(" / ")} · {qtr("Correlation", "相关系数")} {pair.correlation?.toFixed(3) ?? "—"} · n={pair.sample_count}
    </p>)}
    <p className="text-ink-secondary">{qtr("Account snapshots include deposits and withdrawals; shared wallets are not isolated market capital pools.", "按账户来源观察权益快照，包含出入金；共享钱包不代表市场独立资金池。")}</p>
  </details>;
}

function FillShortfallSummary({ shortfall: s, simulated = false }: { shortfall: FillShortfall; simulated?: boolean }) {
  return <p className="text-xs tabular-nums">
    {simulated ? qtr("Historical replay price shortfall", "历史回放价差成本") : qtr("Fill shortfall", "成交价差成本")} · {s.covered}/{s.total} {qtr("fills covered", "笔有基准价")} · {s.bps == null
      ? (s.total ? qtr("Missing benchmark or quote data", "缺少基准价或计价信息") : qtr("No fills", "暂无成交"))
      : `${s.filled_cost?.toFixed(4)} ${s.unit && s.unit !== "LEDGER_QUOTE" ? s.unit : qtr("quote units", "计价币")} (${s.bps.toFixed(2)} bp) · ${qtr("Already reflected in fill price", "已反映在成交价中")}`}
  </p>;
}

function PlanAttribution({ attribution }: { attribution: FillAttribution }) {
  const reconciliation = {
    RECONCILED: "trading.reconciled",
    MARK_REQUIRED: "trading.markRequired",
    MISMATCH: "trading.reconciliationMismatch",
  } as const;
  const slippageCoverage = {
    NO_FILLS: "trading.noFills",
    COMPLETE: "trading.slippageComplete",
    REFERENCE_PRICE_MISSING: "trading.referencePriceMissing",
  } as const;
  return <details className="min-w-44">
    <summary className="cursor-pointer py-1 focus-visible:outline-2 focus-visible:outline-focus">
      {t(reconciliation[attribution.status])}
    </summary>
    <div className="space-y-2 py-2">
      {attribution.shortfall && <FillShortfallSummary shortfall={attribution.shortfall} />}
      <Fields fields={[
        ["trading.attributedNetPnl", formatNumber(attribution.attributed_net_pnl)],
        ["trading.ledgerNetPnl", formatNumber(attribution.ledger_net_pnl)],
        ["trading.reconciliationDifference", formatNumber(attribution.reconciliation_difference)],
        ["trading.fundingPaid", formatNumber(attribution.funding_paid)],
        ["trading.unallocatedFunding", formatNumber(attribution.unallocated_funding_paid)],
        ["trading.slippageCoverage", t(slippageCoverage[attribution.slippage_measurement_status])],
      ]} />
      <Records columns={["trading.action", "trading.cashFlow", "trading.fee", "trading.fundingPaid", "trading.slippage"]}
        records={Object.entries(attribution.actions).map(([action, item]) => ({ key: action, cells: [
          action, formatNumber(item.cash_flow), formatNumber(item.fees), formatNumber(item.funding_paid),
          formatNumber(item.measured_slippage_cost),
        ] }))} />
      {Object.keys(attribution.actions).length > 0 &&
        <p className="text-xs text-ink-secondary">{t("trading.slippageIncluded")}</p>}
    </div>
  </details>;
}
