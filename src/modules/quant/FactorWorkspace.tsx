
import { useState } from "react";
import { RotateCw, Layers, Plus, Search, FlaskConical } from "lucide-react";
import { QUANT_PERIODS, QUANT_SOURCES, type QuantAccount, type QuantEquityBaseline, type QuantInstrumentCatalog, type QuantMarketCatalog, type QuantPeriod, type QuantSource } from "../../../shared/quant-market";
import { FACTOR_FORWARD_PERIODS, type FactorCatalog, type FactorDefinition, type FactorEffectiveness, type FactorForwardPeriod,
  type FactorHistory, type FactorMaterializationReceipt, type NewsFactorHistory, type SavedFactorSnapshots } from "../../../shared/quant-factors";
import { activeLocale, intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { FactorExpressionEditor } from "./FactorExpressionEditor";
import { FrozenRosterPanel, TopicReferenceFields } from "./UsEquityResearchWorkspaces";
import { quantHref, useQuantMarket } from "./location";
import { QuantKpiTile, QuantMarketToggle, QuantPagination, qtr } from "./quant-ui";

const FACTORS = "/api/quant/factors";
const VENUE: Record<QuantSource, string> = { binance: "Binance", hyperliquid: "Hyperliquid" };
const FACTOR_LISTS = ["factors"] as const;
const MARKET_LISTS = ["symbols"] as const;
const HISTORY_LISTS = ["items"] as const;
const ACCOUNT_LISTS = ["accounts"] as const;
const INSTRUMENTS_LIST = ["instruments"] as const;
const NO_LISTS = [] as const;
const CONTROL = "min-h-9 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60 sm:text-sm";

type EquityFactorItem = {
  name: string;
  category?: string;
  unit?: string;
  display_name?: string;
  display_name_zh?: string;
  source?: string;
};
type EquityEvidenceSeries = {
  name: string;
  source?: string;
  status?: string;
  reason?: string;
  reference_kind?: string;
  items?: Array<{ ts?: number; timestamp?: number; available_at?: number; value?: number | null; baseline_version?: number }>;
};

type ComputeStatus = {
  items:Array<{exchange:string;period:string;records:number;online_records:number;reconstructed_records:number;symbols:number;latest_bar:number|null;latest_write:string|null}>;
  statistics:Array<{exchange:string;period:string;records:number;latest_date:string|null}>;
  registered_factors:number;heartbeat:{observed_at?:number;error?:string}|null;
};
type EffectivenessWindows = {items:Array<{forward_period:string;calc_date:string;ic_mean:number|null;icir:number|null;win_rate:number|null;sample_count:number|null;decay_half_life:number|null}>};
const STATUS_LISTS=["items","statistics"] as const;

function FactorEngineStatus({revision}:{revision:number}){
  const query=useQuantQuery<ComputeStatus>(FACTORS+"/status",revision,STATUS_LISTS,60_000);
  return <section className="space-y-2 text-sm">
    {query?.error&&<p role="alert" className="text-danger">{query.error}</p>}
    {query?.data&&<>
      <p>{t("factor.registeredCount")} · {query.data.registered_factors} | {t("factor.workerHeartbeat")} · {query.data.heartbeat?.observed_at?new Date(query.data.heartbeat.observed_at*1000).toLocaleString(intlLocale()):"—"} {query.data.heartbeat?.error}</p>
      <div className="overflow-x-auto"><table className="w-full tabular-nums">
        <thead><tr>{(["quant.venue","quant.period","factor.recorded","factor.historical","factor.coveredSymbols","factor.statisticRecords","factor.lastComputed"] as const).map(key=><th className="p-2 text-start" key={key}>{t(key)}</th>)}</tr></thead>
        <tbody className="divide-y divide-hairline">{query.data.items.map(item=><tr key={item.exchange+item.period}>
          {[item.exchange,item.period,item.online_records,item.reconstructed_records,item.symbols,
            query.data?.statistics.find(row=>row.exchange===item.exchange&&row.period===item.period)?.records??0,item.latest_write??"—"].map((value,i)=><td key={i} className="p-2">{value}</td>)}
        </tr>)}</tbody>
      </table></div>
    </>}
  </section>;
}

type OverviewRow=FactorDefinition & {value?:number;timestamp?:number;ic_mean?:number;icir?:number;win_rate?:number;decay_half_life?:number;sample_count?:number;ic_trend?:number;calc_date?:string};
type BatchProgress={id?:string;status:string;phase?:string;completed?:number;total?:number;current_symbol?:string;changed?:number;
  results?:Array<{symbol:string;phase:string;state:string;written?:number;changed?:number;reason?:string}>};

function FactorBatchPanel({source,period,onSaved}:{source:QuantSource;period:QuantPeriod;onSaved:()=>void}){
  const [revision,refresh]=useState(0);
  const [error,setError]=useState("");
  const [pending,setPending]=useState(false);
  const query=useQuantQuery<BatchProgress>(FACTORS+"/batch-progress",revision,NO_LISTS,3000);
  const supported=["3m","15m","1h","4h","1d"].includes(period);
  const estimate=useQuantQuery<{symbols:string[];factor_count:number;coverage:Record<string,number>;total_bars:number}>(supported?FACTORS+"/batch-estimate?"+new URLSearchParams({source,period}):null,0,NO_LISTS);
  const job=query?.data;
  const busy=job&&["queued","running","busy"].includes(job.status);
  async function start(){
    setPending(true);setError("");
    try{await api(FACTORS+"/batch-compute",{method:"POST",body:JSON.stringify({source,period})});refresh(n=>n+1);}
    catch(e){setError(e instanceof ApiError?e.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  return <section className="space-y-2 rounded-xl border border-hairline bg-card p-4">
    <div className="flex flex-wrap items-center gap-3"><h3 className="font-medium">{t("factor.batchCompute")}</h3>
      <button type="button" className={CONTROL} disabled={pending||Boolean(busy)||!supported} onClick={()=>void start()}>{t("factor.startBatch")}</button>
      <button type="button" className={CONTROL} onClick={()=>{refresh(n=>n+1);onSaved();}}>{t("quant.refresh")}</button>
    </div>
    {estimate?.data&&<p className="text-sm text-ink-secondary">{t("factor.registeredCount")} · {estimate.data.factor_count} | {t("factor.coveredSymbols")} · {estimate.data.symbols.length} | {t("factor.coveredBars")} · {estimate.data.total_bars}</p>}
    {(error||query?.error||estimate?.error)&&<p className="text-sm text-danger" role="alert">{error||query?.error||estimate?.error}</p>}
    {job&&<div className="space-y-1 text-sm"><p>{job.status} · {job.phase??"—"} · {job.current_symbol??"—"}</p>
      {job.total!==undefined&&<><progress className="w-full" max={Math.max(1,job.total)} value={job.completed??0}/><p>{job.completed??0} / {job.total}</p></>}
      {job.changed!==undefined&&<p>{t("factor.changedRows")} · {job.changed}</p>}
      {job.results?.length? <div className="max-h-52 overflow-auto"><table className="w-full tabular-nums"><tbody className="divide-y divide-hairline">
        {job.results.map(item=><tr key={item.phase+item.symbol}><td className="p-2">{item.symbol}</td><td>{item.phase}</td><td>{item.state}</td><td>{item.written??item.changed??"—"}</td><td>{item.reason??""}</td></tr>)}
      </tbody></table></div>:null}
    </div>}
  </section>;
}

export function FactorWorkspace() {
  const marketScope = useQuantMarket();
  const equity = marketScope === "US_EQUITY";
  const [search, setSearch] = useState("");
  const [enabledFilter,setEnabledFilter]=useState("");
  const [sortBy,setSortBy]=useState<"name"|"ic_mean"|"icir"|"win_rate"|"sample_count"|"ic_trend"|"value"|"decay_half_life">("icir");
  const [listPage,setListPage]=useState(0);
  const [listPageSize,setListPageSize]=useState(10);
  const [showOps,setShowOps]=useState(false);
  const [onlyFavorites,setOnlyFavorites]=useState(false);
  const [onlyMine,setOnlyMine]=useState(false);
  const [favorites,setFavorites]=useState<string[]>(()=>{try{return JSON.parse(localStorage.getItem("quant.factor.favorites")??"[]") as string[];}catch{return [];}});

  const [category, setCategory] = useState("");
  const [selection, setSelection] = useState("");
  const [source, setSource] = useState<QuantSource>();
  const [symbol, setSymbol] = useState("");
  const [period, setPeriod] = useState<QuantPeriod>("1h");
  const [preferredForward, setForward] = useState<FactorForwardPeriod>("4h");
  const forwardChoices = FACTOR_FORWARD_PERIODS.filter((item) => period === "1d"
    ? item.endsWith("d") : item.endsWith("h") && (period !== "4h" || item !== "1h"));
  const forward = forwardChoices.includes(preferredForward) ? preferredForward : forwardChoices[0]!;
  const [asOf, setAsOf] = useState("");
  const [revision, refresh] = useState(0);
  const [editor, setEditor] = useState<"create" | FactorDefinition>();
  const [historyPage, setHistoryPage] = useState<{ path: string | null; offset: number }>({ path: null, offset: 0 });

  // US Equity market-specific state (same layout, adapted data source)
  const [eqAccountId, setEqAccountId] = useState("");
  const [eqInstrumentId, setEqInstrumentId] = useState("");
  const [eqSelectedNames, setEqSelectedNames] = useState<string[]>([]);
  const [eqStartDate, setEqStartDate] = useState(() => new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10));
  const [eqEndDate, setEqEndDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [eqRosterId, setEqRosterId] = useState("");
  const [eqReferenceId, setEqReferenceId] = useState("");
  const [eqBenchmarkId, setEqBenchmarkId] = useState("");
  const [eqCryptoSource, setEqCryptoSource] = useState<"" | QuantSource>("");
  const [eqCryptoSymbol, setEqCryptoSymbol] = useState("");
  const [eqBusy, setEqBusy] = useState(false);
  const [eqError, setEqError] = useState("");
  const [eqEvidence, setEqEvidence] = useState<Record<string, unknown> | null>(null);

  const factorQuery = useQuantQuery<FactorCatalog>(!equity ? FACTORS + "/catalog?include_inactive=1" : null, revision, FACTOR_LISTS);
  const factorCatalog = factorQuery?.data;
  const marketQuery = useQuantQuery<QuantMarketCatalog>(!equity ? "/api/quant/market/catalog" + (source ? "?source=" + source : "") : null, revision, MARKET_LISTS);
  const market = marketQuery?.data;
  const pickedSymbol = market?.symbols.includes(symbol) ? symbol : market?.symbols[0];

  const eqAccountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(equity ? "/api/quant/accounts?market_type=US_EQUITY" : null, revision, ACCOUNT_LISTS);
  const eqCatalogQuery = useQuantQuery<QuantInstrumentCatalog>(equity ? "/api/quant/market/instruments?market_type=US_EQUITY" : null, revision, INSTRUMENTS_LIST);
  const eqFactorCatalog = useQuantQuery<{ market_type: string; periods: string[]; items: EquityFactorItem[] }>(
    equity ? "/api/quant/factors/equity/catalog" : null, revision, HISTORY_LISTS,
  );
  const eqAccounts = eqAccountsQuery?.data?.accounts ?? [];
  const eqInstruments = eqCatalogQuery?.data?.instruments ?? [];
  const eqResearchPool = eqCatalogQuery?.data?.research_pool;
  const eqAccount = eqAccounts.find((item) => String(item.id) === eqAccountId) ?? eqAccounts[0];
  const eqDefaultInst = eqInstruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && item.research_eligible === true && Boolean(item.baseline))
    ?? eqInstruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && Boolean(item.baseline))
    ?? eqInstruments[0];
  const eqInstrument = eqInstruments.find((item) => item.instrument_id === eqInstrumentId) ?? eqDefaultInst;
  const eqFactors = eqFactorCatalog?.data?.items ?? [];
  const eqActiveNames = eqSelectedNames.length ? eqSelectedNames : eqFactors.slice(0, 4).map((item) => item.name);
  const eqSeriesList: EquityEvidenceSeries[] = eqEvidence && Array.isArray(eqEvidence.series) ? eqEvidence.series as EquityEvidenceSeries[] : [];
  const eqBaseline = (eqEvidence?.baseline ?? null) as QuantEquityBaseline | null;

  function toggleEqFactor(name: string) {
    setEqSelectedNames((prev) => {
      const base = prev.length ? prev : eqActiveNames;
      return base.includes(name) ? base.filter((item) => item !== name) : [...base, name].slice(0, 20);
    });
  }

  async function queryEqEvidence() {
    if (!eqAccount || !eqInstrument || !eqActiveNames.length) return;
    setEqBusy(true); setEqError("");
    try {
      const startSec = Math.floor(Date.parse(eqStartDate + "T00:00:00Z") / 1_000) || Math.floor(Date.now() / 1_000) - 3 * 86400;
      const endSec = Math.floor(Date.parse(eqEndDate + "T23:59:59Z") / 1_000) || Math.floor(Date.now() / 1_000);
      const body: Record<string, unknown> = {
        account_id: eqAccount.id,
        instrument_id: eqInstrument.instrument_id,
        start: startSec,
        end: endSec,
        names: eqActiveNames,
      };
      if (eqRosterId) body.roster_id = eqRosterId;
      if (eqReferenceId) body.reference_instrument_id = eqReferenceId;
      if (eqBenchmarkId) body.benchmark_instrument_id = eqBenchmarkId;
      if (eqCryptoSource && eqCryptoSymbol.trim()) {
        body.crypto_reference_source = eqCryptoSource;
        body.crypto_reference_symbol = eqCryptoSymbol.trim().toUpperCase();
      }
      setEqEvidence(await api<Record<string, unknown>>("/api/quant/factors/equity/evidence", {
        method: "POST", body: JSON.stringify(body), timeoutMs: 40_000,
      }));
    } catch (failure) {
      setEqError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally { setEqBusy(false); }
  }

  const locale = intlLocale();
  const chinese = activeLocale().startsWith("zh");
  const labels = (value: string) => factorCatalog?.category_labels[value]?.[chinese ? "zh" : "en"] ?? value;
  const categories = equity
    ? [...new Set(eqFactors.map((f) => f.category || "equity"))].sort((a, b) => a.localeCompare(b, locale))
    : [...new Set(factorCatalog?.factors.map((factor) => factor.category))].sort((a, b) => labels(a).localeCompare(labels(b), locale));
  const needle = search.trim().toLocaleLowerCase(locale);
  const factors = factorCatalog?.factors.filter((factor) => (!category || category === factor.category) &&
    [factor.name, factor.display_name, factor.display_name_zh, factor.description].some((value) => value.toLocaleLowerCase(locale).includes(needle)));
  const eqFilteredFactors = eqFactors.filter((f) => (!category || (f.category || "equity") === category) &&
    (!needle || [f.name, f.display_name ?? "", f.display_name_zh ?? "", f.category ?? "", f.source ?? ""].some((v) => v.toLocaleLowerCase(locale).includes(needle))) &&
    (!onlyFavorites || favorites.includes(f.name)));
  const factorKey = (src: string, name: string) => src + ":" + name;
  const chosen = factors?.find((factor) => factorKey(factor.source, factor.name) === selection) ?? factors?.[0];
  const eqChosen = eqFilteredFactors.find((f) => f.name === selection) ?? eqFilteredFactors[0];
  const eqChosenSeries = eqChosen ? eqSeriesList.find((s) => s.name === eqChosen.name) : undefined;
  const eqChosenPoints = (eqChosenSeries?.items ?? []).filter((pt) => typeof pt.value === "number" && Number.isFinite(pt.value));
  const params = !equity && chosen && chosen.compute_type !== "news_snapshot" && market && pickedSymbol ? {
    name: chosen.name, source: market.source, symbol: pickedSymbol, period,
  } : null;
  const cutoff = asOf ? Math.floor(Date.parse(asOf) / 1_000) : 0;
  const historyPath = params ? FACTORS + "/history?" + new URLSearchParams({
    ...params, ...(cutoff > 0 ? { end_time: String(cutoff) } : {}),
  }) : null;
  const history = useQuantQuery<FactorHistory>(historyPath, revision, HISTORY_LISTS);
  const items = history?.data?.items;
  const pageSize = 20;
  const offset = historyPage.path === historyPath && (items?.length ?? 0) > historyPage.offset ? historyPage.offset : 0;
  const effectiveness = useQuantQuery<FactorEffectiveness>(params ? FACTORS + "/effectiveness?" +
    new URLSearchParams({ ...params, forward_period: forward }) : null, revision, HISTORY_LISTS);
  const effectivenessData = effectiveness?.data;
  const overview=useQuantQuery<{items:OverviewRow[]}>(!equity && market&&pickedSymbol?FACTORS+"/overview?"+new URLSearchParams({source:market.source,symbol:pickedSymbol,period,forward_period:forward}):null,revision,HISTORY_LISTS);
  const overviewRows=(overview?.data?.items??[]).filter(item=>(!category||item.category===category)&&
    (!needle||[item.name,item.display_name_zh,item.expression??"",item.description].some(value=>value.toLocaleLowerCase(locale).includes(needle)))&&
    (!enabledFilter||(enabledFilter==="enabled")===(item.is_active!==false))&&(!onlyFavorites||favorites.includes(item.name))&&(!onlyMine||["manual","custom"].includes(item.source)))
    .sort((a,b)=>sortBy==="name"?a.name.localeCompare(b.name):Math.abs(b[sortBy]??-0)-Math.abs(a[sortBy]??-0));
  const activeRowCount = equity ? eqFilteredFactors.length : overviewRows.length;
  const page=Math.min(listPage,Math.max(0,Math.ceil(activeRowCount/listPageSize)-1));

  const windows=useQuantQuery<EffectivenessWindows>(params?FACTORS+"/effectiveness-windows?"+new URLSearchParams(params):null,revision,HISTORY_LISTS);

  const errors = equity
    ? [eqAccountsQuery?.error, eqCatalogQuery?.error, eqFactorCatalog?.error, eqError].filter(Boolean)
    : [factorQuery?.error, marketQuery?.error, history?.error, effectiveness?.error].filter(Boolean);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const number = new Intl.NumberFormat(locale, { maximumSignificantDigits: 7 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const formatValue = (value: number | null) => value === null ? "—" : number.format(value);
  const time = (value: number) => dates.format(value * 1_000);

  const totalCatalog = equity ? eqFactors.length : (factorCatalog?.factors.length ?? 0);
  const activeCatalog = equity ? eqActiveNames.length : (factorCatalog?.factors.filter((f) => f.is_active !== false).length ?? 0);
  const customCatalog = equity ? (eqResearchPool?.baselines.length ?? 0) : (factorCatalog?.factors.filter((f) => f.custom_id !== undefined).length ?? 0);
  const highIcCount = equity ? eqSeriesList.filter((s) => (s.items ?? []).some((p) => typeof p.value === "number")).length : overviewRows.filter((r) => r.ic_mean != null && Math.abs(r.ic_mean) > 0.05).length;
  const avgIcir = (() => {
    if (equity) return eqSeriesList.length ? `${eqSeriesList.length}` : "—";
    const vals = overviewRows.map((r) => r.icir).filter((v): v is number => v != null && Number.isFinite(v));
    if (!vals.length) return "—";
    return (vals.reduce((s, v) => s + Math.abs(v), 0) / vals.length).toFixed(2);
  })();

  const defaultCatSlots = [
    { key: "technical", zh: "技术指标", en: "Technical", descZh: "趋势、动量、波动率与均线类因子", descEn: "Trend, momentum & volatility", tone: "cyan" as const },
    { key: "flow", zh: "资金流", en: "Order Flow", descZh: "主动买卖、成交额与资金流向", descEn: "Taker buy/sell & net flow", tone: "mint" as const },
    { key: "derivatives", zh: "衍生品", en: "Derivatives", descZh: "持仓量、资金费率与基差因子", descEn: "Open interest, funding & basis", tone: "violet" as const },
    { key: "microstructure", zh: "盘口微观结构", en: "Microstructure", descZh: "委托深度、买卖价差与订单不平衡", descEn: "Depth, spread & imbalance", tone: "cyan" as const },
    { key: "news", zh: "新闻情绪", en: "News Sentiment", descZh: "宏观舆情、事件热度与情绪得分", descEn: "Macro sentiment & news score", tone: "coral" as const },
    { key: "custom", zh: "自定义因子", en: "Custom", descZh: "基于表达式与 Python 构建的因子", descEn: "Expression & custom formulas", tone: "amber" as const },
  ];
  const categoryCards = categories.length > 0
    ? [
      { key: "", label: t("factor.all"), count: totalCatalog, desc: qtr("All registered factors", "全部已注册量化因子"), tone: "cyan" as const },
      ...categories.slice(0, 5).map((cat, idx) => ({
        key: cat,
        label: labels(cat),
        count: equity ? eqFactors.filter((f) => (f.category || "equity") === cat).length : (factorCatalog?.factors.filter((f) => f.category === cat).length ?? 0),
        desc: defaultCatSlots[(idx + 1) % defaultCatSlots.length]![chinese ? "descZh" : "descEn"],
        tone: defaultCatSlots[(idx + 1) % defaultCatSlots.length]!.tone,
      })),
    ]
    : defaultCatSlots.map((slot) => ({
      key: slot.key,
      label: qtr(slot.en, slot.zh),
      count: 0,
      desc: qtr(slot.descEn, slot.descZh),
      tone: slot.tone,
    }));

  const decayBars = windows?.data?.items ?? [];
  const histPoints = history?.data?.items.slice(0, 32).reverse() ?? [];

  return <section className="qx-page qx-page-fit">
    {/* Prototype Top Header with Inline Search + Quick Filter Chips + +新建因子 */}
    <header className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5">
      <div className="flex items-center gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/45 bg-raised text-accent-text">
          <Layers size={17} aria-hidden="true" />
        </span>
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-ink">{qtr("Factor Library", "因子库", "因子庫")}</h2>
            <span className="rounded-md border border-accent-border/40 bg-raised px-2 py-0.5 text-[11px] font-medium text-accent-text">
              {equity ? qtr("US Equity Baseline", "美股代币单基准") : qtr("Mainnet", "主网基准")}
            </span>
          </div>
          <p className="text-[11px] text-ink-secondary">{qtr("Explore, score, materialize & author quantitative factors.", "探索、评估与管理量化因子，构建多因子策略")}</p>
        </div>
      </div>

      <div className="min-w-56 flex-1 max-w-xl">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-w-44 flex-1 items-center gap-2 rounded-lg border border-hairline bg-control px-2.5 py-1 text-xs text-ink-secondary focus-within:border-accent">
            <Search size={14} aria-hidden="true" />
            <input type="search" name="factor-search" autoComplete="off" className="w-full bg-transparent text-xs text-ink outline-none placeholder:text-ink-tertiary"
              placeholder={qtr("Search factor name, keyword or formula...", "搜索因子名称、关键词或公式...")} value={search} onChange={(event) => { setSearch(event.target.value); setListPage(0); }} />
          </label>
          <div className="hidden items-center gap-1 text-[11px] text-ink-tertiary xl:flex">
            {(equity ? ["BASIS", "SESSION", "FLOW", "VOL", "MOM"] : ["RSI", "MACD", "CVD", "VOL", "BODY"]).map((chip) => (
              <button key={chip} type="button" onClick={() => { setSearch(search === chip ? "" : chip); setListPage(0); }}
                className={`rounded px-1.5 py-0.5 hover:bg-raised hover:text-accent-text ${search === chip ? "bg-raised text-accent-text" : "text-ink-secondary"}`}>{chip}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <QuantMarketToggle compact />
        {equity ? (
          <button type="button" onClick={() => void queryEqEvidence()} disabled={eqBusy || !eqAccount || !eqInstrument || !eqActiveNames.length}
            className="qx-pill-active inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium disabled:opacity-60">
            {eqBusy ? t("factor.loading") : qtr("Query Point-in-Time Evidence", "查询点时因子证据")}
          </button>
        ) : (
          <button type="button" onClick={() => setEditor("create")} className="qx-pill-active inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium">
            <Plus size={14} aria-hidden="true" />{t("factor.newExpression")}
          </button>
        )}
        <button type="button" onClick={() => setShowOps((v) => !v)} className={CONTROL + " !min-h-8 text-xs hover:bg-raised"}>
          {showOps ? qtr("Back to Factors", "返回因子列表") : qtr("Compute & Tools", "计算与高级工具")}
        </button>
        <button type="button" onClick={() => refresh((n) => n + 1)} className={CONTROL + " !min-h-8 inline-flex items-center gap-1 text-xs hover:bg-raised"}>
          <RotateCw size={13} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </header>

    {/* Compact 6 Glowing Colored Category Cards Row */}
    <div className="shrink-0 grid grid-cols-3 gap-2 lg:grid-cols-6">
      {categoryCards.map((card) => {
        const selected = category === card.key;
        return (
          <button
            key={card.key || "all"}
            type="button"
            aria-pressed={selected}
            onClick={() => { setCategory(selected ? "" : card.key); setListPage(0); }}
            className={`qx-kpi !py-2 !px-2.5 text-start transition hover:bg-raised ${selected ? "qx-card-glow ring-1 ring-accent" : ""}`}
            data-tone={card.tone}
          >
            <div className="flex items-center justify-between gap-1.5">
              <strong className="truncate text-xs font-semibold text-ink">{card.label}</strong>
              <span className="shrink-0 font-mono text-[11px] font-medium text-accent-text tabular-nums">{card.count}</span>
            </div>
            <span className="mt-0.5 block truncate text-[10px] text-ink-tertiary">{card.desc}</span>
          </button>
        );
      })}
    </div>

    {/* 5 Compact Metric Strip Cards */}
    <div className="shrink-0 grid grid-cols-2 gap-2 sm:grid-cols-5">
      <QuantKpiTile label={qtr("Total Factors", "因子总数")} value={(equity ? eqFactorCatalog : factorCatalog) ? totalCatalog : "—"} tone="cyan" />
      <QuantKpiTile label={equity ? qtr("Selected Evidence", "勾选计算因子") : qtr("Active Cache", "有效启用")} value={(equity ? eqFactorCatalog : factorCatalog) ? activeCatalog : "—"} tone="mint" />
      <QuantKpiTile label={equity ? qtr("Available Series", "有效点时序列") : qtr("High IC (|IC|>0.05)", "高 IC 因子")} value={equity ? (eqSeriesList.length ? highIcCount : "—") : (overviewRows.length ? highIcCount : "—")} tone="violet" />
      <QuantKpiTile label={equity ? qtr("Queried Series", "已查询序列") : qtr("Mean |ICIR|", "平均 |ICIR|")} value={avgIcir} tone="mint" />
      <QuantKpiTile label={equity ? qtr("Research Pool", "动态研究池基准") : qtr("Custom / Scope", "自定义 / 周期")} value={equity ? `${customCatalog} · ${eqInstrument?.venue_symbol ?? "—"}` : `${customCatalog} · ${period}`} tone="amber" />
    </div>

    {!equity && editor && <div className="shrink-0 max-h-72 overflow-auto"><FactorExpressionEditor key={editor === "create" ? "new" : editor.custom_id ?? "copy"} definition={editor === "create" ? undefined : editor}
      scope={market && pickedSymbol ? { source: market.source, symbol: pickedSymbol, period } : undefined}
      close={() => setEditor(undefined)} saved={() => { setEditor(undefined); refresh((n) => n + 1); }} /></div>}
    {[...new Set(errors)].map((error) => <p key={error} role="alert" className="shrink-0 break-words rounded-lg border border-danger/30 bg-card px-3 py-1.5 text-xs text-danger">{error}</p>)}

    {showOps ? (
      <div className="min-h-0 flex-1 space-y-3 overflow-auto">
        {equity ? (
          <div className="grid gap-3 lg:grid-cols-2">
            <FrozenRosterPanel accountId={eqAccount?.id} instruments={eqInstruments} researchPool={eqResearchPool} revision={revision} rosterId={eqRosterId} onSelect={setEqRosterId} />
            <section className="qx-card p-3.5 text-xs space-y-3">
              <h3 className="text-sm font-semibold text-ink">{qtr("Optional Topic References & Raw Evidence", "课题参考源与原始证据负载")}</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <TopicReferenceFields instruments={eqInstruments} current={eqInstrument}
                  referenceId={eqReferenceId} benchmarkId={eqBenchmarkId} cryptoSource={eqCryptoSource} cryptoSymbol={eqCryptoSymbol}
                  onReference={setEqReferenceId} onBenchmark={setEqBenchmarkId} onCryptoSource={setEqCryptoSource} onCryptoSymbol={setEqCryptoSymbol} />
              </div>
              {eqEvidence && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-inset p-2">{JSON.stringify(eqEvidence, null, 2)}</pre>}
            </section>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid gap-3 lg:grid-cols-2">
              <details className="qx-card p-3.5" open>
                <summary className="cursor-pointer text-sm font-medium text-ink">{t("factor.engineStatus")}</summary>
                <div className="pt-2"><FactorEngineStatus revision={revision} /></div>
              </details>
              {market && <FactorBatchPanel source={market.source} period={period} onSaved={() => refresh((n) => n + 1)} />}
            </div>
            {chosen?.compute_type === "news_snapshot" && <NewsFactorPublications key={chosen.name} name={chosen.name} revision={revision} time={time} value={formatValue} />}
            {chosen && chosen.compute_type !== "news_snapshot" && (
              <section className="qx-card p-3.5 space-y-3">
                <h3 className="text-sm font-semibold text-ink">{qtr("Advanced Materialization, Effectiveness Recompute & Raw History", "高级物化、重算有效性与历史明细")}</h3>
                {params && chosen.is_active !== false && (chosen.source === "builtin" || (chosen.compute_type === "expression" && chosen.name.length <= 80)) &&
                  <MaterializeFactor key={historyPath} selection={params} onSaved={() => refresh((n) => n + 1)} />}
                {params && chosen.is_active !== false && params.period !== "30m" && params.symbol.length <= 20 && params.name.length <= 80 &&
                  <RecomputeEffectiveness key={new URLSearchParams(params).toString()} selection={params} saved={() => refresh((n) => n + 1)} />}
                {params && <FactorSnapshots scope={params} revision={revision} time={time} value={formatValue} />}
                {params && <label className="flex w-fit flex-col gap-1 text-xs text-ink-secondary">{t("factor.historyCutoff")}
                  <input type="datetime-local" className={CONTROL} value={asOf} onChange={(event) => setAsOf(event.target.value)} />
                </label>}
                {history?.data && <div className="overflow-x-auto rounded-xl border border-hairline bg-card">
                  <table className="w-full text-start text-xs tabular-nums">
                    <thead className="border-y border-hairline text-ink-secondary"><tr>
                      {(["quant.time", "factor.recorded", "factor.availableAt", "factor.historical", "factor.availableAt", "factor.availability"] as const).map((label, index) =>
                        <th scope="col" key={index} className="whitespace-nowrap px-3 py-2 text-start font-medium">{t(label)}</th>)}
                    </tr></thead>
                    <tbody className="divide-y divide-hairline/60 text-ink">
                      {history.data.items.toReversed().slice(offset, offset + pageSize).map((item) => <tr key={item.timestamp}>
                        <th scope="row" className="whitespace-nowrap px-3 py-1.5 text-start font-normal">{time(item.timestamp)}</th>
                        <td className="whitespace-nowrap px-3 py-1.5">{formatValue(item.value)}</td>
                        <td className="whitespace-nowrap px-3 py-1.5">{item.observed_available_at === null ? "—" : time(item.observed_available_at)}</td>
                        <td className="whitespace-nowrap px-3 py-1.5">{formatValue(item.historical_value)}</td>
                        <td className="whitespace-nowrap px-3 py-1.5">{item.historical_available_at === null ? "—" : time(item.historical_available_at)}</td>
                        <td className="whitespace-nowrap px-3 py-1.5" translate="no">{item.availability_basis ?? "—"}</td>
                      </tr>)}
                      {history.data.items.length === 0 && <tr><td colSpan={6} className="px-4 py-3 text-ink-secondary">{t("factor.noHistory")}</td></tr>}
                    </tbody>
                  </table>
                  <QuantPagination
                    page={Math.floor(offset / pageSize)}
                    pageSize={pageSize}
                    total={history.data.items.length}
                    onPageChange={(next) => setHistoryPage({ path: historyPath, offset: next * pageSize })}
                  />
                </div>}
              </section>
            )}
          </div>
        )}
      </div>
    ) : (
    /* Prototype 2-Column Main Split: Left Paginated Factor Table | Right Scrollable Factor Detail & Charts */
    <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1.45fr)_clamp(320px,30cqw,480px)]">
      {/* Left: Factor List & Effectiveness Scoring Table */}
      <section className="qx-card flex min-h-0 min-w-0 flex-col overflow-hidden">
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2">
          <h3 className="text-xs font-semibold text-ink sm:text-sm">{qtr("Factor Catalog & Effectiveness Scoring", "因子列表与有效性评分")}</h3>
          {equity ? (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <select aria-label={t("quant.account")} className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={eqAccount?.id ?? ""} disabled={!eqAccount} onChange={(e) => setEqAccountId(e.target.value)}>
                {!eqAccount && <option value="">—</option>}
                {eqAccounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
              <select aria-label={t("quant.symbol")} className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={eqInstrument?.instrument_id ?? ""} disabled={!eqInstrument} onChange={(e) => setEqInstrumentId(e.target.value)}>
                {!eqInstrument && <option value="">—</option>}
                {eqInstruments.map((item) => <option key={item.instrument_id} value={item.instrument_id} translate="no">{item.venue_symbol} · {item.venue}{item.research_eligible ? " ★" : ""}</option>)}
              </select>
              <input type="date" aria-label="Start" className="min-h-7 rounded-md border border-hairline bg-control px-1.5 text-xs text-ink" value={eqStartDate} onChange={(e) => setEqStartDate(e.target.value)} />
              <input type="date" aria-label="End" className="min-h-7 rounded-md border border-hairline bg-control px-1.5 text-xs text-ink" value={eqEndDate} onChange={(e) => setEqEndDate(e.target.value)} />
              <label className="inline-flex items-center gap-1 text-ink-secondary"><input type="checkbox" checked={onlyFavorites} onChange={(e) => { setOnlyFavorites(e.target.checked); setListPage(0); }} />{t("factor.favoritesOnly")}</label>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <select aria-label={t("quant.venue")} className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={source ?? market?.source ?? ""} onChange={(e) => setSource(e.target.value as QuantSource)}>
                {!market && !source && <option value="">—</option>}
                {QUANT_SOURCES.map((item) => <option key={item} value={item} translate="no">{VENUE[item]}</option>)}
              </select>
              <select aria-label={t("quant.symbol")} className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={pickedSymbol ?? ""} onChange={(e) => setSymbol(e.target.value)} disabled={!pickedSymbol}>
                {!pickedSymbol && <option value="">—</option>}
                {market?.symbols.map((item) => <option key={item}>{item}</option>)}
              </select>
              <select aria-label={t("quant.period")} className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={period} onChange={(e) => setPeriod(e.target.value as QuantPeriod)}>
                {QUANT_PERIODS.map((item) => <option key={item}>{item}</option>)}
              </select>
              <select aria-label={t("factor.forward")} className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={forward} onChange={(e) => setForward(e.target.value as FactorForwardPeriod)}>
                {forwardChoices.map((item) => <option key={item}>{item}</option>)}
              </select>
              <select aria-label={t("factor.expressionDisabled")} className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={enabledFilter} onChange={(e) => { setEnabledFilter(e.target.value); setListPage(0); }}>
                <option value="">{t("factor.all")}</option><option value="enabled">{t("factor.enabledOnly")}</option><option value="disabled">{t("factor.expressionDisabled")}</option>
              </select>
              <label className="inline-flex items-center gap-1 text-ink-secondary"><input type="checkbox" checked={onlyMine} onChange={(e) => { setOnlyMine(e.target.checked); setListPage(0); }} />{t("factor.mineOnly")}</label>
              <label className="inline-flex items-center gap-1 text-ink-secondary"><input type="checkbox" checked={onlyFavorites} onChange={(e) => { setOnlyFavorites(e.target.checked); setListPage(0); }} />{t("factor.favoritesOnly")}</label>
            </div>
          )}
        </div>
        {!equity && overview?.error && <p className="shrink-0 px-3.5 py-1.5 text-xs text-danger">{overview.error}</p>}
        <div className="min-h-0 flex-1 overflow-auto">
          {equity ? (
            <table className="w-full text-start text-xs tabular-nums">
              <thead className="sticky top-0 z-[1] bg-panel text-ink-secondary">
                <tr>
                  <th className="px-2.5 py-2 text-center">✓</th>
                  <th className="px-2.5 py-2 text-start font-medium">{t("factor.definition")}</th>
                  <th className="px-2.5 py-2 text-start font-medium">{qtr("Category / Source", "分类 / 来源")}</th>
                  <th className="px-2.5 py-2 text-start font-medium">{qtr("Latest Value", "最新点时值")}</th>
                  <th className="px-2.5 py-2 text-start font-medium">{t("factor.samples")}</th>
                  <th className="px-2.5 py-2 text-start font-medium">{qtr("Status", "状态")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {eqFilteredFactors.length > 0 ? eqFilteredFactors.slice(page * listPageSize, (page + 1) * listPageSize).map((item) => {
                  const isSel = eqChosen?.name === item.name;
                  const checked = eqActiveNames.includes(item.name);
                  const ser = eqSeriesList.find((s) => s.name === item.name);
                  const pts = (ser?.items ?? []).filter((p) => typeof p.value === "number" && Number.isFinite(p.value));
                  const latest = pts.at(-1);
                  return (
                    <tr key={item.name} onClick={() => setSelection(item.name)}
                      className={`cursor-pointer transition hover:bg-raised/70 ${isSel ? "bg-raised shadow-[inset_3px_0_0_var(--color-accent)]" : ""}`}>
                      <td className="px-2.5 py-1.5 text-center">
                        <input type="checkbox" checked={checked} onClick={(e) => e.stopPropagation()} onChange={() => toggleEqFactor(item.name)} aria-label={item.name} />
                      </td>
                      <td className="px-2.5 py-1.5">
                        <span className="block font-medium text-ink">{(chinese ? item.display_name_zh : item.display_name) || item.display_name || item.name}</span>
                        <span className="block font-mono text-[10px] text-ink-tertiary" translate="no">{item.name}</span>
                      </td>
                      <td className="px-2.5 py-1.5 text-ink-secondary" translate="no">{item.category ?? "equity"}{item.source ? ` · ${item.source}` : ""}</td>
                      <td className="px-2.5 py-1.5 font-mono text-ink">{latest?.value != null ? latest.value.toFixed(6) : "—"}</td>
                      <td className="px-2.5 py-1.5 font-mono text-ink-secondary">{ser ? `${pts.length}/${ser.items?.length ?? 0}` : "—"}</td>
                      <td className="px-2.5 py-1.5">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${ser?.status === "unavailable" ? "bg-raised text-ink-tertiary" : "bg-success/15 text-success"}`}>
                          {ser?.status ?? qtr("Registered", "已注册")}
                        </span>
                      </td>
                    </tr>
                  );
                }) : (
                  <tr><td colSpan={6} className="p-6 text-center text-ink-tertiary">{!eqFactorCatalog ? t("factor.loading") : t("factor.empty")}</td></tr>
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-start text-xs tabular-nums">
              <thead className="sticky top-0 z-[1] bg-panel text-ink-secondary">
                <tr>
                  <th className="px-2 py-2 text-center">★</th>
                  {([["name", "factor.definition"], ["ic_mean", "factor.ic"], ["icir", "factor.icir"], ["win_rate", "factor.winRate"], ["value", "factor.recorded"], ["sample_count", "factor.samples"]] as const).map(([key, label]) => (
                    <th className="px-2 py-2 text-start font-medium" key={key}>
                      <button onClick={() => { setSortBy(key); setListPage(0); }} type="button" className="hover:text-ink">{t(label)}{sortBy === key ? " ↓" : ""}</button>
                    </th>
                  ))}
                  <th className="px-2 py-2 text-start font-medium">{qtr("Status", "状态")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {overviewRows.length > 0 ? overviewRows.slice(page * listPageSize, (page + 1) * listPageSize).map((item) => {
                  const key = factorKey(item.source, item.name);
                  const isSelected = chosen ? factorKey(chosen.source, chosen.name) === key : false;
                  return (
                    <tr key={key} onClick={() => setSelection(key)}
                      className={`cursor-pointer transition hover:bg-raised/70 ${isSelected ? "bg-raised shadow-[inset_3px_0_0_var(--color-accent)]" : ""}`}>
                      <td className="px-2 py-1.5 text-center">
                        <button type="button" aria-label={t("factor.favorite")} aria-pressed={favorites.includes(item.name)} onClick={(e) => {
                          e.stopPropagation();
                          const next = favorites.includes(item.name) ? favorites.filter((n) => n !== item.name) : [...favorites, item.name];
                          setFavorites(next); localStorage.setItem("quant.factor.favorites", JSON.stringify(next));
                        }}>{favorites.includes(item.name) ? "★" : "☆"}</button>
                      </td>
                      <td className="px-2 py-1.5">
                        <span className="block font-medium text-ink">{chinese ? item.display_name_zh : item.display_name}</span>
                        <span className="block text-[10px] text-ink-tertiary">{labels(item.category)} · <span translate="no">{item.name}</span></span>
                      </td>
                      <td className={`px-2 py-1.5 font-mono ${item.ic_mean != null ? (item.ic_mean >= 0 ? "text-success" : "text-danger") : "text-ink-tertiary"}`}>{formatValue(item.ic_mean ?? null)}</td>
                      <td className={`px-2 py-1.5 font-mono font-semibold ${item.icir != null ? (item.icir >= 0 ? "text-success" : "text-accent-text") : "text-ink-tertiary"}`}>{formatValue(item.icir ?? null)}</td>
                      <td className="px-2 py-1.5 font-mono text-ink">{item.win_rate == null ? "—" : percent.format(item.win_rate)}</td>
                      <td className="px-2 py-1.5 font-mono text-ink-secondary">{formatValue(item.value ?? null)}</td>
                      <td className="px-2 py-1.5 font-mono text-ink-secondary">{formatValue(item.sample_count ?? null)}</td>
                      <td className="px-2 py-1.5">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${item.is_active === false ? "bg-raised text-ink-tertiary" : "bg-success/15 text-success"}`}>
                          {item.is_active === false ? t("factor.expressionDisabled") : qtr("Active", "有效")}
                        </span>
                      </td>
                    </tr>
                  );
                }) : (
                  <tr><td colSpan={8} className="p-6 text-center text-ink-tertiary">{!factorQuery ? t("factor.loading") : t("factor.empty")}</td></tr>
                )}
              </tbody>
            </table>
          )}
        </div>
        <QuantPagination
          page={page}
          pageSize={listPageSize}
          total={activeRowCount}
          onPageChange={setListPage}
          onPageSizeChange={(next) => { setListPageSize(next); setListPage(0); }}
        />
      </section>

      {/* Right: Factor Detail & Visual Effectiveness Charts */}
      <aside className="qx-card flex min-h-0 min-w-0 flex-col overflow-hidden">
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-ink">
              {qtr("Factor Detail", "因子详情")} · {equity
                ? (eqChosen ? ((chinese ? eqChosen.display_name_zh : eqChosen.display_name) || eqChosen.name) : "—")
                : (chosen ? (chinese ? chosen.display_name_zh : chosen.display_name) : "—")}
            </h3>
            {equity
              ? (eqChosen && <p className="mt-0.5 text-[11px] text-ink-secondary">{eqChosen.category ?? "equity"} · {eqInstrument?.venue_symbol ?? "US_EQUITY"} · <span translate="no">{eqChosen.source ?? "canonical"}</span></p>)
              : (chosen && <p className="mt-0.5 text-[11px] text-ink-secondary">{labels(chosen.category)} · {period} · <span translate="no">{chosen.source}</span></p>)}
          </div>
          {(equity ? eqChosen : chosen) && (
            <span className="rounded border border-success/40 bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
              {equity ? (eqChosenSeries?.status ?? qtr("Registered", "已注册")) : (chosen!.is_active === false ? t("factor.expressionDisabled") : qtr("Verified", "已验证"))}
            </span>
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-2.5 overflow-auto p-3.5">
        {equity ? (
          eqChosen ? (
            <>
              <div className="rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-xs text-accent-text break-all" translate="no">
                {eqChosen.name}{eqChosen.unit ? ` (${eqChosen.unit})` : ""}{eqBaseline ? ` · ${eqBaseline.venue}:${eqBaseline.venue_symbol} v${eqBaseline.version}` : ""}
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <div className="rounded-xl border border-hairline bg-control p-2.5">
                  <p className="mb-1.5 text-[11px] font-medium text-ink-secondary">{qtr("Point-in-Time Coverage", "样本有效覆盖分布")}</p>
                  {eqSeriesList.length > 0 ? (
                    <div className="flex h-24 items-end justify-around gap-2 pt-2">
                      {eqSeriesList.slice(0, 5).map((s) => {
                        const total = s.items?.length ?? 0;
                        const valid = (s.items ?? []).filter((p) => typeof p.value === "number" && Number.isFinite(p.value)).length;
                        const pct = total > 0 ? Math.max(14, Math.round((valid / total) * 100)) : 14;
                        return (
                          <div key={s.name} className="flex flex-1 flex-col items-center gap-1">
                            <span className="font-mono text-[10px] text-ink-secondary">{valid}</span>
                            <div className="flex h-14 w-full items-end justify-center">
                              <div className="w-5 rounded-t" style={{ height: `${pct}%`, background: valid > 0 ? "var(--qx-mint)" : "var(--qx-coral)" }} />
                            </div>
                            <span className="truncate max-w-12 font-mono text-[9px] text-ink-tertiary">{s.name.slice(0, 6)}</span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="flex h-24 items-center justify-center text-center text-[11px] text-ink-tertiary">{qtr("Click Query Point-in-Time Evidence to compute", "点击「查询点时因子证据」后生成分布")}</p>
                  )}
                </div>

                <div className="rounded-xl border border-hairline bg-control p-2.5">
                  <p className="mb-1.5 text-[11px] font-medium text-ink-secondary">{qtr("Factor Value Series", "因子历史值趋势曲线")}</p>
                  {eqChosenPoints.length > 1 ? (() => {
                    const vals = eqChosenPoints.slice(-32).map((pt) => pt.value ?? 0);
                    const minV = Math.min(...vals);
                    const maxV = Math.max(...vals);
                    const span = maxV - minV || 1;
                    const pts = vals.map((v, idx) => `${(idx / (vals.length - 1)) * 180},${76 - ((v - minV) / span) * 66}`).join(" ");
                    return (
                      <svg viewBox="0 0 180 84" className="h-24 w-full">
                        <polyline fill="none" stroke="var(--qx-cyan)" strokeWidth="2" points={pts} />
                      </svg>
                    );
                  })() : (
                    <p className="flex h-24 items-center justify-center text-center text-[11px] text-ink-tertiary">{qtr("No point-in-time series yet", "暂无点时因子序列")}</p>
                  )}
                </div>
              </div>

              <dl className="grid grid-cols-4 gap-2 rounded-xl border border-hairline bg-control p-2 text-center text-xs tabular-nums">
                <div><dt className="text-[10px] text-ink-tertiary">{qtr("Points", "样本数")}</dt><dd className="font-semibold text-ink">{eqChosenSeries?.items?.length ?? "—"}</dd></div>
                <div><dt className="text-[10px] text-ink-tertiary">{qtr("Valid", "有效点")}</dt><dd className="font-semibold text-success">{eqChosenSeries ? eqChosenPoints.length : "—"}</dd></div>
                <div><dt className="text-[10px] text-ink-tertiary">{qtr("Latest", "最新值")}</dt><dd className="font-semibold text-ink">{eqChosenPoints.at(-1)?.value != null ? eqChosenPoints.at(-1)!.value!.toFixed(4) : "—"}</dd></div>
                <div><dt className="text-[10px] text-ink-tertiary">{qtr("Ref", "来源")}</dt><dd className="truncate font-semibold text-ink">{eqChosenSeries?.reference_kind ?? eqChosen.source ?? "—"}</dd></div>
              </dl>

              <div className="flex flex-wrap gap-2 pt-1">
                <a href={quantHref("strategy", undefined, marketScope)} className="qx-pill-active inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 text-xs font-medium sm:text-sm">
                  <FlaskConical size={14} aria-hidden="true" />{qtr("Send to Strategy Lab", "送入策略实验室")}
                </a>
              </div>
            </>
          ) : (
            <p className="py-10 text-center text-xs text-ink-tertiary">{qtr("Select a factor from the catalog table to inspect its point-in-time series.", "从左侧因子列表选择任意因子查看点时证据与历史序列。")}</p>
          )
        ) : chosen ? (
          <>
            <p className="text-xs leading-relaxed text-ink-secondary">{chinese ? chosen.description_zh || chosen.description : chosen.description}</p>
            {(chosen.expression || chosen.indicator_key) && (
              <div className="rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-xs text-accent-text break-all" translate="no">
                {chosen.expression ?? chosen.indicator_key}
              </div>
            )}

            {/* Side-by-Side Analytical SVG Charts matching v17_04_factor_library.png */}
            <div className="grid gap-2.5 sm:grid-cols-2">
              <div className="rounded-xl border border-hairline bg-control p-2.5">
                <p className="mb-1.5 text-[11px] font-medium text-ink-secondary">{qtr("IC Decay across Horizons", "IC 衰减分布 (多预测周期)")}</p>
                {decayBars.length > 0 ? (
                  <div className="flex h-24 items-end justify-around gap-2 pt-2">
                    {decayBars.map((w) => {
                      const mag = Math.min(100, Math.max(14, Math.abs(w.ic_mean ?? 0) * 420));
                      return (
                        <div key={w.forward_period} className="flex flex-1 flex-col items-center gap-1">
                          <span className="font-mono text-[10px] text-ink-secondary">{w.ic_mean != null ? w.ic_mean.toFixed(3) : "—"}</span>
                          <div className="flex h-14 w-full items-end justify-center">
                            <div className="w-5 rounded-t" style={{ height: `${mag}%`, background: (w.ic_mean ?? 0) >= 0 ? "var(--qx-mint)" : "var(--qx-coral)" }} />
                          </div>
                          <span className="font-mono text-[10px] text-ink-tertiary">{w.forward_period}</span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="flex h-24 items-center justify-center text-center text-[11px] text-ink-tertiary">{qtr("No horizon IC data yet", "暂无多周期 IC 统计")}</p>
                )}
              </div>

              <div className="rounded-xl border border-hairline bg-control p-2.5">
                <p className="mb-1.5 text-[11px] font-medium text-ink-secondary">{qtr("Factor Value Series", "因子历史值趋势曲线")}</p>
                {histPoints.length > 1 ? (() => {
                  const vals = histPoints.map((pt) => pt.value ?? 0);
                  const minV = Math.min(...vals);
                  const maxV = Math.max(...vals);
                  const span = maxV - minV || 1;
                  const pts = vals.map((v, idx) => `${(idx / (vals.length - 1)) * 180},${76 - ((v - minV) / span) * 66}`).join(" ");
                  return (
                    <svg viewBox="0 0 180 84" className="h-24 w-full">
                      <polyline fill="none" stroke="var(--qx-cyan)" strokeWidth="2" points={pts} />
                    </svg>
                  );
                })() : (
                  <p className="flex h-24 items-center justify-center text-center text-[11px] text-ink-tertiary">{qtr("No historical series yet", "暂无历史因子序列")}</p>
                )}
              </div>
            </div>

            {effectivenessData?.data && (
              <dl className="grid grid-cols-4 gap-2 rounded-xl border border-hairline bg-control p-2 text-center text-xs tabular-nums">
                <div><dt className="text-[10px] text-ink-tertiary">IC</dt><dd className="font-semibold text-ink">{formatValue(effectivenessData.data.ic_mean)}</dd></div>
                <div><dt className="text-[10px] text-ink-tertiary">ICIR</dt><dd className="font-semibold text-success">{formatValue(effectivenessData.data.icir)}</dd></div>
                <div><dt className="text-[10px] text-ink-tertiary">{t("factor.winRate")}</dt><dd className="font-semibold text-ink">{effectivenessData.data.win_rate == null ? "—" : percent.format(effectivenessData.data.win_rate)}</dd></div>
                <div><dt className="text-[10px] text-ink-tertiary">{t("factor.samples")}</dt><dd className="font-semibold text-ink">{formatValue(effectivenessData.data.sample_count)}</dd></div>
              </dl>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              {chosen.expression && chosen.compute_type === "expression" && (
                <button type="button" className={CONTROL} onClick={() => setEditor({ ...chosen, custom_id: undefined, name: "" })}>{t("factor.copyExpression")}</button>
              )}
              {chosen.custom_id !== undefined && chosen.source !== "builtin_expression" && (
                <button type="button" className={CONTROL} onClick={() => setEditor(chosen)}>{t("factor.editExpression")}</button>
              )}
              <a href={quantHref("strategy", undefined, marketScope)} className="qx-pill-active inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 text-xs font-medium sm:text-sm">
                <FlaskConical size={14} aria-hidden="true" />{qtr("Send to Strategy Lab", "送入策略实验室")}
              </a>
            </div>
          </>
        ) : (
          <p className="py-10 text-center text-xs text-ink-tertiary">{qtr("Select a factor from the catalog table to inspect its formula and IC charts.", "从左侧因子列表选择任意因子查看表达式、IC 衰减与历史序列。")}</p>
        )}
        </div>
      </aside>
    </div>
    )}
  </section>;
}

type EffectivenessReceipt =
  | { state: "RECORDED"; computed: number; changed: number }
  | { state: "UNAVAILABLE"; reason: string; detail?: string; available_bars?: number; required_bars?: number };

function RecomputeEffectiveness({ selection, saved }: {
  selection: { source: QuantSource; symbol: string; period: QuantPeriod; name: string };
  saved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<EffectivenessReceipt>();
  const [error, setError] = useState("");
  async function recompute() {
    setBusy(true);
    setError("");
    setReceipt(undefined);
    try {
      const data = await api<EffectivenessReceipt>(FACTORS + "/effectiveness-recompute", {
        method: "POST", body: JSON.stringify(selection), timeoutMs: 40_000,
      });
      setReceipt(data);
      if (data.state === "RECORDED") saved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }
  return <div className="space-y-2 text-sm">
    <button type="button" className={CONTROL + " hover:bg-raised"} disabled={busy} onClick={() => void recompute()}>
      {t(busy ? "factor.materializing" : "factor.recomputeEffectiveness")}
    </button>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {receipt?.state === "RECORDED" && <p role="status">{t("factor.metricsReceipt", { computed: receipt.computed, changed: receipt.changed })}</p>}
    {receipt?.state === "UNAVAILABLE" && <p role="status">
      {t("factor.metricsUnavailable", { reason: receipt.reason })}
      {receipt.available_bars !== undefined && receipt.required_bars !== undefined &&
        " " + t("factor.metricsBars", { available: receipt.available_bars, required: receipt.required_bars })}
      {receipt.detail && <span className="block break-words text-ink-secondary">{receipt.detail}</span>}
    </p>}
  </div>;
}

function NewsFactorPublications({ name, revision, time, value }: {
  name: string;
  revision: number;
  time: (at: number) => string;
  value: (amount: number | null) => string;
}) {
  const [asOf, setAsOf] = useState("");
  const cutoff = asOf ? Math.floor(Date.parse(asOf) / 1_000) : 0;
  const params = new URLSearchParams({ name, ...(cutoff > 0 ? { end_time: String(cutoff) } : {}) });
  const result = useQuantQuery<NewsFactorHistory>(FACTORS + "/news-history?" + params, revision, HISTORY_LISTS);
  const data = result?.data;
  const current = data?.current;
  return <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
    <h3 className="font-semibold text-ink">{t("factor.newsHistory")}</h3>
    <label className="flex w-fit flex-col gap-1 text-xs text-ink-secondary">{t("factor.historyCutoff")}
      <input type="datetime-local" className={CONTROL} value={asOf} onChange={(event) => setAsOf(event.target.value)} />
    </label>
    {!result && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
    {result?.error && <p role="alert" className="text-sm text-danger">{result.error}</p>}
    {data && current && <div className="grid gap-1 text-sm">
      <p>{t(current.state === "FRESH" ? "factor.newsFresh" : current.reason === "TTL_EXPIRED"
        ? "factor.newsExpired" : "factor.newsUpdated", { value: value(current.value) })}</p>
      <p className="text-ink-secondary">{t("factor.newsCutoff", { date: time(data.cutoff) })}</p>
    </div>}
    {data?.items.length === 0 && <p className="text-sm text-ink-secondary">{t("factor.noHistory")}</p>}
    {data && data.items.length > 0 && <div className="overflow-x-auto">
      <table className="w-full text-start text-sm tabular-nums">
        <thead className="border-y border-hairline text-ink-secondary"><tr>
          {(["factor.availableAt", "factor.recorded", "factor.newsExpiresAt", "factor.newsEvidence"] as const).map((key) =>
            <th scope="col" key={key} className="whitespace-nowrap px-2 py-1 text-start font-medium">{t(key)}</th>)}
        </tr></thead>
        <tbody className="divide-y divide-hairline">{data.items.map((item) => <tr key={item.id}>
          <th scope="row" className="whitespace-nowrap px-2 py-1 text-start font-normal">{time(item.available_at)}</th>
          <td className="px-2 py-1">{value(item.value)}</td>
          <td className="whitespace-nowrap px-2 py-1">{time(item.expires_at)}</td>
          <td className="px-2 py-1"><details>
            <summary className="cursor-pointer font-mono" translate="no">{item.digest_id}</summary>
            <dl className="mt-1 space-y-1 text-xs">
              <div><dt>{t("factor.snapshotHash")}</dt><dd className="break-all font-mono" translate="no">{item.evidence_hash}</dd></div>
              <div><dt>{t("factor.definitionHash")}</dt><dd className="break-all font-mono" translate="no">{item.definition_hash}</dd></div>
            </dl>
          </details></td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>;
}

function FactorSnapshots({ scope, revision, time, value }: {
  scope: { source: QuantSource; symbol: string; period: QuantPeriod };
  revision: number;
  time: (timestamp: number) => string;
  value: (amount: number | null) => string;
}) {
  const [open, setOpen] = useState(false);
  const [account, setAccount] = useState("");
  const [selected, setSelected] = useState("");

  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(open ? "/api/quant/accounts" : null, revision, ACCOUNT_LISTS);
  const choices = accounts?.data?.accounts ?? [];
  const active = choices.find((entry) => String(entry.id) === account) ?? choices[0];
  const params = active ? new URLSearchParams({ source: scope.source, symbol: scope.symbol, period: scope.period, account_id: String(active.id) }) : null;
  const snapshots = useQuantQuery<SavedFactorSnapshots>(params ? FACTORS + "/snapshots?" + params : null, revision, HISTORY_LISTS);
  const items = snapshots?.data?.items ?? [];
  const snapshot = items.find((item) => item.id === selected) ?? items[0];
  const pending = open && (!accounts || (Boolean(params) && !snapshots));
  const error = accounts?.error ?? snapshots?.error;

  return <details className="rounded-xl border border-hairline bg-card p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer rounded text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-focus">{t("factor.savedSnapshots")}</summary>
    {open && <div className="mt-3 space-y-3">
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {pending && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
      <div className="flex flex-wrap gap-3">
        {choices.length > 0 && <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.account")}
          <select className={CONTROL} value={String(active?.id ?? "")} onChange={(event) => { setAccount(event.target.value); setSelected(""); }}>
            {choices.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
        </label>}
        {snapshot && <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.snapshot")}
          <select className={CONTROL} value={snapshot.id} onChange={(event) => setSelected(event.target.value)}>
            {items.map((entry) => <option key={entry.id} value={entry.id}>{time(entry.bar_closed_at)}</option>)}
          </select>
        </label>}
      </div>
      {!pending && !error && !snapshot && <p className="text-sm text-ink-secondary">{t(choices.length ? "factor.noSnapshots" : "quant.noAccounts")}</p>}
      {snapshot && <>
        <dl className="grid gap-2 text-xs text-ink-secondary sm:grid-cols-2">
          <div><dt>{t("quant.cutoff")}</dt><dd>{time(snapshot.asof_at)}</dd></div>
          <div><dt>{t("factor.availableAt")}</dt><dd>{time(snapshot.available_at)}</dd></div>
          <div><dt>{t("factor.snapshotQuality")}</dt><dd translate="no">{snapshot.evidence.quality}</dd></div>
          <div><dt>{t("factor.snapshotHash")}</dt><dd className="break-all font-mono" translate="no">{snapshot.value_hash}</dd></div>
        </dl>
        <ul className="divide-y divide-hairline text-sm text-ink">
          {snapshot.evidence.factors.map((entry) => <li className="flex flex-wrap justify-between gap-2 py-2" key={entry.name + ":" + entry.period}>
            <span translate="no">{entry.name} · {entry.period}</span><span className="tabular-nums">{value(entry.value)} {entry.unit}</span>
          </li>)}
          {snapshot.evidence.missing.map((entry) => <li className="flex flex-wrap justify-between gap-2 py-2 text-warning" key={entry.name + ":" + entry.period}>
            <span translate="no">{entry.name} · {entry.period}</span><span className="break-all" translate="no">{entry.reason}</span>
          </li>)}
        </ul>
      </>}
    </div>}
  </details>;
}

function MaterializeFactor({ selection, onSaved }: {
  selection: { name: string; source: QuantSource; symbol: string; period: QuantPeriod };
  onSaved: () => void;
}) {
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<FactorMaterializationReceipt>();

  async function materialize() {
    const startAt = Math.floor(Date.parse(start) / 1000);
    const endAt = Math.floor(Date.parse(end) / 1000);
    setReceipt(undefined);
    if (!(0 < startAt && startAt < endAt && endAt * 1000 <= Date.now())) {
      setError(t("factor.materializeWindow"));
      return;
    }
    setBusy(true);
    setError("");
    const { name, ...scope } = selection;
    try {
      const result = await api<FactorMaterializationReceipt>(FACTORS + "/materialize", {
        method: "POST", body: JSON.stringify({ ...scope, names: [name], start: startAt, end: endAt }), timeoutMs: 40_000,
      });
      setReceipt(result);
      onSaved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("factor.materializeError"));
    } finally {
      setBusy(false);
    }
  }

  return <details className="rounded-xl border border-hairline bg-card p-4">
    <summary className="cursor-pointer rounded text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-focus">{t("factor.materialize")}</summary>
    <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={(event) => { event.preventDefault(); if (!busy) void materialize(); }}>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("factor.materializeStart")}
        <input name="start" type="datetime-local" required className={CONTROL} value={start} disabled={busy} onChange={(event) => setStart(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("factor.materializeEnd")}
        <input name="end" type="datetime-local" required className={CONTROL} value={end} disabled={busy} onChange={(event) => setEnd(event.target.value)} />
      </label>
      <button type="submit" disabled={busy} className={CONTROL + " hover:bg-raised"}>{t(busy ? "factor.materializing" : "factor.materializeAction")}</button>
    </form>
    {receipt && <p role="status" className="mt-2 text-sm text-ink-secondary">{t("factor.materializeReceipt", { computed: receipt.computed_rows, changed: receipt.changed_rows })}</p>}
    {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
  </details>;
}
