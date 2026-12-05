import { useEffect, useRef, useState } from "react";
import { RotateCw, ChevronDown, Check } from "lucide-react";
import {
  QUANT_MARKET_TYPES, QUANT_PERIODS, QUANT_SOURCES, type QuantAccount, type QuantCandle,
  type QuantEquityBar, type QuantEquityBaseline, type QuantEquityInstrumentData, type QuantInstrument,
  type QuantInstrumentCatalog, type QuantInstrumentType, type QuantLiveMarket, type QuantMarketCatalog,
  type QuantMarketChart, type QuantMarketEvidence, type QuantMarketSession, type QuantMarketSnapshot,
  type QuantMarketTicker, type QuantMarketType, type QuantPeriod, type QuantSource,
} from "../../../shared/quant-market";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageActions, ToolPageHeader } from "@/components/ToolPageShell";
import { MessageBoundary } from "@/components/MessageBoundary";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { CHART_TYPES, EquityCandlesChart, MarketChart, OVERLAYS, type ChartType, type Overlay } from "./MarketChart";
import {
  QUANT_PAGES, QuantMarketContext, quantHref, readMarketFilters, saveMarketFilters,
  useQuantMarketState, useQuantPage, PORTFOLIO_TABS, readPortfolioTab, portfolioHref,
  type PortfolioTab,
} from "./location";
import { FactorWorkspace } from "./FactorWorkspace";
import { CollectionWorkspace } from "./CollectionWorkspace";
import { StrategyWorkspace } from "./StrategyWorkspace";
import { MacroWorkspace } from "./MacroWorkspace";
import { SignalWorkspace } from "./SignalWorkspace";
import { QuantDiagnostics } from "./QuantDiagnostics";
import { QuantResearchSettings } from "./QuantResearchSettings";
import { AttributionWorkspace, ExchangeWorkspace, MarketAccountPositions, ManualTradingWorkspace, PortfolioWorkspace, RiskWorkspace, TraderWorkspace } from "./TradingWorkspaces";
import { UsEquityFactorWorkspace, UsEquityMacroWorkspace, UsEquitySettingsWorkspace, UsEquityStrategyWorkspace } from "./UsEquityResearchWorkspaces";
import { UsEquityAttributionWorkspace, UsEquityExchangesWorkspace, UsEquityManualTradingWorkspace, UsEquityPortfolioWorkspace, UsEquityRiskWorkspace } from "./UsEquityTradingWorkspaces";
import { QuantAgentHall } from "./QuantAgentHall";
import { useQuantQuery,useQuantStream } from "./query";

const VENUE: Record<QuantSource, string> = { binance: "Binance", hyperliquid: "Hyperliquid" };
const MARKET_API = "/api/quant/market";
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

const CATALOG_LISTS = ["sources", "symbols"] as const;
const CHART_LISTS = ["klines"] as const;
const ACCOUNT_LISTS = ["accounts"] as const;
const SNAPSHOT_LISTS = ["items"] as const;
const NO_LISTS = [] as const;
const PAGE_LABELS = { portfolio: "trading.portfolio", manual:"trading.manualTrading", market: "quant.market", macro: "quant.macro",
  trader: "trading.trader", factors: "factor.title", strategy: "strategy.title", signals: "quant.signals", attribution: "trading.attribution",
  exchanges: "trading.exchanges", risk: "trading.risk", collection: "collection.title", diagnostics: "quant.diagnostics", settings: "quant.researchSettings" } as const;
const INSTRUMENT_LISTS = ["instruments"] as const;
const MARKET_LABELS: Record<QuantMarketType, "quant.marketType.CRYPTO" | "quant.marketType.US_EQUITY"> = {
  CRYPTO: "quant.marketType.CRYPTO",
  US_EQUITY: "quant.marketType.US_EQUITY",
};
const US_EQUITY_PRODUCT_LABELS: Record<QuantInstrumentType, "quant.usEquity.product.EQUITY_REFERENCE" | "quant.usEquity.product.TOKENIZED_EQUITY" | "quant.usEquity.product.PERPETUAL" | "quant.usEquity.product.SPOT"> = {
  EQUITY_REFERENCE: "quant.usEquity.product.EQUITY_REFERENCE",
  TOKENIZED_EQUITY: "quant.usEquity.product.TOKENIZED_EQUITY",
  PERPETUAL: "quant.usEquity.product.PERPETUAL",
  SPOT: "quant.usEquity.product.SPOT",
};
const INSTRUMENT_STATUS_LABELS = {
  available: "quant.usEquity.statusAvailable",
  unavailable: "quant.usEquity.statusUnavailable",
  not_configured: "quant.usEquity.statusNotConfigured",
} as const;
const US_EQUITY_PENDING_DEPENDENCY: Record<"signals" | "diagnostics", string> = {
  signals: "US_EQUITY signals API",
  diagnostics: "US_EQUITY diagnostics API",
};

function marketReplay() {
  const query = new URLSearchParams(location.hash.split("?")[1]);
  return { accountId: query.get("account_id") ?? "", snapshotId: query.get("snapshot") ?? "" };
}

export function QuantPage() {
  const dispatch = useStoreDispatch();
  const back = useRef<HTMLButtonElement>(null);
  const page = useQuantPage();
  const [market, selectMarket] = useQuantMarketState();
  const [portfolioTab,setPortfolioTab]=useState(readPortfolioTab);
  const [portfolioMenuOpen,setPortfolioMenuOpen]=useState(false);
  const portfolioMenu=useRef<HTMLDivElement>(null);
  const portfolioTrigger=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const sync=()=>{setPortfolioTab(readPortfolioTab());setPortfolioMenuOpen(false)};
    window.addEventListener("hashchange",sync);
    return ()=>window.removeEventListener("hashchange",sync);
  },[]);
  useEffect(()=>{
    if(!portfolioMenuOpen)return;
    const closeOutside=(event:PointerEvent)=>{if(!portfolioMenu.current?.contains(event.target as Node))setPortfolioMenuOpen(false)};
    const escape=(event:KeyboardEvent)=>{if(event.key==="Escape"){setPortfolioMenuOpen(false);portfolioTrigger.current?.focus()}};
    document.addEventListener("pointerdown",closeOutside);
    document.addEventListener("keydown",escape);
    return ()=>{document.removeEventListener("pointerdown",closeOutside);document.removeEventListener("keydown",escape)};
  },[portfolioMenuOpen]);
  function choosePortfolio(tab:PortfolioTab){
    setPortfolioTab(tab);
    setPortfolioMenuOpen(false);
    location.hash=portfolioHref(tab, market);
  }
  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);

  return <ToolPage label={t("quant.title")}>
    <ToolPageHeader backLabel={t("automations.back")} backRef={back} onBack={() => dispatch({ type: "showChat" })}>
      <h1 className={TOOL_PAGE_TITLE}>{t("quant.title")}</h1>
      <ToolPageActions>
        <div role="group" aria-label={t("quant.marketScope")} className="inline-flex rounded-lg border border-hairline bg-card p-0.5">
          {QUANT_MARKET_TYPES.map((item) => <button key={item} type="button" aria-pressed={market === item}
            onClick={() => { setPortfolioMenuOpen(false); selectMarket(item); }}
            className="min-h-9 rounded-md px-3 text-xs font-medium text-ink-secondary hover:text-ink aria-pressed:bg-raised aria-pressed:text-ink focus-visible:outline-2 focus-visible:outline-focus sm:text-sm">
            {t(MARKET_LABELS[item])}
          </button>)}
        </div>
      </ToolPageActions>
    </ToolPageHeader>
    <QuantMarketContext.Provider value={market}>
      <nav aria-label={t("quant.title")} className="flex flex-wrap gap-2 border-b border-hairline px-4 py-2 sm:px-6">
        {QUANT_PAGES.map((item) => item==="portfolio"?
          <div key={item} ref={portfolioMenu} className="relative">
            <button ref={portfolioTrigger} type="button" aria-expanded={portfolioMenuOpen} aria-controls="quant-portfolio-menu"
              aria-current={page==="portfolio"?"page":undefined}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 text-sm text-ink hover:bg-raised aria-[current=page]:bg-raised aria-[current=page]:font-medium focus-visible:outline-2 focus-visible:outline-focus"
              onClick={()=>setPortfolioMenuOpen(v=>!v)}
              onKeyDown={event=>{if(event.key==="ArrowDown"){event.preventDefault();setPortfolioMenuOpen(true);requestAnimationFrame(()=>portfolioMenu.current?.querySelector<HTMLAnchorElement>("a")?.focus())}}}>
              {t(PAGE_LABELS.portfolio)}<ChevronDown size={13} aria-hidden="true" className={portfolioMenuOpen?"rotate-180":""}/>
            </button>
            {portfolioMenuOpen&&<div id="quant-portfolio-menu" aria-label={t("trading.portfolioSections")}
              className="absolute start-0 top-full z-40 mt-1 max-h-[min(70vh,440px)] min-w-48 overflow-y-auto rounded-xl border border-hairline bg-card p-1.5 shadow-xl"
              onKeyDown={event=>{
                if(!["ArrowDown","ArrowUp","Home","End"].includes(event.key))return;
                const links=Array.from(event.currentTarget.querySelectorAll("a"));
                const index=links.indexOf(document.activeElement as HTMLAnchorElement);
                event.preventDefault();
                links[event.key==="Home"?0:event.key==="End"?links.length-1:(index+(event.key==="ArrowDown"?1:-1)+links.length)%links.length]?.focus();
              }}>
              {PORTFOLIO_TABS.map(([id,label])=><a key={id} href={portfolioHref(id, market)}
                aria-current={page==="portfolio"&&portfolioTab===id?"page":undefined}
                className="flex min-h-9 items-center justify-between gap-4 rounded-md px-3 py-2 text-sm text-ink hover:bg-raised aria-[current=page]:bg-raised aria-[current=page]:font-medium focus-visible:outline-2 focus-visible:outline-focus"
                onClick={event=>{if(event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){event.preventDefault();choosePortfolio(id);portfolioTrigger.current?.focus()}}}>
                {t(label)}{page==="portfolio"&&portfolioTab===id&&<Check size={14} className="text-accent" aria-hidden="true"/>}
              </a>)}
            </div>}
          </div>:
          <a key={item} href={quantHref(item, undefined, market)} aria-current={page === item ? "page" : undefined}
            className="inline-flex min-h-10 items-center rounded-lg px-3 text-sm text-ink hover:bg-raised aria-[current=page]:bg-raised aria-[current=page]:font-medium focus-visible:outline-2 focus-visible:outline-focus">
            {t(PAGE_LABELS[item])}
          </a>)}
      </nav>
      <div className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6">
        <MessageBoundary key={`${market}:${page}`} fallbackText={t("quant.unavailable")}>
          {market === "US_EQUITY" ? <>
            {page === "market" && <UsEquityMarketWorkspace />}
            {page === "collection" && <UsEquityCollectionWorkspace />}
            {page === "factors" && <UsEquityFactorWorkspace />}
            {page === "strategy" && <UsEquityStrategyWorkspace />}
            {page === "macro" && <UsEquityMacroWorkspace />}
            {page === "settings" && <UsEquitySettingsWorkspace />}
            {page === "portfolio" && <UsEquityPortfolioWorkspace tab={portfolioTab} />}
            {page === "manual" && <UsEquityManualTradingWorkspace />}
            {page === "risk" && <UsEquityRiskWorkspace />}
            {page === "attribution" && <UsEquityAttributionWorkspace />}
            {page === "exchanges" && <UsEquityExchangesWorkspace />}
            {page === "trader" && <QuantAgentHall market="US_EQUITY" onSelectMarket={selectMarket} />}
            {(page === "signals" || page === "diagnostics") && <UsEquityPendingWorkspace page={page} />}
          </> : <>
            {page === "market" && <MarketWorkspace />}
            {page === "factors" && <FactorWorkspace />}
            {page === "collection" && <CollectionWorkspace />}
            {page === "strategy" && <StrategyWorkspace />}
            {page === "portfolio" && <PortfolioWorkspace tab={portfolioTab} setTab={choosePortfolio} />}
            {page === "manual" && <ManualTradingWorkspace />}
            {page === "macro" && <MacroWorkspace />}
            {page === "signals" && <SignalWorkspace />}
            {page === "trader" && <div className="space-y-6"><QuantAgentHall market="CRYPTO" onSelectMarket={selectMarket} /><TraderWorkspace /></div>}
            {page === "attribution" && <AttributionWorkspace />}
            {page === "exchanges" && <ExchangeWorkspace />}
            {page === "risk" && <RiskWorkspace />}
            {page === "diagnostics" && <QuantDiagnostics />}
            {page === "settings" && <QuantResearchSettings />}
          </>}
        </MessageBoundary>
      </div>
    </QuantMarketContext.Provider>
  </ToolPage>;
}

const EQUITY_DATA_LISTS = ["klines", "flows"] as const;
const EQUITY_COLLECTION_LISTS = ["instruments", "backfill_tasks"] as const;
const EQUITY_MINUTES = ["60", "240", "720", "1440"] as const;
const EQUITY_BACKFILL_DAYS = [0, 1, 3, 7, 30, 90, 180, 365] as const;

type EquityCollectionStatus = {
  market_type: "US_EQUITY";
  as_of: number;
  days: number;
  worker: Record<string, unknown> | null;
  catalog: Record<string, unknown> | null;
  instruments: Array<{
    instrument: QuantInstrument;
    baseline?: QuantEquityBaseline | null;
    coverage: { instrument_id: string; records: number; latest: number | null } | null;
    collection: Record<string, unknown> | null;
  }>;
  backfill_tasks: Array<{
    id: number;
    instrument_id: string;
    start_at: number;
    end_at: number;
    next_at: number;
    status: string;
    bars_observed: number | null;
    error_message: string | null;
    updated_at: number | null;
    progress: number;
    coverage_confirmed: false;
  }>;
};

function numericField(record: Record<string, unknown> | null | undefined, ...keys: string[]): number | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function underlyingLabel(underlyingId: string | null, fallback: string): string {
  if (!underlyingId) return fallback;
  const parts = underlyingId.split("/");
  return parts.at(-1) || underlyingId;
}

function resolveBaseline(members: QuantInstrument[]): QuantEquityBaseline | null {
  for (const item of members) {
    if (item.baseline) return item.baseline;
  }
  return null;
}

function formatEquitySession(
  session: QuantMarketSession | null | undefined,
  unavailable: string,
  tr: (en: string, cn: string) => string,
): string {
  const status = session?.session_status;
  if (!status) return unavailable;
  const label = status === "CONTINUOUS"
    ? tr("CONTINUOUS (24/7 Perp)", "CONTINUOUS · 连续交易")
    : status === "REGULAR"
      ? tr("REGULAR (US Session)", "REGULAR · 常规美股时段")
      : status;
  return session.trade_date ? `${label} · ${session.trade_date}` : label;
}

function UsEquityMarketWorkspace() {
  const [selectedUnderlying, setSelectedUnderlying] = useState("");
  const [selectedExecutionId, setSelectedExecutionId] = useState("");
  const [researchPoolOnly, setResearchPoolOnly] = useState(false);
  const [minutes, setMinutes] = useState<typeof EQUITY_MINUTES[number]>("240");
  const [hover, setHover] = useState<QuantEquityBar | null>(null);
  const [revision, refresh] = useState(0);
  const catalogQuery = useQuantQuery<QuantInstrumentCatalog>(
    `${MARKET_API}/instruments?market_type=US_EQUITY`, revision, INSTRUMENT_LISTS,
  );
  const catalog = catalogQuery?.data;
  const researchPool = catalog?.research_pool;
  const allTradable = (catalog?.instruments ?? []).filter((entry) => entry.instrument_type !== "EQUITY_REFERENCE");
  const tradable = researchPoolOnly
    ? allTradable.filter((entry) => entry.research_eligible === true)
    : allTradable;
  const groups = new Map<string, QuantInstrument[]>();
  for (const entry of tradable) {
    const key = entry.underlying_id ?? entry.venue_symbol;
    const bucket = groups.get(key);
    if (bucket) bucket.push(entry);
    else groups.set(key, [entry]);
  }
  const underlyingKeys = Array.from(groups.keys()).sort();
  const activeUnderlying = underlyingKeys.includes(selectedUnderlying) ? selectedUnderlying : (underlyingKeys[0] ?? "");
  const underlyingInstruments = activeUnderlying ? (groups.get(activeUnderlying) ?? []) : [];
  const catalogBaseline = resolveBaseline(underlyingInstruments);
  const execution = underlyingInstruments.find((entry) => entry.instrument_id === selectedExecutionId)
    ?? underlyingInstruments.find((entry) => entry.instrument_id === catalogBaseline?.instrument_id)
    ?? underlyingInstruments[0];
  const sameVenueAsCanonical = Boolean(catalogBaseline && execution && catalogBaseline.instrument_id === execution.instrument_id);

  const canonicalDataPath = catalogBaseline
    ? `${MARKET_API}/instrument-data?${new URLSearchParams({ market_type: "US_EQUITY", instrument_id: catalogBaseline.instrument_id, minutes })}`
    : null;
  const execDataPath = execution && !sameVenueAsCanonical
    ? `${MARKET_API}/instrument-data?${new URLSearchParams({ market_type: "US_EQUITY", instrument_id: execution.instrument_id, minutes: "60" })}`
    : null;
  const execSessionPath = execution
    ? `${MARKET_API}/session?${new URLSearchParams({ market_type: "US_EQUITY", instrument_id: execution.instrument_id })}`
    : null;
  const canonicalQuery = useQuantQuery<QuantEquityInstrumentData>(canonicalDataPath, revision, EQUITY_DATA_LISTS, 30_000);
  const execQuery = useQuantQuery<QuantEquityInstrumentData>(execDataPath, revision, EQUITY_DATA_LISTS, 30_000);
  const sessionQuery = useQuantQuery<QuantMarketSession>(execSessionPath, revision, NO_LISTS, 60_000);

  const canonicalData = canonicalQuery?.data;
  const baseline = canonicalData?.baseline ?? catalogBaseline;
  const execData = sameVenueAsCanonical ? canonicalData : execQuery?.data;
  const session = sessionQuery?.data ?? execData?.session;
  const unavailable = t("quant.usEquity.statusUnavailable");
  const locale = intlLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const tr = (en: string, cn: string) => (zh ? cn : en);
  const numeric = new Intl.NumberFormat(locale, { maximumSignificantDigits: 8 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 4 });
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const num = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? unavailable : numeric.format(value);
  const pct = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? unavailable : percent.format(value);
  const time = (value: number | null | undefined) => value == null ? unavailable : dates.format(value * 1_000);
  const catalogStatus = catalog ? t(INSTRUMENT_STATUS_LABELS[catalog.status]) : unavailable;

  const markPrice = numericField(execData?.metrics, "mark_price", "markPrice") ?? numericField(execData?.ticker, "mark_price", "markPrice");
  const oraclePrice = numericField(execData?.metrics, "oracle_price", "oraclePrice", "index_price") ?? numericField(execData?.ticker, "oracle_price", "index_price");
  const fundingRate = numericField(execData?.metrics, "funding_rate", "funding") ?? numericField(execData?.ticker, "funding_rate");
  const flows = canonicalData?.flows ?? [];
  const latestFlow = flows.at(-1);
  const takerBuy = latestFlow?.taker_buy_notional ?? null;
  const takerSell = latestFlow?.taker_sell_notional ?? null;
  const cvdSamples = flows.map((item) => item.cvd_delta).filter((value): value is number => value != null && Number.isFinite(value));
  const cvdVal = cvdSamples.length ? cvdSamples.reduce((acc, value) => acc + value, 0) : null;
  const basis = execData?.basis;
  const basisLegacy = basis?.reference_kind === "LEGACY_STOCK";
  const basisRefDetail = basis?.reference_price != null && Number.isFinite(basis.reference_price)
    ? ` · ref ${numeric.format(basis.reference_price)}${basis.reference_quote_currency ? ` ${basis.reference_quote_currency}` : ""}`
    : "";
  const basisObserved = typeof basis?.observed_at === "number" ? ` · ${time(basis.observed_at)}` : "";
  const basisText = basis && basis.basis != null && Number.isFinite(basis.basis) && !basisLegacy
    ? `${percent.format(basis.basis)} (${basis.reference_kind ?? basis.status}${basisRefDetail}${basisObserved})`
    : basis
      ? `${unavailable} (${basis.reference_kind ?? basis.status}${basis.status && basis.reference_kind && basis.status !== basis.reference_kind ? ` · ${basis.status}` : ""})`
      : unavailable;
  const sessionText = formatEquitySession(session, unavailable, tr);
  const baselineSessionText = canonicalData?.baseline_session
    ? formatEquitySession(canonicalData.baseline_session, unavailable, tr)
    : null;
  const eligibleCount = allTradable.filter((entry) => entry.research_eligible === true).length;
  const researchEligibleLabel = (value: boolean | undefined) =>
    value === true ? tr("Eligible", "已入选研究池") : value === false ? tr("Not eligible", "未入选") : unavailable;
  const freshnessText = execData?.observed_at != null
    ? `${time(execData.observed_at)}${execData.stale ? ` · ${t("quant.stale")}` : ""}`
    : execution ? time(execution.observed_at) : unavailable;
  const priceText = execData?.price != null ? `${numeric.format(execData.price)}${execData.price_kind ? ` (${execData.price_kind})` : ""}` : unavailable;

  const quoteMetrics: Array<[string, string]> = execution?.instrument_type === "PERPETUAL" ? [
    [t("quant.usEquity.tokenPrice"), priceText],
    [t("quant.markPrice"), num(markPrice)],
    [t("quant.oraclePrice"), num(oraclePrice)],
    [t("quant.funding"), pct(fundingRate)],
    [t("quant.usEquity.basis"), basisText],
    [t("quant.usEquity.venueSession"), sessionText],
    [t("quant.usEquity.freshness"), freshnessText],
  ] : [
    [t("quant.usEquity.tokenPrice"), priceText],
    [t("quant.usEquity.basis"), basisText],
    [t("quant.usEquity.venueSession"), sessionText],
    [t("quant.usEquity.freshness"), freshnessText],
  ];

  const klines = canonicalData?.klines ?? [];
  const activeBar = hover && klines.includes(hover) ? hover : klines.at(-1);

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{t("quant.market")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
        <span className="rounded-md border border-hairline bg-card px-2 py-0.5 text-xs text-ink-secondary">{catalogStatus}</span>
        {(canonicalData?.baseline_stale || canonicalData?.stale || execData?.stale) && <span className="rounded-md border border-warning/40 bg-card px-2 py-0.5 text-xs text-warning">{t("quant.stale")}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-h-10 items-center gap-1.5 rounded-lg border border-hairline bg-card px-2.5 text-xs text-ink-secondary">
          <input type="checkbox" checked={researchPoolOnly}
            onChange={(event) => { setResearchPoolOnly(event.target.checked); setSelectedUnderlying(""); setSelectedExecutionId(""); setHover(null); }} />
          {tr("Research Pool", "仅看研究池")} ({catalog ? (researchPool?.baselines.length ?? eligibleCount) : "—"})
        </label>
        <select aria-label={t("quant.usEquity.underlying")} className={CONTROL} value={activeUnderlying} disabled={!underlyingKeys.length}
          onChange={(event) => { setSelectedUnderlying(event.target.value); setSelectedExecutionId(""); setHover(null); }}>
          {!underlyingKeys.length && <option value="">—</option>}
          {underlyingKeys.map((key) => {
            const members = groups.get(key) ?? [];
            const hasEligible = members.some((entry) => entry.research_eligible === true);
            return <option key={key} value={key} translate="no">
              {underlyingLabel(key, key)} ({members.length}){hasEligible ? " ★" : ""}
            </option>;
          })}
        </select>
        <select aria-label={t("quant.period")} className={CONTROL} value={minutes}
          onChange={(event) => setMinutes(event.target.value as typeof minutes)}>
          {EQUITY_MINUTES.map((item) => <option key={item} value={item}>{item}m</option>)}
        </select>
        <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </div>
    {researchPool && <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-card px-4 py-2 text-xs text-ink-secondary tabular-nums">
      <span>
        <strong className="text-ink">{tr("Dynamic Research Pool", "动态研究池")}</strong>
        {" · "}
        {tr("Baselines", "基准标的")}: <strong className="text-ink">{researchPool.baselines.length}</strong>
        {" · "}
        {tr("Eligible instruments", "入选品种")}: <strong className="text-ink">{eligibleCount}</strong> / {allTradable.length}
      </span>
      <span translate="no">
        vol ≥ {numeric.format(researchPool.thresholds.min_quote_volume)} ({researchPool.notional_unit}) · spread ≤ {numeric.format(researchPool.thresholds.max_spread_bps)} bps · depth ≥ {numeric.format(researchPool.thresholds.min_depth)}
      </span>
    </div>}
    {(catalogQuery?.error || canonicalQuery?.error || execQuery?.error || sessionQuery?.error) && (
      <p role="alert" className="break-words rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">
        {catalogQuery?.error || canonicalQuery?.error || execQuery?.error || sessionQuery?.error}
      </p>
    )}
    {!catalogQuery && <p role="status" className="text-sm text-ink-secondary">{t("quant.loading")}</p>}
    {!underlyingKeys.length && catalogQuery?.data && (
      <p role="status" className="rounded-xl border border-hairline bg-card px-4 py-3 text-sm text-ink-secondary">
        {catalog?.status === "unavailable" ? t("quant.usEquity.awaitingMarketData") : t("quant.usEquity.noInstruments")} · {t("quant.usEquity.shadowDefaultNotice")}
      </p>
    )}

    <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-ink">
            {tr("Canonical 1m K-line & Money Flow Benchmark", "单基准 1m K 线与同源资金流")}
          </h3>
          <p className="text-xs text-ink-secondary">
            {baseline ? <>
              <span translate="no">{baseline.venue} · {baseline.venue_symbol} · {baseline.instrument_type} ({baseline.quote_currency}) · v{baseline.version}</span>
              {" · "}
              {tr("Locked single canonical source", "已锁定唯一基准源")}
              {baselineSessionText ? ` · ${baselineSessionText}` : ""}
            </> : `${unavailable} · ${tr("No persisted canonical baseline mapping for this underlying", "该底层标的尚未配置持久化单基准映射")}`}
          </p>
        </div>
        <span className="text-xs text-ink-secondary">
          {tr("Switching execution venue below does not change this chart.", "切换下方执行场所不会改变本基准图表。")}
        </span>
      </div>

      <dl className="grid grid-cols-2 gap-3 border-y border-hairline/60 py-2.5 text-xs tabular-nums sm:grid-cols-6">
        <div><dt className="text-ink-secondary">{tr("Baseline Price", "基准价")}</dt><dd className="mt-0.5 font-medium text-ink">{num(canonicalData?.baseline_price ?? canonicalData?.price)}</dd></div>
        <div><dt className="text-ink-secondary">{t("quant.takerBuys")}</dt><dd className="mt-0.5 font-medium text-ink">{num(takerBuy)}</dd></div>
        <div><dt className="text-ink-secondary">{t("quant.takerSells")}</dt><dd className="mt-0.5 font-medium text-ink">{num(takerSell)}</dd></div>
        <div><dt className="text-ink-secondary">{t("quant.cvd")}</dt><dd className="mt-0.5 font-medium text-ink">{num(cvdVal)}</dd></div>
        <div><dt className="text-ink-secondary">{tr("Native Flow Bars", "原生资金流样本")}</dt><dd className="mt-0.5 font-medium text-ink">{flows.length > 0 ? numeric.format(flows.length) : unavailable}</dd></div>
        <div><dt className="text-ink-secondary">{t("quant.usEquity.freshness")}</dt><dd className="mt-0.5 font-medium text-ink">{time(latestFlow?.observed_at ?? canonicalData?.observed_at ?? baseline?.selected_at)}</dd></div>
      </dl>

      {klines.length > 0 ? <>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary tabular-nums">
          <span className="font-semibold text-ink" translate="no">{baseline?.venue_symbol} · 1m ({klines.length})</span>
          {activeBar && <span className="flex flex-wrap gap-3">
            <span>{time(activeBar.timestamp)}</span>
            <span>O {numeric.format(activeBar.open)}</span>
            <span>H {numeric.format(activeBar.high)}</span>
            <span>L {numeric.format(activeBar.low)}</span>
            <span>C {numeric.format(activeBar.close)}</span>
            {activeBar.session_status && <span translate="no">{activeBar.session_status}</span>}
          </span>}
        </div>
        <EquityCandlesChart klines={klines} flows={flows} locale={locale} onInspect={setHover}
          label={`${baseline?.venue_symbol ?? "US_EQUITY"} canonical 1m`} />
        <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            <th className="p-2 text-start">{t("quant.time")}</th>
            <th className="p-2 text-end">{t("quant.open")}</th>
            <th className="p-2 text-end">{t("quant.high")}</th>
            <th className="p-2 text-end">{t("quant.low")}</th>
            <th className="p-2 text-end">{t("quant.close")}</th>
            <th className="p-2 text-end">{t("quant.volume")}</th>
            <th className="p-2 text-start">{t("quant.usEquity.venueSession")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">{klines.slice(-10).reverse().map((bar) => <tr key={bar.timestamp}>
            <td className="p-2">{time(bar.timestamp)}</td>
            <td className="p-2 text-end">{numeric.format(bar.open)}</td>
            <td className="p-2 text-end">{numeric.format(bar.high)}</td>
            <td className="p-2 text-end">{numeric.format(bar.low)}</td>
            <td className="p-2 text-end">{numeric.format(bar.close)}</td>
            <td className="p-2 text-end">{bar.volume == null ? "—" : numeric.format(bar.volume)}</td>
            <td className="p-2 text-xs" translate="no">{bar.session_status ?? "—"}</td>
          </tr>)}</tbody>
        </table></div>
      </> : <div className="flex min-h-40 items-center justify-center rounded-lg border border-hairline p-6 text-center text-sm text-ink-secondary">
        {t("quant.usEquity.noChartData")}
      </div>}
    </section>

    {underlyingInstruments.length > 0 && execution && <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-ink">
            {tr("Independent Execution Venue Quote, Session & Risk", "独立执行场所原生报价、会话与风控属性")}
          </h3>
          <p className="text-xs text-ink-secondary">
            {tr("Execution pricing, funding, session, and orderbook are verified per venue instrument independently of the canonical chart.",
              "实际执行报价、资金费、交易时段与盘口按各执行场所原生品种独立核验，不以基准 K 线代替实际成交证据。")}
          </p>
        </div>
        <div role="group" aria-label={t("quant.venue")} className="inline-flex flex-wrap gap-1 rounded-lg border border-hairline p-0.5">
          {underlyingInstruments.map((entry) => <button key={entry.instrument_id} type="button"
            aria-pressed={execution.instrument_id === entry.instrument_id}
            onClick={() => setSelectedExecutionId(entry.instrument_id)}
            className="min-h-9 rounded-md px-3 text-xs font-medium text-ink-secondary hover:text-ink aria-pressed:bg-raised aria-pressed:text-ink focus-visible:outline-2 focus-visible:outline-focus" translate="no">
            {entry.venue}{entry.dex ? `:${entry.dex}` : ""} · {entry.venue_symbol} · {entry.instrument_type}{entry.research_eligible ? " ★" : ""}
          </button>)}
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-4 border-y border-hairline/60 py-3 text-sm sm:grid-cols-4 lg:grid-cols-7">
        <div className="min-w-0"><dt className="text-xs text-ink-secondary">{t("quant.venue")}</dt><dd className="mt-1 font-medium text-ink" translate="no">{execution.venue}{execution.dex ? ` · ${execution.dex}` : ""}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-ink-secondary">{t("quant.usEquity.productType")}</dt><dd className="mt-1 font-medium text-ink">{t(US_EQUITY_PRODUCT_LABELS[execution.instrument_type])}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-ink-secondary">{t("quant.usEquity.quoteCurrency")}</dt><dd className="mt-1 font-medium text-ink" translate="no">{execution.quote_currency ?? "—"}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-ink-secondary">{t("quant.usEquity.tokenRatio")}</dt><dd className="mt-1 font-medium text-ink tabular-nums">{execution.token_ratio == null ? "—" : numeric.format(execution.token_ratio)}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-ink-secondary">{tr("Research Pool", "研究池资格")}</dt><dd className="mt-1 font-medium text-ink">{researchEligibleLabel(execution.research_eligible)}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-ink-secondary">{t("quant.usEquity.dataStatus")}</dt><dd className="mt-1 font-medium text-ink">{t(INSTRUMENT_STATUS_LABELS[execution.data_status])}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-ink-secondary">{t("quant.usEquity.executionStatus")}</dt><dd className="mt-1 font-medium text-ink">{t(INSTRUMENT_STATUS_LABELS[execution.execution_status])}</dd></div>
      </dl>

      <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-3 lg:grid-cols-4">
        {quoteMetrics.map(([label, value]) => <div key={label} className="min-w-0">
          <dt className="text-xs text-ink-secondary">{label}</dt>
          <dd className="mt-1 font-medium text-ink tabular-nums">{value}</dd>
        </div>)}
      </dl>

      {execData?.orderbook && <div className="space-y-2 border-t border-hairline/60 pt-3">
        <h4 className="text-xs font-semibold text-ink">{t("collection.orderbook")}</h4>
        <dl className="grid grid-cols-2 gap-3 text-sm tabular-nums sm:grid-cols-4">
          <div><dt className="text-xs text-ink-secondary">{t("quant.bestBid")}</dt><dd>{num(numericField(execData.orderbook, "best_bid", "best_bid_avg"))}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.bestAsk")}</dt><dd>{num(numericField(execData.orderbook, "best_ask", "best_ask_avg"))}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.spread")}</dt><dd>{num(numericField(execData.orderbook, "spread_bps", "spread_avg"))}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.usEquity.freshness")}</dt><dd>{time(numericField(execData.orderbook, "observed_at"))}</dd></div>
        </dl>
      </div>}
    </section>}
  </section>;
}

function UsEquityCollectionWorkspace() {
  const [days, setDays] = useState<"1" | "7" | "30">("7");
  const [backfillInstrument, setBackfillInstrument] = useState("");
  const [backfillDays, setBackfillDays] = useState<typeof EQUITY_BACKFILL_DAYS[number]>(7);
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const statusQuery = useQuantQuery<EquityCollectionStatus>(
    `/api/quant/collection/equity-status?market_type=US_EQUITY&days=${days}`, revision, EQUITY_COLLECTION_LISTS, 15_000,
  );
  const data = statusQuery?.data;
  const locale = intlLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const tr = (en: string, cn: string) => (zh ? cn : en);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const time = (value: number | null | undefined) => value == null ? "—" : dates.format(value * 1_000);

  const firstBaselineRow = data?.instruments.find((row) => {
    const b = row.baseline ?? row.instrument.baseline;
    return Boolean(b && b.instrument_id === row.instrument.instrument_id);
  });
  const selectedId = backfillInstrument || firstBaselineRow?.instrument.instrument_id || data?.instruments[0]?.instrument.instrument_id || "";

  async function enqueueBackfill() {
    if (!selectedId) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{
        status?: string; id?: number; instrument_id?: string; start_at?: number; end_at?: number;
        baseline?: QuantEquityBaseline | null;
      }>("/api/quant/collection/equity-backfill", {
        method: "POST",
        body: JSON.stringify({ market_type: "US_EQUITY", instrument_id: selectedId, days: backfillDays }),
      });
      const target = reply.baseline ? `${reply.baseline.venue}:${reply.baseline.venue_symbol}` : (reply.instrument_id ?? selectedId);
      setNotice(`${reply.status ?? "QUEUED"} #${reply.id ?? "—"} · ${target} (${time(reply.start_at)} – ${time(reply.end_at)})`);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{t("collection.title")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t("collection.range")} className={CONTROL} value={days} onChange={(event) => setDays(event.target.value as typeof days)}>
          {(["1", "7", "30"] as const).map((item) => <option key={item} value={item}>{t("collection.days", { count: item })}</option>)}
        </select>
        <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </div>
    {(statusQuery?.error || error) && <p role="alert" className="text-sm text-danger">{error || statusQuery?.error}</p>}
    {notice && <p role="status" className="rounded-lg border border-hairline bg-card px-3 py-2 text-xs text-ink">{notice}</p>}
    {data && <>
      <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
        <div className="space-y-1">
          <h3 className="font-semibold text-ink">{t("collection.backfill")}</h3>
          <p className="text-xs text-ink-secondary">
            {tr("Backfill normalizes to each underlying's locked baseline (days=0 uses Binance onboardDate or HL max 5000m); non-baseline venues keep native quotes, funding, and orderbooks.",
              "回填自动归并至底层标的唯一锁定基准源（全量=Binance 上线至今 / HL 最近最多 5000 分钟）；非基准场所保持原生报价、资金费与盘口采集。")}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.symbol")}
            <select className={CONTROL} value={selectedId} onChange={(event) => setBackfillInstrument(event.target.value)}>
              {!selectedId && <option value="">—</option>}
              {data.instruments.map(({ instrument, baseline }) => {
                const resolved = baseline ?? instrument.baseline;
                const isBaseline = Boolean(resolved && resolved.instrument_id === instrument.instrument_id);
                const tag = isBaseline
                  ? ` ★ baseline v${resolved!.version}`
                  : resolved ? ` → ${resolved.venue}:${resolved.venue_symbol}` : " · no baseline";
                return <option key={instrument.instrument_id} value={instrument.instrument_id} translate="no">
                  {underlyingLabel(instrument.underlying_id, instrument.venue_symbol)} · {instrument.venue_symbol} · {instrument.venue} ({instrument.instrument_type}){tag}
                </option>;
              })}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("collection.range")}
            <select className={CONTROL} value={backfillDays} onChange={(event) => setBackfillDays(Number(event.target.value) as typeof backfillDays)}>
              {EQUITY_BACKFILL_DAYS.map((item) => <option key={item} value={item}>
                {item === 0 ? tr("Full available (onboardDate / HL 5000m)", "全量可用历史 (onboardDate / HL 5000m)") : t("collection.days", { count: String(item) })}
              </option>)}
            </select>
          </label>
          <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !selectedId} onClick={() => void enqueueBackfill()}>
            {t("collection.backfill")}
          </button>
        </div>
        <p className="text-xs text-ink-secondary">
          {t("collection.cutoff")}: {time(data.as_of)} · worker: {data.worker ? "present" : "unavailable"} · catalog: {data.catalog ? "present" : "unavailable"}
        </p>
      </section>

      <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
        <h3 className="font-semibold text-ink">{t("collection.coverage")} ({data.instruments.length})</h3>
        {data.instruments.length ? <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            <th className="p-2 text-start">{tr("Underlying", "底层标的")}</th>
            <th className="p-2 text-start">{t("quant.symbol")}</th>
            <th className="p-2 text-start">{t("quant.venue")}</th>
            <th className="p-2 text-start">{t("quant.usEquity.productType")}</th>
            <th className="p-2 text-start">{tr("Canonical Baseline", "单基准映射")}</th>
            <th className="p-2 text-start">{tr("Research Pool", "研究池")}</th>
            <th className="p-2 text-end">{t("collection.records")}</th>
            <th className="p-2 text-start">{t("collection.observed")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">{data.instruments.map(({ instrument, baseline, coverage }) => {
            const resolved = baseline ?? instrument.baseline;
            const isBaseline = Boolean(resolved && resolved.instrument_id === instrument.instrument_id);
            return <tr key={instrument.instrument_id}>
              <td className="p-2 text-xs font-medium" translate="no">{underlyingLabel(instrument.underlying_id, instrument.venue_symbol)}</td>
              <td className="p-2 font-medium" translate="no">{instrument.venue_symbol}</td>
              <td className="p-2 text-xs" translate="no">{instrument.venue}{instrument.dex ? ` (${instrument.dex})` : ""}</td>
              <td className="p-2 text-xs" translate="no">{instrument.instrument_type}</td>
              <td className="p-2 text-xs">
                {isBaseline ? <span className="rounded bg-raised px-1.5 py-0.5 text-ink" translate="no">
                  {tr("Canonical", "基准源")} v{resolved!.version}
                </span> : resolved ? <span className="text-ink-secondary" translate="no">
                  → {resolved.venue}:{resolved.venue_symbol}
                </span> : <span className="text-ink-secondary">
                  {instrument.instrument_type === "EQUITY_REFERENCE" ? tr("Optional ref", "可选参考") : t("quant.usEquity.statusUnavailable")}
                </span>}
              </td>
              <td className="p-2 text-xs text-ink-secondary">
                {instrument.research_eligible === true ? tr("Eligible", "入选") : instrument.research_eligible === false ? "—" : t("quant.usEquity.statusUnavailable")}
              </td>
              <td className="p-2 text-end">{coverage?.records != null ? coverage.records : "—"}</td>
              <td className="p-2">{time(coverage?.latest)}</td>
            </tr>;
          })}</tbody>
        </table></div> : <p className="text-sm text-ink-secondary">{t("quant.usEquity.noInstruments")}</p>}
      </section>

      <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
        <h3 className="font-semibold text-ink">{t("collection.tasks")} ({data.backfill_tasks.length})</h3>
        {data.backfill_tasks.length ? <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            <th className="p-2 text-start">#</th>
            <th className="p-2 text-start">{t("quant.symbol")}</th>
            <th className="p-2 text-start">{t("trading.state")}</th>
            <th className="p-2 text-end">%</th>
            <th className="p-2 text-end">{t("collection.records")}</th>
            <th className="p-2 text-start">{t("collection.observed")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">{data.backfill_tasks.map((task) => <tr key={task.id}>
            <td className="p-2">{task.id}</td>
            <td className="p-2 text-xs" translate="no">{task.instrument_id}</td>
            <td className="p-2 text-xs" translate="no">{task.status}{task.error_message ? ` · ${task.error_message}` : ""}</td>
            <td className="p-2 text-end">{task.progress != null ? `${task.progress}%` : "—"}</td>
            <td className="p-2 text-end">{task.bars_observed != null ? task.bars_observed : "—"}</td>
            <td className="p-2">{time(task.updated_at)}</td>
          </tr>)}</tbody>
        </table></div> : <p className="text-sm text-ink-secondary">{t("trading.empty")}</p>}
      </section>
    </>}
  </section>;
}

function UsEquityPendingWorkspace({ page }: { page: "signals" | "diagnostics" }) {
  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-lg font-semibold text-ink">{t(PAGE_LABELS[page])}</h2>
      <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
      <span className="rounded-md border border-hairline bg-card px-2 py-0.5 text-xs text-ink-secondary">{t("quant.usEquity.statusUnavailable")}</span>
    </div>
    <div role="status" className="space-y-2 rounded-xl border border-hairline bg-card p-5 text-sm text-ink-secondary">
      <p>{t("quant.usEquity.awaitingWorkspace", { dependency: US_EQUITY_PENDING_DEPENDENCY[page] })}</p>
      <p className="text-xs">{t("quant.usEquity.shadowDefaultNotice")}</p>
    </div>
  </section>;
}

type MarketIntelligence = {
  cutoff:number;window_start:number;window_end:number;
  summaries:Array<{symbol:string;observed_buckets:number;latest_trade_timestamp:number|null;net_inflow:number|null;large_order_net:number|null;retail_net:number|null;buy_ratio:number|null;open_interest_change_pct:number|null;funding_rate_pct:number|null}>;
  zones:Array<{bucket:number;buy_notional:number;sell_notional:number;buy_count:number;sell_count:number;observed_buckets:number}>;
  news:Array<{id:number;title:string;source_domain:string;source_url:string;published_at:number;fetched_at:number}>;
};
const INTELLIGENCE_LISTS=["zones","news","summaries"] as const;

function MarketWorkspace() {
  const [filters, setFilters] = useState(readMarketFilters);
  const { source, symbol, period } = filters;
  const [type, setType] = useState<ChartType>("candles");
  const [overlays, setOverlays] = useState<Overlay[]>(["VOL"]);
  const [revision, refresh] = useState(0);
  const [compareSymbol, setCompareSymbol] = useState("");
  const [flowSymbols,setFlowSymbols]=useState<string[]>([]);
  const [markers, setMarkers] = useState(true);
  const [log, setLog] = useState(false);
  const [levels, setLevels] = useState<number[]>([]);
  const [level, setLevel] = useState("");
  const [hover, setHover] = useState<QuantCandle | null>(null);
  const chartPanel = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [fullscreenFailed, setFullscreenFailed] = useState(false);
  const [showEvidence, setShowEvidence] = useState(() => Boolean(marketReplay().snapshotId || marketReplay().accountId));
  const [accountId, setAccountId] = useState(() => marketReplay().accountId);
  const [snapshotId, setSnapshotId] = useState(() => marketReplay().snapshotId);

  const catalogQuery = useQuantQuery<QuantMarketCatalog>(`${MARKET_API}/catalog${source ? `?source=${source}` : ""}`, revision, CATALOG_LISTS);
  const catalog = catalogQuery?.data;
  const selectedSymbol = snapshotId && symbol ? symbol : catalog?.symbols.includes(symbol) ? symbol : catalog?.symbols[0];
  const accountQuery = useQuantQuery<{ accounts: QuantAccount[] }>(showEvidence ? "/api/quant/accounts" : null, revision, ACCOUNT_LISTS);
  const accounts = accountQuery?.data?.accounts;
  const selectedAccount = accountId ? accounts?.find((account) => String(account.id) === accountId) : accounts?.[0];
  const scoped = catalog && selectedSymbol && selectedAccount ? {
    source: catalog.source, symbol: selectedSymbol, account_id: String(selectedAccount.id),
  } : null;
  const snapshotPath = showEvidence && scoped ? `${MARKET_API}/snapshots?${new URLSearchParams(scoped)}` : null;
  const snapshotQuery = useQuantQuery<{ items: QuantMarketSnapshot[] }>(snapshotPath, revision, SNAPSHOT_LISTS, snapshotId === "");
  const snapshots = snapshotQuery?.data?.items;
  const historical = snapshots?.find((snapshot) => snapshot.snapshot_id === snapshotId);
  const evidenceId = snapshotId || snapshots?.[0]?.snapshot_id;
  const evidencePath = showEvidence && scoped && evidenceId ? `${MARKET_API}/evidence?${new URLSearchParams({ ...scoped, snapshot: evidenceId })}` : null;
  const evidenceQuery = useQuantQuery<QuantMarketEvidence>(evidencePath, revision, NO_LISTS);
  const replayTime = snapshotId ? historical?.observed_at ?? evidenceQuery?.data?.observed_at : undefined;

  const chartParams = catalog && (!snapshotId || replayTime !== undefined) ? {
    source: catalog.source, period, ...(replayTime !== undefined ? { end_time: String(replayTime) } : {}),
  } : null;
  const chartPath = chartParams && selectedSymbol ? `${MARKET_API}/chart?${new URLSearchParams({ ...chartParams, symbol: selectedSymbol })}` : null;
  const chartQuery = useQuantQuery<QuantMarketChart>(chartPath, revision, CHART_LISTS, !snapshotId);
  const intelligenceParams=chartParams&&selectedSymbol?new URLSearchParams({...chartParams,symbol:selectedSymbol,
    symbols:flowSymbols.filter(item=>catalog?.symbols.includes(item)&&item!==selectedSymbol).slice(0,9).join(",")}):null;
  const historicalIntelligence=useQuantQuery<MarketIntelligence>(snapshotId&&intelligenceParams?MARKET_API+"/intelligence?"+intelligenceParams:null,revision,INTELLIGENCE_LISTS);
  const liveIntelligence=useQuantStream<MarketIntelligence>(!snapshotId&&intelligenceParams?MARKET_API+"/intelligence-stream?"+intelligenceParams:null,revision);
  const intelligence=snapshotId?historicalIntelligence:liveIntelligence;

  const liveMarketPath = catalog && selectedSymbol && !snapshotId ? MARKET_API + "/live?" +
    new URLSearchParams({ source: catalog.source, symbol: selectedSymbol }) : null;
  const liveMarket = useQuantQuery<QuantLiveMarket>(liveMarketPath, revision, NO_LISTS, 10_000);
  const ticker = useQuantQuery<QuantMarketTicker>(catalog && selectedSymbol && !snapshotId
    ? MARKET_API + "/ticker?" + new URLSearchParams({ source: catalog.source, symbol: selectedSymbol })
    : null, revision, NO_LISTS, 60_000);
  const chart = chartQuery?.data;
  const book = chart?.market_metrics.orderbook;
  const largeOrders = chart?.market_metrics.large_orders;
  const comparisonSymbol = compareSymbol !== selectedSymbol && catalog?.symbols.includes(compareSymbol) ? compareSymbol : "";
  const comparisonPath = chartParams && comparisonSymbol ? `${MARKET_API}/chart?${new URLSearchParams({ ...chartParams, symbol: comparisonSymbol })}` : null;
  const comparison = useQuantQuery<QuantMarketChart>(comparisonPath, revision, CHART_LISTS, !snapshotId);
  const comparedTimes = new Set(comparison?.data?.klines.map((bar) => bar.timestamp));
  const comparisonAligned = chart?.klines.some((bar) => comparedTimes.has(bar.timestamp));
  const error = catalogQuery?.error ?? chartQuery?.error ?? comparison?.error;
  const loading = !catalogQuery || (chartPath !== null && !chartQuery);
  const activeBar = hover && chart?.klines.some((bar) => bar === hover) ? hover : chart?.klines.at(-1);

  useEffect(() => {
    const sync = () => {
      const replay = marketReplay();
      setFilters(readMarketFilters());
      setLevels([]);
      setHover(null);
      setSnapshotId(replay.snapshotId);
      if (replay.accountId) setAccountId(replay.accountId);
      if (replay.snapshotId || replay.accountId) setShowEvidence(true);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  useEffect(() => {
    const onFullscreen = () => setFull(document.fullscreenElement === chartPanel.current && chartPanel.current !== null);
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => document.removeEventListener("fullscreenchange", onFullscreen);
  }, []);

  function updateFilters(change: Partial<typeof filters>): void {
    const next = { ...filters, ...change };
    setFilters(next);
    saveMarketFilters(next);
    if (change.source !== undefined || change.symbol !== undefined) {
      setSnapshotId("");
      setLevels([]);
      setHover(null);
    }
  }

  async function toggleFullscreen(): Promise<void> {
    setFullscreenFailed(false);
    try {
      if (full) await document.exitFullscreen();
      else await chartPanel.current?.requestFullscreen();
    } catch {
      setFullscreenFailed(true);
    }
  }

  const locale = intlLocale();
  const numeric = new Intl.NumberFormat(locale, { maximumSignificantDigits: 8 });
  const compact = new Intl.NumberFormat(locale, { maximumFractionDigits: 2, notation: "compact" });
  const percentage = new Intl.NumberFormat(locale, { maximumFractionDigits: 5, style: "percent" });
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const number = (value: number | null) => value === null ? "—" : numeric.format(value);
  const time = (value: number | null) => value === null ? "—" : dates.format(value * 1_000);

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-lg font-semibold text-ink">{t("quant.market")}</h2>
      <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
        <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
      </button>
    </div>
    <div className="grid grid-cols-2 gap-3 md:flex md:flex-wrap">
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
        {t("quant.venue")}
        <select className={CONTROL} value={source ?? catalog?.source ?? ""} onChange={(event) => updateFilters({ source: event.target.value as QuantSource })}>
          {!catalog && !source && <option value="">—</option>}
          {QUANT_SOURCES.map((item) => <option key={item} value={item} translate="no">{VENUE[item]}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
        {t("quant.symbol")}
        <select className={CONTROL} value={selectedSymbol ?? ""} onChange={(event) => updateFilters({ symbol: event.target.value })} disabled={!selectedSymbol}>
          {!selectedSymbol && <option value="">—</option>}
          {catalog?.symbols.map((item) => <option key={item} value={item} translate="no">{item}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
        {t("quant.period")}
        <select className={CONTROL} value={period} onChange={(event) => updateFilters({ period: event.target.value as QuantPeriod })}>
          {QUANT_PERIODS.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
        {t("quant.chartType")}
        <select className={CONTROL} value={type} onChange={(event) => setType(event.target.value as ChartType)}>
          {CHART_TYPES.map((item) => <option key={item} value={item}>{t(`quant.${item}`)}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
        {t("quant.comparison")}
        <select className={CONTROL} value={comparisonSymbol} onChange={(event) => setCompareSymbol(event.target.value)} disabled={(catalog?.symbols.length ?? 0) < 2}>
          <option value="">{t("quant.noComparison")}</option>
          {catalog?.symbols.filter((item) => item !== selectedSymbol).map((item) => <option key={item} value={item} translate="no">{item}</option>)}
        </select>
      </label>
    </div>
    {error && <p role="alert" className="break-words rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">{error}</p>}
    {(loading || (catalog && !selectedSymbol) || (chart && chart.klines.length === 0)) && <p role="status" className="text-sm text-ink-secondary">
      {loading ? t("quant.loading") : !selectedSymbol ? t("quant.noSymbols") : t("quant.noCandles")}
    </p>}
    {chart && <>
      <div ref={chartPanel} className="rounded-xl border border-hairline bg-card px-3 py-3 sm:px-4">
        <div className="flex flex-wrap justify-between gap-x-4 gap-y-2">
          <h3 className="min-w-0 break-words text-sm font-semibold text-ink" translate="no">{VENUE[chart.market]} · {chart.symbol} · {chart.environment} · {chart.period}</h3>
          {(snapshotId || chart.stale) && <span className="text-xs text-warning">{t(snapshotId ? "quant.snapshot" : "quant.stale")}</span>}
        </div>
        {chart.klines.length > 0 && <>
          <fieldset className="my-2 flex flex-wrap gap-x-4 text-xs text-ink-secondary">
            <legend className="sr-only">{t("quant.indicators")}</legend>
            {OVERLAYS.map((item) => <label key={item} className="flex min-h-9 cursor-pointer items-center gap-1.5" translate="no">
              <input type="checkbox" checked={overlays.includes(item)} onChange={(event) => {
                const checked = event.target.checked;
                setOverlays((current) => checked ? [...current, item] : current.filter((name) => name !== item));
              }} />{item}
            </label>)}
          </fieldset>
          <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-ink-secondary">
            <label className="flex min-h-9 items-center gap-1.5"><input type="checkbox" checked={log} onChange={(event) => setLog(event.target.checked)} />{t("quant.logScale")}</label>
            <label className="flex min-h-9 items-center gap-1.5"><input type="checkbox" checked={markers} disabled={!evidenceQuery?.data?.decision} onChange={(event) => setMarkers(event.target.checked)} />{t("quant.decisionMarkers")}</label>
            {document.fullscreenEnabled && <button type="button" className={`${CONTROL} hover:bg-raised`} onClick={() => void toggleFullscreen()}>{t(full ? "quant.exitFullscreen" : "quant.fullscreen")}</button>}
            <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
              event.preventDefault();
              const value = Number(level);
              if (Number.isFinite(value) && value > 0) {
                setLevels((current) => current.includes(value) ? current : [...current, value]);
                setLevel("");
              }
            }}>
              <label className="flex flex-wrap items-center gap-2">{t("quant.referencePrice")}<input className={`${CONTROL} w-28`} type="number" step="any" value={level} onChange={(event) => setLevel(event.target.value)} /></label>
              <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={!level || Number(level) <= 0}>{t("quant.addLine")}</button>
              {levels.length > 0 && <button type="button" className={`${CONTROL} hover:bg-raised`} onClick={() => setLevels([])}>{t("quant.clearLines")}</button>}
            </form>
          </div>
          {fullscreenFailed && <p role="alert" className="text-sm text-danger">{t("quant.fullscreenFailed")}</p>}
          {comparison?.data && <p className="mb-2 text-xs text-ink-secondary">
            {comparisonAligned ? t("quant.comparisonScale", { symbol: comparison.data.symbol }) : t("quant.comparisonGap")}
          </p>}
          {activeBar && <p className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-secondary tabular-nums">
            <span>{time(activeBar.timestamp)}</span><span>{t("quant.open")} {number(activeBar.open)}</span><span>{t("quant.high")} {number(activeBar.high)}</span><span>{t("quant.low")} {number(activeBar.low)}</span><span>{t("quant.close")} {number(activeBar.close)}</span>
          </p>}
          <MarketChart data={chart} comparison={comparison?.data} type={type} overlays={overlays} evidence={evidenceQuery?.data} markers={markers}
            log={log} levels={levels} onInspect={setHover} label={t("quant.chartLabel", { venue: VENUE[chart.market], symbol: chart.symbol, period: chart.period })} locale={locale} />
        </>}
        <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-ink-secondary tabular-nums">
          <div><dt className="inline">{t("quant.lastCandle")} </dt><dd className="inline">{time(chart.latest_stored_at)}</dd></div>
          <div><dt className="inline">{t("quant.cutoff")} </dt><dd className="inline">{time(chart.cutoff)}</dd></div>
        </dl>
      </div>
      {!snapshotId && <section className="space-y-2 rounded-xl border border-hairline bg-card p-4">
        <h3 className="font-semibold text-ink">{t("quant.liveMarket")}</h3>
        {liveMarket?.error && <p role="alert" className="text-sm text-danger">{liveMarket.error}</p>}
        {ticker?.error && <p role="alert" className="text-sm text-danger">{ticker.error}</p>}
        {ticker?.data && <dl className="grid grid-cols-2 gap-3 text-sm tabular-nums sm:grid-cols-4">
          <div><dt className="text-xs text-ink-secondary">{t("quant.publicTicker")}</dt>
            <dd>{number(ticker.data.price)}</dd><dd className="text-xs text-ink-secondary" translate="no">{ticker.data.price_kind}</dd>
            <dd className="text-xs text-ink-secondary">{time(ticker.data.observed_at)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.change24h")}</dt>
            <dd>{number(ticker.data.change24h)} · {ticker.data.percentage24h === null ? "—" : percentage.format(ticker.data.percentage24h / 100)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.volume24h")}</dt><dd>{compact.format(ticker.data.volume24h)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.oiNotional")}</dt><dd>{compact.format(ticker.data.open_interest_notional)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.markPrice")}</dt><dd>{number(ticker.data.mark_price)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.oraclePrice")}</dt><dd>{number(ticker.data.oracle_price)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.funding")}</dt><dd>{percentage.format(ticker.data.funding_rate)}</dd></div>
        </dl>}
        {liveMarket?.data && <dl className="grid gap-2 text-sm tabular-nums sm:grid-cols-3">
          <div><dt className="text-xs text-ink-secondary">{t("quant.liveTrade")}</dt>
            <dd>{number(liveMarket.data.trade?.price ?? null)}</dd>
            {liveMarket.data.trade && <dd className="text-xs text-ink-secondary">{time(liveMarket.data.trade.observed_at)}</dd>}
          </div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.liveSpread")}</dt>
            <dd>{number(liveMarket.data.orderbook?.spread_bps ?? null)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("quant.liveBookAge")}</dt>
            <dd>{liveMarket.data.orderbook ? t("quant.liveSeconds", {
              count: numeric.format(liveMarket.data.orderbook.sample_age_ms / 1000),
            }) : "—"}</dd></div>
        </dl>}
      </section>}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-hairline bg-card p-4 text-sm sm:grid-cols-3 lg:grid-cols-5">
        {[
          [t("quant.high24h"), number(chart.high24h), null],
          [t("quant.low24h"), number(chart.low24h), null],
          [t("quant.markPrice"), number(chart.market_metrics.markPrice), chart.market_metrics.asset_observed_at],
          [t("quant.oraclePrice"), number(chart.market_metrics.oraclePrice), chart.market_metrics.asset_observed_at],
          [t("quant.funding"), chart.market_metrics.funding === null ? "—" : percentage.format(chart.market_metrics.funding), chart.market_metrics.asset_observed_at],
          [t("quant.openInterest"), chart.market_metrics.openInterest === null ? "—" : compact.format(chart.market_metrics.openInterest), chart.market_metrics.asset_observed_at],
          [t("quant.cvd"), chart.market_metrics.cvd === null ? "—" : compact.format(chart.market_metrics.cvd), chart.market_metrics.cvd_observed_at],
          [t("quant.takerBuys"), number(chart.market_metrics.taker_buy_notional), chart.market_metrics.cvd_observed_at],
          [t("quant.takerSells"), number(chart.market_metrics.taker_sell_notional), chart.market_metrics.cvd_observed_at],
        ].map(([label, value, observed]) => <div key={label}>
          <dt className="text-xs text-ink-secondary">{label}</dt><dd className="font-medium text-ink tabular-nums">{value}</dd>
          {typeof observed === "number" && <dd className="text-xs text-ink-secondary">{t("quant.metricsObservedAt", { time: time(observed) })}</dd>}
        </div>)}
      </dl>
      <section className="space-y-2 rounded-xl border border-hairline bg-card p-4">
        <h3 className="font-semibold text-ink">{t("quant.largeOrders")}</h3>
        {largeOrders ? <>
          <p className="text-xs text-ink-secondary">{t("quant.largeOrdersWindow", {
            start: time(largeOrders.start), end: time(largeOrders.end),
            count: largeOrders.observed_buckets, latest: time(largeOrders.latest),
          })}</p>
          <dl className="grid grid-cols-2 gap-2 text-sm tabular-nums">
            <div><dt className="text-xs text-ink-secondary">{t("quant.takerBuys")}</dt>
              <dd>{number(largeOrders.buy_notional)} · {t("quant.largeOrderCount", { count: largeOrders.buy_count })}</dd></div>
            <div><dt className="text-xs text-ink-secondary">{t("quant.takerSells")}</dt>
              <dd>{number(largeOrders.sell_notional)} · {t("quant.largeOrderCount", { count: largeOrders.sell_count })}</dd></div>
          </dl>
        </> : <p className="text-sm text-ink-secondary">{t(chart.market_metrics.large_orders_status === "unavailable" ?
          "quant.largeOrdersUnavailable" : "quant.largeOrdersEmpty")}</p>}
      </section>
      <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
        <h3 className="font-semibold">{t("quant.intelligence")}</h3>
        <div className="flex flex-wrap gap-3 text-sm">
          {catalog?.symbols.filter(item=>item!==selectedSymbol).map(item=><label key={item} className="flex items-center gap-1">
            <input type="checkbox" checked={flowSymbols.includes(item)} onChange={event=>setFlowSymbols(old=>event.target.checked?[...old,item].slice(0,9):old.filter(value=>value!==item))}/>{item}
          </label>)}
        </div>

        {intelligence?.error&&<p role="alert" className="text-sm text-danger">{intelligence.error}</p>}
        {!intelligence&&<p className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
        {intelligence?.data&&<>
          <p className="text-xs text-ink-secondary">{t("quant.intelligenceBasis")}</p>
          <h4 className="text-sm font-medium">{t("quant.flowComparison")}</h4>
          <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
            <thead><tr>{(["quant.symbol","quant.netFlow","quant.largeOrderNet","quant.retailNet","quant.buyRatio","quant.oiChange","quant.funding","quant.flowBuckets"] as const).map(key=><th key={key} className="p-2 text-start">{t(key)}</th>)}</tr></thead>
            <tbody className="divide-y divide-hairline">{intelligence.data.summaries.map(item=><tr key={item.symbol}>
              {[item.symbol,number(item.net_inflow),number(item.large_order_net),number(item.retail_net),
                item.buy_ratio===null?"—":percentage.format(item.buy_ratio),
                item.open_interest_change_pct===null?"—":percentage.format(item.open_interest_change_pct/100),
                item.funding_rate_pct===null?"—":percentage.format(item.funding_rate_pct/100),String(item.observed_buckets)].map((value,i)=><td key={i} className="p-2">{value}</td>)}
            </tr>)}</tbody>
          </table></div>
          <h4 className="text-sm font-medium">{t("quant.orderZones")}</h4>
          <div className="max-h-72 overflow-auto"><table className="w-full text-sm tabular-nums">
            <thead><tr>{(["quant.time","quant.takerBuys","quant.takerSells","quant.largeOrderNet"] as const).map(key=><th className="p-2 text-start" key={key}>{t(key)}</th>)}</tr></thead>
            <tbody className="divide-y divide-hairline">
              {intelligence.data.zones.toReversed().map(zone=><tr key={zone.bucket}>
                <td className="p-2">{time(zone.bucket)}</td><td className="p-2">{number(zone.buy_notional)} · {zone.buy_count}</td>
                <td className="p-2">{number(zone.sell_notional)} · {zone.sell_count}</td><td className="p-2">{number(zone.buy_notional-zone.sell_notional)}</td>
              </tr>)}
            </tbody></table></div>
          {!intelligence.data.zones.length&&<p className="text-sm text-ink-secondary">{t("quant.largeOrdersEmpty")}</p>}
          <h4 className="text-sm font-medium">{t("quant.marketNews")}</h4>
          <div className="max-h-80 overflow-auto divide-y divide-hairline">
            {intelligence.data.news.map(item=><article key={item.id} className="py-2 text-sm">
              <p className="text-xs text-ink-secondary">{item.source_domain} · {time(item.published_at)}</p>
              {/^(https?):\/\//i.test(item.source_url)?<a className="break-words hover:underline" href={item.source_url} target="_blank" rel="noreferrer">{item.title}</a>:<p>{item.title}</p>}
            </article>)}
          </div>
          {!intelligence.data.news.length&&<p className="text-sm text-ink-secondary">{t("quant.noMarketNews")}</p>}
        </>}
      </section>
      {book && <section className="space-y-2 rounded-xl border border-hairline bg-card p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-semibold text-ink">{t("collection.orderbook")}</h3>
          <p className="text-xs text-ink-secondary">{t("quant.bookSample", { time: time(book.observed_at), count: book.sample_count })}</p>
        </div>
        <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3 lg:grid-cols-6">
          {[
            [t("quant.bestBid"), number(book.best_bid_avg)], [t("quant.bestAsk"), number(book.best_ask_avg)],
            [t("quant.spread"), number(book.spread_avg)], [t("quant.bidDepth"), number(book.bid_depth_avg)],
            [t("quant.askDepth"), number(book.ask_depth_avg)],
            [t("quant.imbalance"), book.imbalance_avg === null ? "—" : percentage.format(book.imbalance_avg)],
          ].map(([label, value]) => <div key={label}>
            <dt className="text-xs text-ink-secondary">{label}</dt><dd className="tabular-nums">{value}</dd>
          </div>)}
        </dl>
      </section>}
      {chart.klines.length > 0 && <div className="overflow-x-auto rounded-xl border border-hairline bg-card">
        <table className="w-full text-start text-sm tabular-nums">
          <caption className="px-4 py-3 text-start font-semibold text-ink">{t("quant.recentCandles")}</caption>
          <thead className="border-y border-hairline/60 text-ink-secondary"><tr>
            <th scope="col" className="px-4 py-2 text-start font-medium">{t("quant.time")}</th>
            {(["quant.open", "quant.high", "quant.low", "quant.close", "quant.volume"] as const).map((label) => <th key={label} scope="col" className="whitespace-nowrap px-3 py-2 text-end font-medium">{t(label)}</th>)}
          </tr></thead>
          <tbody className="divide-y divide-hairline/50 text-ink">
            {chart.klines.slice(-10).reverse().map((bar) => <tr key={bar.timestamp}>
              <th scope="row" className="whitespace-nowrap px-4 py-2 text-start font-normal">{time(bar.timestamp)}</th>
              {[bar.open, bar.high, bar.low, bar.close, bar.volume].map((value, column) => <td className="whitespace-nowrap px-3 py-2 text-end" key={column}>{number(value)}</td>)}
            </tr>)}
          </tbody>
        </table>
      </div>}
    </>}
    <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
      <button type="button" aria-expanded={showEvidence} onClick={() => { setShowEvidence(!showEvidence); setSnapshotId(""); }}
        className={`${CONTROL} hover:bg-raised`}>{t("quant.savedEvidence")}</button>
      {showEvidence && <>
        {!snapshotId && selectedAccount && selectedSymbol && catalog &&
          <MarketAccountPositions accountId={selectedAccount.id} source={catalog.source} symbol={selectedSymbol} revision={revision} />}
        <div className="flex flex-wrap gap-3">
          <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
            {t("quant.account")}
            <select className={CONTROL} value={String(selectedAccount?.id ?? "")} disabled={!selectedAccount} onChange={(event) => { setAccountId(event.target.value); setSnapshotId(""); }}>
              {!selectedAccount && <option value="">—</option>}
              {accounts?.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
            {t("quant.snapshot")}
            <select className={CONTROL} value={snapshotId} disabled={!snapshots?.length && !snapshotId} onChange={(event) => setSnapshotId(event.target.value)}>
              <option value="">{t("quant.currentChart")}</option>
              {snapshots?.map((snapshot) => <option key={snapshot.snapshot_id} value={snapshot.snapshot_id}>{time(snapshot.observed_at)}</option>)}
              {snapshotId && !historical && <option value={snapshotId}>{replayTime === undefined ? t("quant.snapshot") : time(replayTime)}</option>}
            </select>
          </label>
        </div>
        {(accountQuery?.error ?? snapshotQuery?.error ?? evidenceQuery?.error) && <p role="alert" className="break-words text-sm text-danger">{accountQuery?.error ?? snapshotQuery?.error ?? evidenceQuery?.error}</p>}
        {!accountQuery || (snapshotPath && !snapshotQuery) || (evidencePath && !evidenceQuery) ?
          <p role="status" className="text-sm text-ink-secondary">{t("quant.loading")}</p> :
          (accounts?.length === 0 || snapshots?.length === 0) && <p className="text-sm text-ink-secondary">{t(accounts?.length === 0 ? "quant.noAccounts" : "quant.noSnapshots")}</p>}
        {evidenceQuery?.data && <EvidenceSummary evidence={evidenceQuery.data} time={time} number={number} percent={(value) => value === null ? "—" : percentage.format(value)} />}
      </>}
    </section>
  </section>;
}

function EvidenceSummary({ evidence, time, number, percent }: {
  evidence: QuantMarketEvidence;
  time: (value: number | null) => string;
  number: (value: number | null) => string;
  percent: (value: number | null) => string;
}) {
  const { analysis, decision } = evidence;
  return <div className="space-y-3 text-sm text-ink-secondary">
    <p>{t("quant.metricsObservedAt", { time: time(evidence.observed_at) })}</p>
    <div className="grid gap-4 md:grid-cols-2">
      <section className="min-w-0 space-y-1">
        <h3 className="font-medium text-ink">{t("quant.analysis")}</h3>
        {analysis ? <>
          <p className="break-words text-ink">{analysis.summary ?? "—"}</p>
          <p className="break-words" translate="no">{analysis.direction ?? "—"} · {percent(analysis.confidence)} · {time(analysis.observed_at)}</p>
        </> : <p>{t("quant.noAnalysis")}</p>}
      </section>
      <section className="min-w-0 space-y-1">
        <h3 className="font-medium text-ink">{t("quant.decision")}</h3>
        {decision ? <>
          <p className="break-words text-ink"><span translate="no">{decision.operation ?? "—"} · {decision.direction ?? "—"}</span> · {percent(decision.confidence)}{decision.shadow && ` · ${t("quant.shadow")}`}</p>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1"><dt>{t("quant.entryPrice")}</dt><dd>{number(decision.entry)}</dd><dt>{t("quant.stopLoss")}</dt><dd>{number(decision.stop_loss)}</dd><dt>{t("quant.takeProfit")}</dt><dd>{number(decision.take_profit)}</dd></dl>
        </> : <p>{t("quant.noDecision")}</p>}
      </section>
    </div>
  </div>;
}
