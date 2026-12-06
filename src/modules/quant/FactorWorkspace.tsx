
import { useState } from "react";
import { RotateCw, Layers, Plus } from "lucide-react";
import { QUANT_PERIODS, QUANT_SOURCES, type QuantAccount, type QuantMarketCatalog, type QuantPeriod, type QuantSource } from "../../../shared/quant-market";
import { FACTOR_FORWARD_PERIODS, type FactorCatalog, type FactorDefinition, type FactorEffectiveness, type FactorForwardPeriod,
  type FactorHistory, type FactorMaterializationReceipt, type NewsFactorHistory, type SavedFactorSnapshots } from "../../../shared/quant-factors";
import { activeLocale, intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { FactorExpressionEditor } from "./FactorExpressionEditor";
import { QuantKpiTile, QuantPageBanner, qtr } from "./quant-ui";

const FACTORS = "/api/quant/factors";
const VENUE: Record<QuantSource, string> = { binance: "Binance", hyperliquid: "Hyperliquid" };
const FACTOR_LISTS = ["factors"] as const;
const MARKET_LISTS = ["symbols"] as const;
const HISTORY_LISTS = ["items"] as const;
const ACCOUNT_LISTS = ["accounts"] as const;
const NO_LISTS = [] as const;
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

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
  const [search, setSearch] = useState("");
  const [enabledFilter,setEnabledFilter]=useState("");
  const [sortBy,setSortBy]=useState<"name"|"ic_mean"|"icir"|"win_rate"|"sample_count"|"ic_trend"|"value"|"decay_half_life">("icir");
  const [listPage,setListPage]=useState(0);
  const [onlyFavorites,setOnlyFavorites]=useState(false);
  const [onlyMine,setOnlyMine]=useState(false);
  const [favorites,setFavorites]=useState<string[]>(()=>{try{return JSON.parse(localStorage.getItem("quant.factor.favorites")??"[]") as string[];}catch{return [];}});

  const [showStatus,setShowStatus]=useState(false);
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

  const factorQuery = useQuantQuery<FactorCatalog>(FACTORS + "/catalog?include_inactive=1", revision, FACTOR_LISTS);
  const factorCatalog = factorQuery?.data;
  const marketQuery = useQuantQuery<QuantMarketCatalog>("/api/quant/market/catalog" + (source ? "?source=" + source : ""), revision, MARKET_LISTS);
  const market = marketQuery?.data;
  const pickedSymbol = market?.symbols.includes(symbol) ? symbol : market?.symbols[0];
  const locale = intlLocale();
  const chinese = activeLocale().startsWith("zh");
  const labels = (value: string) => factorCatalog?.category_labels[value]?.[chinese ? "zh" : "en"] ?? value;
  const categories = [...new Set(factorCatalog?.factors.map((factor) => factor.category))].sort((a, b) => labels(a).localeCompare(labels(b), locale));
  const needle = search.trim().toLocaleLowerCase(locale);
  const factors = factorCatalog?.factors.filter((factor) => (!category || category === factor.category) &&
    [factor.name, factor.display_name, factor.display_name_zh, factor.description].some((value) => value.toLocaleLowerCase(locale).includes(needle)));
  const factorKey = (source: string, name: string) => source + ":" + name;
  const chosen = factors?.find((factor) => factorKey(factor.source, factor.name) === selection) ?? factors?.[0];
  const params = chosen && chosen.compute_type !== "news_snapshot" && market && pickedSymbol ? {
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
  const overview=useQuantQuery<{items:OverviewRow[]}>(market&&pickedSymbol?FACTORS+"/overview?"+new URLSearchParams({source:market.source,symbol:pickedSymbol,period,forward_period:forward}):null,revision,HISTORY_LISTS);
  const overviewRows=(overview?.data?.items??[]).filter(item=>(!category||item.category===category)&&
    (!needle||[item.name,item.display_name_zh,item.expression??"",item.description].some(value=>value.toLocaleLowerCase(locale).includes(needle)))&&
    (!enabledFilter||(enabledFilter==="enabled")===(item.is_active!==false))&&(!onlyFavorites||favorites.includes(item.name))&&(!onlyMine||["manual","custom"].includes(item.source)))
    .sort((a,b)=>sortBy==="name"?a.name.localeCompare(b.name):Math.abs(b[sortBy]??-0)-Math.abs(a[sortBy]??-0));
  const page=Math.min(listPage,Math.max(0,Math.ceil(overviewRows.length/15)-1));

  const windows=useQuantQuery<EffectivenessWindows>(params?FACTORS+"/effectiveness-windows?"+new URLSearchParams(params):null,revision,HISTORY_LISTS);

  const errors = [factorQuery?.error, marketQuery?.error, history?.error, effectiveness?.error].filter(Boolean);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const number = new Intl.NumberFormat(locale, { maximumSignificantDigits: 7 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const formatValue = (value: number | null) => value === null ? "—" : number.format(value);
  const time = (value: number) => dates.format(value * 1_000);

  const totalCatalog = factorCatalog?.factors.length ?? 0;
  const activeCatalog = factorCatalog?.factors.filter((f) => f.is_active !== false).length ?? 0;
  const customCatalog = factorCatalog?.factors.filter((f) => f.custom_id !== undefined).length ?? 0;
  const categoryTones = ["cyan", "mint", "violet", "cyan", "amber", "coral"] as const;

  return <section className="mx-auto max-w-7xl space-y-4">
    <QuantPageBanner
      icon={<Layers size={20} aria-hidden="true" />}
      title={qtr("Factor Library", "因子库", "因子庫")}
      badge={qtr("Canonical Mainnet", "主网基准")}
      subtitle={qtr("Explore, score, materialize, and author quantitative factors across technical, flow, derivative, and microstructure categories.", "探索、评估与管理量化因子，覆盖技术指标、资金流、衍生品、微观结构与自定义表达式。")}
      actions={
        <>
          <button type="button" onClick={() => setEditor("create")} className="qx-pill-active inline-flex min-h-10 items-center gap-1.5 rounded-lg border px-3.5 text-sm font-medium">
            <Plus size={15} aria-hidden="true" />{t("factor.newExpression")}
          </button>
          <button type="button" onClick={() => refresh((n) => n + 1)} className={CONTROL + " inline-flex items-center gap-2 hover:bg-raised"}>
            <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
          </button>
        </>
      }
    />

    {factorCatalog && categories.length > 0 && (
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
        <button
          type="button"
          aria-pressed={category === ""}
          onClick={() => { setCategory(""); setListPage(0); }}
          className={`qx-kpi text-start transition hover:bg-raised ${category === "" ? "qx-card-glow ring-1 ring-accent" : ""}`}
          data-tone="cyan"
        >
          <span className="block text-sm font-semibold text-ink">{t("factor.all")}</span>
          <span className="mt-1 block text-xs text-accent-text tabular-nums">{totalCatalog} {qtr("factors", "个因子")}</span>
        </button>
        {categories.slice(0, 5).map((cat, idx) => {
          const catCount = factorCatalog.factors.filter((f) => f.category === cat).length;
          const selected = category === cat;
          return (
            <button
              key={cat}
              type="button"
              aria-pressed={selected}
              onClick={() => { setCategory(selected ? "" : cat); setListPage(0); }}
              className={`qx-kpi text-start transition hover:bg-raised ${selected ? "qx-card-glow ring-1 ring-accent" : ""}`}
              data-tone={categoryTones[(idx + 1) % categoryTones.length]}
            >
              <span className="block truncate text-sm font-semibold text-ink">{labels(cat)}</span>
              <span className="mt-1 block text-xs text-ink-secondary tabular-nums">{catCount} {qtr("factors", "个因子")}</span>
            </button>
          );
        })}
      </div>
    )}

    {factorCatalog && (
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        <QuantKpiTile label={qtr("Total Factors", "因子总数")} value={totalCatalog} tone="cyan" />
        <QuantKpiTile label={qtr("Enabled", "有效启用")} value={activeCatalog} tone="mint" />
        <QuantKpiTile label={qtr("Custom Expressions", "自定义因子")} value={customCatalog} tone="amber" />
        <QuantKpiTile label={qtr("Matched", "当前筛选")} value={factors?.length ?? 0} tone="violet" />
        <QuantKpiTile label={qtr("Period / Forward", "周期 / 预测")} value={`${period} → ${forward}`} tone="cyan" />
      </div>
    )}

    <details className="qx-card p-4" onToggle={event => setShowStatus(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("factor.engineStatus")}</summary>
      {showStatus && <FactorEngineStatus revision={revision} />}
    </details>
    {editor && <FactorExpressionEditor key={editor === "create" ? "new" : editor.custom_id??"copy"} definition={editor === "create" ? undefined : editor}
      scope={market && pickedSymbol ? { source: market.source, symbol: pickedSymbol, period } : undefined}
      close={() => setEditor(undefined)} saved={() => { setEditor(undefined); refresh((n) => n + 1); }} />}
    {[...new Set(errors)].map((error) => <p key={error} role="alert" className="break-words rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">{error}</p>)}
    {!factorQuery && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
    {factorCatalog && <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("factor.search")}
        <input type="search" name="factor-search" autoComplete="off" className={CONTROL} value={search} onChange={(event) => setSearch(event.target.value)} />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("factor.category")}
        <select className={CONTROL} value={category} onChange={(event) => setCategory(event.target.value)}>
          <option value="">{t("factor.all")}</option>
          {categories.map((item) => <option key={item} value={item}>{labels(item)}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("factor.definition")}
        <select className={CONTROL} value={chosen ? factorKey(chosen.source, chosen.name) : ""} disabled={!chosen} onChange={(event) => setSelection(event.target.value)}>
          {!chosen && <option value="">—</option>}
          {factors?.map((factor) => <option key={factorKey(factor.source, factor.name)} value={factorKey(factor.source, factor.name)}>
            {chinese ? factor.display_name_zh : factor.display_name}{factor.is_active === false ? " · " + t("factor.expressionDisabled") : ""}
          </option>)}
        </select>
      </label>
    </div>}
    {market&&pickedSymbol&&<section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
      <div className="flex flex-wrap items-center gap-2"><h3 className="font-medium">{t("factor.overviewTable")}</h3>
        <select aria-label={t("factor.expressionDisabled")} className={CONTROL} value={enabledFilter} onChange={e=>{setEnabledFilter(e.target.value);setListPage(0);}}>
          <option value="">{t("factor.all")}</option><option value="enabled">{t("factor.enabledOnly")}</option><option value="disabled">{t("factor.expressionDisabled")}</option>
        </select>
        <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={onlyMine} onChange={e=>{setOnlyMine(e.target.checked);setListPage(0);}}/>{t("factor.mineOnly")}</label>
        <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={onlyFavorites} onChange={e=>{setOnlyFavorites(e.target.checked);setListPage(0);}}/>{t("factor.favoritesOnly")}</label>
      </div>
      {overview?.error&&<p className="text-sm text-danger">{overview.error}</p>}
      <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
        <thead><tr><th className="p-2">★</th>{([["name","factor.definition"],["value","factor.recorded"],["ic_mean","factor.ic"],["icir","factor.icir"],["win_rate","factor.winRate"],["decay_half_life","factor.decayHours"],["ic_trend","factor.icTrend"],["sample_count","factor.samples"]] as const).map(([key,label])=><th className="p-2 text-start" key={key}><button onClick={()=>{setSortBy(key);setListPage(0);}} type="button">{t(label)}{sortBy===key?" ↓":""}</button></th>)}<th>{t("quant.time")}</th></tr></thead>
        <tbody className="divide-y divide-hairline">{overviewRows.slice(page*15,(page+1)*15).map(item=><tr key={factorKey(item.source,item.name)}>
          <td className="p-2"><button type="button" aria-label={t("factor.favorite")} aria-pressed={favorites.includes(item.name)} onClick={()=>{const next=favorites.includes(item.name)?favorites.filter(name=>name!==item.name):[...favorites,item.name];setFavorites(next);localStorage.setItem("quant.factor.favorites",JSON.stringify(next));}}>{favorites.includes(item.name)?"★":"☆"}</button></td>
          <td className="p-2"><button className="text-start hover:underline" type="button" onClick={()=>setSelection(factorKey(item.source,item.name))}>{chinese?item.display_name_zh:item.display_name}</button><p className="text-xs text-ink-secondary">{labels(item.category)} · {item.is_active===false?t("factor.expressionDisabled"):t("factor.enabledOnly")}</p></td>
          {[formatValue(item.value??null),formatValue(item.ic_mean??null),formatValue(item.icir??null),item.win_rate==null?"—":percent.format(item.win_rate),item.decay_half_life===-1?t("factor.noDecay"):formatValue(item.decay_half_life??null),formatValue(item.ic_trend??null),formatValue(item.sample_count??null),item.calc_date??"—"].map((value,i)=><td key={i} className="p-2 whitespace-nowrap">{value}</td>)}
        </tr>)}</tbody>
      </table></div>
      <div className="flex items-center gap-2 text-sm"><button type="button" className={CONTROL} disabled={page===0} onClick={()=>setListPage(page-1)}>{t("factor.newer")}</button><span>{page+1} / {Math.max(1,Math.ceil(overviewRows.length/15))}</span><button type="button" className={CONTROL} disabled={(page+1)*15>=overviewRows.length} onClick={()=>setListPage(page+1)}>{t("factor.older")}</button></div>
    </section>}
    {market&&<FactorBatchPanel source={market.source} period={period} onSaved={()=>refresh(n=>n+1)}/>}
    {factorCatalog && !chosen && <p className="text-sm text-ink-secondary">{t("factor.empty")}</p>}
    {chosen && <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="break-words font-semibold text-ink">{chinese ? chosen.display_name_zh : chosen.display_name}</h3>
        {chosen.expression&&chosen.compute_type==="expression"&&<button type="button" className={CONTROL} onClick={()=>setEditor({...chosen,custom_id:undefined,name:""})}>{t("factor.copyExpression")}</button>}
        {chosen.custom_id !== undefined && chosen.source !== "builtin_expression" &&
          <button type="button" className={CONTROL + " hover:bg-raised"} onClick={() => setEditor(chosen)}>{t("factor.editExpression")}</button>}
      </div>
      <p className="break-words text-sm text-ink-secondary">{chinese ? chosen.description_zh || chosen.description : chosen.description}</p>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div><dt className="text-xs text-ink-secondary">{t("factor.category")}</dt><dd>{labels(chosen.category)}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("factor.origin")}</dt><dd translate="no">{chosen.source}</dd></div>
        {chosen.unit && <div><dt className="text-xs text-ink-secondary">{t("factor.unit")}</dt><dd>{chosen.unit}</dd></div>}
        {chosen.value_range && <div><dt className="text-xs text-ink-secondary">{t("factor.range")}</dt><dd>{chosen.value_range}</dd></div>}
        {(chosen.expression || chosen.indicator_key) && <div className="sm:col-span-2">
          <dt className="text-xs text-ink-secondary">{t("factor.expression")}</dt><dd className="break-words font-mono" translate="no">{chosen.expression ?? chosen.indicator_key}</dd>
        </div>}
        {chosen.algorithm_version && <div><dt className="text-xs text-ink-secondary">{t("factor.version")}</dt><dd translate="no">{chosen.algorithm_version}</dd></div>}
      </dl>
    </section>}
    {chosen?.compute_type === "news_snapshot" && <NewsFactorPublications key={chosen.name} name={chosen.name} revision={revision}
      time={time} value={formatValue} />}
    {chosen && chosen.compute_type !== "news_snapshot" && <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.venue")}
          <select className={CONTROL} value={source ?? market?.source ?? ""} onChange={(event) => setSource(event.target.value as QuantSource)}>
            {!market && !source && <option value="">—</option>}
            {QUANT_SOURCES.map((item) => <option key={item} value={item} translate="no">{VENUE[item]}</option>)}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.symbol")}
          <select className={CONTROL} value={pickedSymbol ?? ""} onChange={(event) => setSymbol(event.target.value)} disabled={!pickedSymbol}>
            {!pickedSymbol && <option value="">—</option>}
            {market?.symbols.map((item) => <option key={item}>{item}</option>)}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.period")}
          <select className={CONTROL} value={period} onChange={(event) => setPeriod(event.target.value as QuantPeriod)}>
            {QUANT_PERIODS.map((item) => <option key={item}>{item}</option>)}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("factor.forward")}
          <select className={CONTROL} value={forward} onChange={(event) => setForward(event.target.value as FactorForwardPeriod)}>
            {forwardChoices.map((item) => <option key={item}>{item}</option>)}
          </select>
        </label>
      </div>
      {params && chosen.is_active !== false && (chosen.source === "builtin" || (chosen.compute_type === "expression" && chosen.name.length <= 80)) &&
        <MaterializeFactor key={historyPath} selection={params} onSaved={() => refresh((n) => n + 1)} />}
      {params && <FactorSnapshots scope={params} revision={revision} time={time} value={formatValue} />}
      {(params && (!history || !effectiveness)) && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
      {effectivenessData && <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
        <h3 className="font-semibold text-ink">{t("factor.effectiveness")}</h3>
        {params && chosen.is_active !== false && params.period !== "30m" && params.symbol.length <= 20 && params.name.length <= 80 &&
          <RecomputeEffectiveness key={new URLSearchParams(params).toString()} selection={params} saved={() => refresh((n) => n + 1)} />}
        {effectivenessData.data ? (() => {
          const measurement = effectivenessData.data;
          if (!measurement) return null;
          const values = [
            [t("factor.ic"), formatValue(measurement.ic_mean)],
            [t("factor.icir"), formatValue(measurement.icir)],
            [t("factor.winRate"), measurement.win_rate === null ? "—" : percent.format(measurement.win_rate)],
            [t("factor.samples"), formatValue(measurement.sample_count)],
          ];
          return <>
            <p className="text-xs text-ink-secondary">{t("factor.asOf", { date: measurement.calc_date, bars: measurement.lookback_days })}</p>
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">{values.map(([name, value]) =>
              <div key={name}><dt className="text-xs text-ink-secondary">{name}</dt><dd className="font-medium tabular-nums">{value}</dd></div>)}</dl>
            {effectivenessData.items.length > 1 && <details>
              <summary className="cursor-pointer text-sm font-medium text-ink">{t("factor.effectivenessHistory")}</summary>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-start text-sm tabular-nums">
                  <thead><tr>{(["quant.time", "factor.ic", "factor.icir", "factor.samples"] as const).map((label) =>
                    <th key={label} scope="col" className="px-2 py-1 text-start text-ink-secondary">{t(label)}</th>)}</tr></thead>
                  <tbody className="divide-y divide-hairline">{effectivenessData.items.map((item) => <tr key={item.calc_date}>
                    <th scope="row" className="whitespace-nowrap px-2 py-1 text-start font-normal">{item.calc_date}</th>
                    {[item.ic_mean, item.icir, item.sample_count].map((amount, index) =>
                      <td key={index} className="px-2 py-1">{formatValue(amount)}</td>)}
                  </tr>)}</tbody>
                </table>
              </div>
            </details>}
          </>;
        })() : <p className="text-sm text-ink-secondary">{t("factor.noEffectiveness")}</p>}
      </section>}
      {windows?.error&&<p role="alert" className="text-sm text-danger">{windows.error}</p>}
      {windows?.data&&<section className="rounded-xl border border-hairline bg-card p-4 space-y-2">
        <h3 className="font-semibold">{t("factor.forwardComparison")}</h3>
        <p className="text-xs text-ink-secondary">{t("strategy.factorScoresHelp")}</p>
        <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead><tr>{(["factor.forward","quant.time","factor.ic","factor.icir","factor.winRate","factor.samples","factor.decayHours"] as const).map(key=><th className="p-2 text-start" key={key}>{t(key)}</th>)}</tr></thead>
          <tbody className="divide-y divide-hairline">{windows.data.items.map(item=><tr key={item.forward_period}>
            {[item.forward_period,item.calc_date,formatValue(item.ic_mean),formatValue(item.icir),item.win_rate==null?"—":percent.format(item.win_rate),formatValue(item.sample_count),item.decay_half_life==null?"—":item.decay_half_life===-1?t("factor.noDecay"):String(item.decay_half_life)].map((value,i)=><td className="p-2" key={i}>{value}</td>)}
          </tr>)}</tbody>
        </table></div>
      </section>}
      {params && <label className="flex w-fit flex-col gap-1 text-xs text-ink-secondary">{t("factor.historyCutoff")}
        <input type="datetime-local" className={CONTROL} value={asOf} onChange={(event) => setAsOf(event.target.value)} />
      </label>}
      {history?.data && <div className="overflow-x-auto rounded-xl border border-hairline bg-card">
        <table className="w-full text-start text-sm tabular-nums">
          <caption className="px-4 py-3 text-start font-semibold text-ink">{t("factor.history")}</caption>
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            {(["quant.time", "factor.recorded", "factor.availableAt", "factor.historical", "factor.availableAt", "factor.availability"] as const).map((label, index) =>
              <th scope="col" key={index} className="whitespace-nowrap px-3 py-2 text-start font-medium">{t(label)}</th>)}
          </tr></thead>
          <tbody className="divide-y divide-hairline/60 text-ink">
            {history.data.items.toReversed().slice(offset, offset + pageSize).map((item) => <tr key={item.timestamp}>
              <th scope="row" className="whitespace-nowrap px-3 py-2 text-start font-normal">{time(item.timestamp)}</th>
              <td className="whitespace-nowrap px-3 py-2">{formatValue(item.value)}</td>
              <td className="whitespace-nowrap px-3 py-2">{item.observed_available_at === null ? "—" : time(item.observed_available_at)}</td>
              <td className="whitespace-nowrap px-3 py-2">{formatValue(item.historical_value)}</td>
              <td className="whitespace-nowrap px-3 py-2">{item.historical_available_at === null ? "—" : time(item.historical_available_at)}</td>
              <td className="whitespace-nowrap px-3 py-2" translate="no">{item.availability_basis ?? "—"}</td>
            </tr>)}
            {history.data.items.length === 0 && <tr><td colSpan={6} className="px-4 py-3 text-ink-secondary">{t("factor.noHistory")}</td></tr>}
          </tbody>
        </table>
        {history.data.items.length > pageSize && <div className="flex flex-wrap gap-2 border-t border-hairline px-3 py-2">
          <button type="button" className={CONTROL + " hover:bg-raised"} disabled={offset === 0} onClick={() => setHistoryPage({ path: historyPath, offset: offset - pageSize })}>{t("factor.newer")}</button>
          <button type="button" className={CONTROL + " hover:bg-raised"} disabled={offset + pageSize >= history.data.items.length} onClick={() => setHistoryPage({ path: historyPath, offset: offset + pageSize })}>{t("factor.older")}</button>
        </div>}
      </div>}
    </>}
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
