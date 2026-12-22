import { useEffect, useState, type FormEvent } from "react";
import { Radio, RefreshCw } from "lucide-react";
import type {
  QuantPageResult, QuantSignalCatalog, QuantSignalDefinition, QuantSignalEvent, QuantSignalPool, QuantSignalState, QuantSignalVenue,
} from "../../../shared/quant-news-signals";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { EquityCandlesChart, MarketChart } from "./MarketChart";
import { QuantMarketContext, QuantMarketControlContext, useQuantMarket } from "./location";
import type { SignalMatch, Summary } from "../../../shared/agency";
import { detailHref, get, state, subject } from "../personal/common";
import { SignalEvidence } from "../personal/SignalEvidence";
import { QuantMarketToggle, QuantPagination } from "./quant-ui";
import type { QuantEquityInstrumentData, QuantMarketChart, QuantPeriod } from "../../../shared/quant-market";

const CATALOG = ["signals", "pools"] as const;
const HISTORY = ["items"] as const;
const STATES = [] as const;
const CHART_ROWS = ["klines", "cvd"] as const;
const ignoreInspect = () => {};
const CONTROL = "min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus sm:text-sm";
const LABEL = "flex min-w-0 flex-col gap-1 text-xs text-ink-secondary";
const SECTION = "qx-card space-y-2.5 p-3.5";
type Language = (en: string, zh: string, tw: string) => string;
type MutationResult = { state: string; reason?: string; id?: number };
type ReplayResult = MutationResult & { total?: number; raw?:number; merged?:number; samples?: number; coverage?: Array<{signal_id:number;metric:string;period:string;samples:number;missing:number}>; items?: Array<{time:number;matches:SignalMatch[];level:number;reason:string}> };
type SignalStatistics={items:Array<{day:string;count:number}>;total:number;confidence_samples:number;average_confidence:number|null};
type WorkLink={ref:string;mandate:string;work:string;view?:string;state:string};
type AnalysisResult = MutationResult & { sample_count?: number; statistics?: Record<string, number> };

export function SignalWorkspace({route,mandates}:{route:string;mandates:Summary[]}) {
  const params=new URLSearchParams(route.split("?")[1]);
  const market=params.get("market")==="US_EQUITY"?"US_EQUITY":"CRYPTO";
  return <QuantMarketContext.Provider value={market}>
    <QuantMarketControlContext.Provider value={{market,setMarket:next=>{location.hash=next==="CRYPTO"?"signals":"signals?market="+next;}}}>
      <SignalMonitor key={market} mandates={mandates}/>
    </QuantMarketControlContext.Provider>
  </QuantMarketContext.Provider>;
}

function triggerStatus(value:QuantSignalEvent["trigger_value"]){
  if(value?.wake===true)return value.reason==="upgrade"?"强度升级 · 可唤醒":"命中 · 可唤醒";
  if(value?.wake===false)return value.reason==="continuous"?"连续合并":"冷却合并";
  return value?.signal_id?"单项命中":"记录";
}

function SignalMonitor({mandates}:{mandates:Summary[]}) {
  const market = useQuantMarket();
  const equity = market === "US_EQUITY";
  const [equityVenue, setVenue] = useState<QuantSignalVenue>("binance");
  const [symbol, setSymbol] = useState("");
  const [revision, refresh] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(()=>window.innerWidth<700?5:10);
  const locale = intlLocale();
  const language = locale.toLowerCase();
  const tr: Language = (en, zh, tw) => language.startsWith("zh")
    ? language.includes("tw") || language.includes("hant") ? tw : zh : en;
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const normalized = symbol.trim().toUpperCase();
  const valid = normalized === "" || /^[A-Z0-9][A-Z0-9:._/-]{0,19}$/.test(normalized);
  const catalog = useQuantQuery<QuantSignalCatalog>(`/api/quant/signals/catalog?market_type=${market}`, revision, CATALOG);
  const venue=equity?equityVenue:catalog?.data?.primary_source??"binance";
  const conditionLabels = {
    ACTIVE: tr("Met", "满足", "符合"),
    INACTIVE: tr("Idle", "未触发", "未觸發"),
    STALE: tr("Stale", "已过期", "已過期"),
    UNKNOWN: tr("No observation", "暂无观测", "暫無觀測"),
  };
  const baselines = catalog?.data?.baselines?.[venue];
  const baseline = baselines?.[normalized];
  const historyQuery = new URLSearchParams({ market_type: market, source: venue, limit: String(pageSize), offset: String(page * pageSize) });
  if (normalized) historyQuery.set("symbol", normalized);
  const history = useQuantQuery<QuantPageResult<QuantSignalEvent>>(
    valid ? "/api/quant/signals/history?" + historyQuery : null, revision, HISTORY, 15_000);
  const snapshot = useQuantQuery<QuantSignalState>(`/api/quant/signals/states?source=${venue}&market_type=${market}`, revision, STATES, 15_000);
  const wallet = useQuantQuery<{ state: string; last_event_at?: number | null }>(
    !equity ? "/api/quant/signals/wallet-status" : null, revision, STATES, 15_000);
  const walletStates: Record<string, string> = {
    connected: tr("Connected", "已连接", "已連線"),
    connecting: tr("Connecting…", "正在连接…", "正在連線…"),
    disabled: tr("Disabled", "已停用", "已停用"),
    waiting_for_token: tr("Waiting for credentials", "等待配置凭据", "等待設定憑證"),
    unavailable: tr("Connection unavailable", "连接不可用", "連線無法使用"),
    unknown: tr("Unknown", "未知", "未知"),
  };
  const [statTarget,setStatTarget]=useState("");
  const selectedStat=statTarget.split(":");
  const statsQuery=new URLSearchParams({market_type:market,source:venue,...(normalized?{symbol:normalized}:{}),
    ...(selectedStat[1]?{[selectedStat[0]==="pool"?"pool_id":"signal_id"]:selectedStat[1]}:{})});
  const stats=useQuantQuery<SignalStatistics>(valid?"/api/quant/signals/statistics?"+statsQuery:null,revision,HISTORY,60_000);
  const definitions = catalog?.data?.signals.filter((item) => !equity || item.exchange === venue) ?? [];
  const pools = catalog?.data?.pools.filter((item) => !equity || item.exchange === venue) ?? [];

  const [selectedPoolId, setSelectedPoolId] = useState<number>();
  const [rightTab, setRightTab] = useState<"rules" | "stats" | "watch">("rules");
  const [showConfig, setShowConfig] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<number>();

  const enabledPools = pools.filter((p) => p.enabled).length;
  const activePool = pools.find((p) => p.id === selectedPoolId) ?? pools[0];
  const activePoolSignals = activePool
    ? definitions.filter((d) => activePool.signal_ids.includes(d.id))
    : [];
  const writerLabel = {
    ready: tr("Write access ready", "写入权限就绪", "寫入權限就緒"),
    read_only: tr("Write access missing", "写入权限不足", "寫入權限不足"),
    unconfigured: tr("Writer not configured", "未配置写入连接", "未設定寫入連線"),
    unknown: tr("Writer unknown", "写入状态未知", "寫入狀態未知"),
  }[catalog?.data?.writer ?? "unknown"];
  const states = Object.values(snapshot?.data?.states ?? {});
  const monitorStatus = !catalog?.data || catalog.error ? tr("Unknown", "状态未知", "狀態未知")
    : !definitions.some(item => item.enabled) ? tr("Market rules not enabled", "行情规则尚未启用", "行情規則尚未啟用")
    : !snapshot?.data || snapshot.error ? tr("Observation unknown", "观测状态未知", "觀測狀態未知")
    : states.some(item => item.status === "ACTIVE" || item.status === "INACTIVE")
      ? tr("Fresh observations", "有有效观测", "有有效觀測")
      : states.some(item => item.status === "STALE") ? conditionLabels.STALE : conditionLabels.UNKNOWN;
  const historyItems = history?.data?.items ?? [];
  const selectedEvent = historyItems.find((e) => e.id === selectedEventId) ?? historyItems[0];

  const [links,setLinks]=useState<WorkLink[]>([]);
  const [linkError,showLinkError]=useState(false);
  useEffect(()=>{
    const ids=(history?.data?.items??[]).filter(e=>e.trigger_value?.wake===true).map(e=>e.id);
    if(!ids.length){setLinks([]);return;}
    let active=true;
    void get<WorkLink[]>("signal-links",{ids}).then(data=>{
      if(active){setLinks(data);showLinkError(false);}
    }).catch(()=>{if(active)showLinkError(true);});
    return ()=>{active=false;};
  },[history?.data,mandates]);
  const watch=mandates.filter(m=>m.current.profile.market && !m.onceCompleted && !m.active?.once && m.status!=="closed");
  const replaySymbol=normalized||activePool?.symbols[0]||snapshot?.data?.symbols?.[0]||"";
  const matches=selectedEvent?.trigger_value?.signals_triggered;
  const selectedLinks=links.filter(l=>l.ref===String(selectedEvent?.id));
  return <section className="qx-page">
    <header className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/45 bg-raised text-accent-text">
          <Radio size={17} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-ink">{tr("Signal System", "信号系统", "信號系統")}</h2>
            <span className="rounded-md border border-accent-border/40 bg-raised px-2 py-0.5 text-[11px] font-medium text-accent-text">{monitorStatus} · {writerLabel}</span>
          </div>
          <p className="text-[11px] text-ink-secondary">
            {tr("Last check", "最近检查", "最近檢查")} {snapshot?.data?.observed_at ? dates.format(snapshot.data.observed_at * 1000) : "—"}
            {" · "}{tr("Last matching trigger", "最近匹配触发", "最近符合觸發")} {page === 0 && historyItems[0]?.triggered_at
              ? dates.format(new Date(historyItems[0].triggered_at)) : page ? tr("See first page", "见首页", "見首頁") : "—"}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-4 text-xs tabular-nums">
        <div className="border-s border-hairline ps-3"><span className="block text-[10px] text-ink-tertiary">{tr("Enabled pools", "已启用信号池", "已啟用信號池")}</span><strong className="text-xs text-success sm:text-sm">{enabledPools} / {pools.length}</strong></div>
        <div className="border-s border-hairline ps-3"><span className="block text-[10px] text-ink-tertiary">{tr("7d Triggers", "近7日触发", "近7日觸發")}</span><strong className="text-xs text-accent-text sm:text-sm">{stats?.data?.total ?? "—"}</strong></div>
        <div className="border-s border-hairline ps-3"><span className="block text-[10px] text-ink-tertiary">{tr("Confidence", "平均置信度", "平均信心度")}</span><strong className="text-xs text-ink sm:text-sm">{stats?.data?.average_confidence == null ? "—" : `${stats.data.average_confidence.toFixed(1)}%`}</strong></div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <QuantMarketToggle compact />
        <button type="button" onClick={() => setShowConfig((v) => !v)} className="qx-pill-active min-h-8 rounded-lg border px-3 text-xs font-medium">
          {showConfig ? tr("Back to Monitor", "返回信号监控", "返回信號監控") : tr("Manage Signals & Pools", "管理信号与信号池", "管理訊號與訊號池")}
        </button>
        <button type="button" className={CONTROL + " inline-flex items-center gap-1.5 hover:bg-raised"} onClick={() => refresh((value) => value + 1)}>
          <RefreshCw size={13} aria-hidden="true" />{tr("Refresh", "刷新", "重新整理")}
        </button>
      </div>
    </header>

    {!valid && <p role="alert" className="shrink-0 text-xs text-danger">{tr("Enter a valid symbol.", "请输入有效标的。", "請輸入有效標的。")}</p>}
    {catalog?.error && <p className="shrink-0 text-xs text-danger" role="alert">{catalog.error}</p>}

    {showConfig && catalog?.data ? (
      <div className="min-w-0">
        <SignalConfiguration key={venue} tr={tr} venue={venue} definitions={definitions} pools={pools} changed={() => refresh((value) => value + 1)} />
      </div>
    ) : (
    <div className="signal-monitor">
      <aside className="qx-card flex min-h-0 flex-col overflow-hidden">
        <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3.5 py-2.5">
          <h3 className="text-sm font-semibold text-ink">{tr("Signal Pools", "信号池列表", "信號池列表")} ({pools.length})</h3>
          <span className="text-xs text-ink-tertiary" translate="no">{venue}</span>
        </div>
        <div className="signal-pools space-y-2 py-2">
          {pools.length > 0 ? pools.map((pool) => {
            const active = activePool?.id === pool.id;
            return (
              <button
                key={pool.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedPoolId(pool.id)}
                className={`block w-full rounded-xl border p-2.5 text-start transition hover:bg-raised ${active ? "border-accent bg-raised" : "border-hairline bg-control"}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <strong className="truncate text-xs font-semibold text-ink sm:text-[13px]">{pool.pool_name}</strong>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${pool.enabled ? "bg-success/20 text-success" : "bg-raised text-ink-tertiary"}`}>
                    {pool.enabled ? "ON" : "OFF"}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-ink-tertiary">
                  <span className="rounded border border-accent-border/40 bg-raised px-1.5 py-0.5 font-semibold text-accent-text">{pool.source_type==="wallet_tracking"?"钱包":logicNames[pool.logic]}</span>
                  <span>{pool.signal_ids.length} {tr("rules", "条规则", "條規則")}</span>
                  {pool.source_type!=="wallet_tracking" && <span>冷却 {(pool.cooldown_seconds??900)/60} 分钟</span>}
                  <span className="truncate" translate="no">{pool.symbols.slice(0, 3).join("/") || (equity?"已绑定产品":pool.source_type==="wallet_tracking"?"Hyperliquid":"采集 + 名单")}</span>
                </div>
              </button>
            );
          }) : (
            <p className="py-8 text-center text-xs text-ink-tertiary">{!catalog ? t("factor.loading") : tr("No signal pools configured for this venue.", "当前交易所暂无信号池。", "目前交易所暫無信號池。")}</p>
          )}
        </div>
        <div className="shrink-0 border-t border-hairline p-2.5">
          <button type="button" onClick={() => setShowConfig(true)} className="w-full rounded-lg border border-dashed border-accent-border/50 bg-control py-1.5 text-xs font-medium text-accent-text hover:bg-raised">
            + {tr("New Signal Rule / Pool", "新建信号规则", "新建信號規則")}
          </button>
        </div>
      </aside>

      <section className="qx-card flex min-h-0 min-w-0 flex-col overflow-hidden">
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-ink">{tr("Live Signal Trigger Feed", "实时信号触发流", "即時信號觸發流")}</h3>
            <span className="text-xs text-ink-secondary">{monitorStatus}</span>
          </div>
          {!equity && (
            <span className="text-[11px] text-ink-tertiary">
              {tr("Wallet:", "钱包追踪:", "錢包追蹤:")} {wallet?.error ?? walletStates[wallet?.data?.state ?? "unknown"] ?? wallet?.data?.state}
            </span>
          )}
        </div>

        <div className="shrink-0 flex flex-wrap items-center gap-2 border-b border-hairline bg-panel/40 px-3.5 py-2 text-xs">
          {equity?<select aria-label={tr("Exchange", "交易所", "交易所")} className="min-h-8 rounded-md border border-hairline bg-control px-2.5 text-xs text-ink" value={venue}
            onChange={(event) => { setStatTarget(""); setVenue(event.target.value as QuantSignalVenue); if (equity) setSymbol(""); setPage(0); }}>
            <option value="hyperliquid">Hyperliquid</option><option value="binance">Binance</option>
          </select>:<span>统一行情 · 当前采集 {venue}</span>}
          {equity ? (
            <select aria-label={tr("Symbol", "标的", "標的")} className="min-h-8 min-w-40 flex-1 rounded-md border border-hairline bg-control px-2.5 text-xs text-ink" value={symbol}
              onChange={(event) => { setSymbol(event.target.value); setPage(0); }}>
              <option value="">{tr("All symbols", "全部标的", "全部標的")}</option>
              {Object.entries(baselines ?? {}).map(([key, item]) => <option key={key} value={key}>{item.venue_symbol}</option>)}
            </select>
          ) : (
            <input className="min-h-8 min-w-40 flex-1 rounded-md border border-hairline bg-control px-2.5 text-xs text-ink" aria-label="筛选信号标的" name="signalSymbol" autoComplete="off" maxLength={20} spellCheck={false}
              placeholder={tr("Filter symbol (e.g. BTC)...", "筛选品种 (如 BTC)...", "篩選品種...")} value={symbol} aria-invalid={!valid}
              onChange={(event) => { setSymbol(event.target.value); setPage(0); }} />
          )}
        </div>

        {history?.error && <p role="alert" className="shrink-0 px-3.5 py-1.5 text-xs text-danger">{history.error}</p>}

        <div className="overflow-x-auto">
          <table className="w-full text-start text-xs">
            <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
              <tr>
                <th className="px-3 py-2 text-start">{tr("Time", "触发时间", "觸發時間")}</th>
                <th className="px-3 py-2 text-start">{tr("Pool / Signal", "信号池 / 信号", "信號池 / 信號")}</th>
                <th className="px-3 py-2 text-start">{tr("Symbol", "品种", "品種")}</th>
                <th className="px-3 py-2 text-start">触发与判断</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {historyItems.length > 0 ? historyItems.map((item) => {
                const isSel = selectedEvent?.id === item.id;
                return (
                  <tr key={item.id} onClick={() => setSelectedEventId(item.id)}
                    className={`cursor-pointer transition hover:bg-raised/70 ${isSel ? "bg-raised shadow-[inset_3px_0_0_var(--color-accent)]" : ""}`}>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-ink-secondary">
                      {item.triggered_at ? dates.format(new Date(item.triggered_at)) : "—"}
                    </td>
                    <td className="px-3 py-2 font-medium text-ink">
                      <button type="button" aria-pressed={isSel} onClick={()=>setSelectedEventId(item.id)}>{String(item.trigger_value?.pool_name??item.trigger_value?.signal_name??item.pool_name??item.signal_name??"—")}</button>
                      {item.pool_name && item.signal_name && <span className="block text-[11px] font-normal text-ink-tertiary">{item.signal_name}</span>}
                    </td>
                    <td className="px-3 py-2 font-mono text-accent-text" translate="no">{item.symbol}</td>
                    <td className="max-w-44 truncate px-3 py-2 text-ink-secondary" translate="no">{links.some(l=>l.ref===String(item.id)&&l.view)?"已有判断":
                      links.some(l=>l.ref===String(item.id))?"已唤醒":triggerStatus(item.trigger_value)}</td>
                  </tr>
                );
              }) : (
                <tr><td colSpan={4} className="p-8 text-center text-ink-tertiary">{valid && !history ? t("factor.loading") : tr("No trigger records match these filters.", "暂无匹配触发记录。", "暫無匹配觸發記錄。")}</td></tr>
              )}
            </tbody>
          </table>
        </div>

        {selectedEvent && <div className="border-t border-hairline py-2 text-xs">
          <b>{selectedEvent.symbol} · {triggerStatus(selectedEvent.trigger_value)}</b>
          {selectedEvent.trigger_value?.pool_id!=null && <p className="text-ink-secondary">
            {selectedEvent.replay_matches==null?"缺少完整原件，无法按触发时规则复算":
              selectedEvent.replay_matches?"触发时规则、读数与冷却状态复算一致":"复算存在差异，请核对触发明细"}
            {typeof selectedEvent.trigger_value.cooldown_seconds==="number" && " · 当时冷却 "+selectedEvent.trigger_value.cooldown_seconds/60+" 分钟"}
          </p>}
          {Array.isArray(matches)?<SignalEvidence matches={matches} record={String(selectedEvent.id)} level={Number(selectedEvent.trigger_value?.level??1)}/>:
            selectedEvent.trigger_value?.metric?<SignalEvidence matches={[selectedEvent.trigger_value as unknown as SignalMatch]} record={String(selectedEvent.id)}/>:null}
          {selectedLinks.map(l=><a className="block" key={l.work} href={detailHref(l.mandate,l.view,l.view?undefined:"work",l.work)}>
            {l.view?"查看当次投资判断":"查看投资工作 · "+state(l.state)} →</a>)}
          {selectedEvent.trigger_value?.wake===true && !selectedLinks.length &&
            <p>{linkError?"工作记录暂时不可用":"尚无关联工作，按委托范围、状态和信号订阅决定是否唤醒。"}</p>}
        </div>}
        {selectedEvent && (
          <details className="shrink-0 border-t border-hairline bg-control/60 px-3.5 py-1.5 text-xs">
            <summary className="cursor-pointer font-medium text-ink-secondary">{tr("Selected trigger payload", "查看选中触发明细", "檢視選中觸發明細")} · {selectedEvent.symbol}</summary>
            <pre className="mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink-secondary">
              {JSON.stringify({ trigger_value: selectedEvent.trigger_value, market_regime: selectedEvent.market_regime }, null, 2)}
            </pre>
          </details>
        )}

        <QuantPagination
          page={page}
          pageSize={pageSize}
          pageSizes={[5,10,20,50]}
          count={historyItems.length}
          hasMore={Boolean(history?.data?.has_more)}
          onPageChange={setPage}
          onPageSizeChange={(n) => { setPageSize(n); setPage(0); }}
          note={`${historyItems.length} ${tr("rows loaded", "条本页数据", "條本頁資料")}`}
        />
      </section>

      <aside className="qx-card flex min-h-0 flex-col gap-2.5 overflow-hidden p-3.5">
        <div className="shrink-0 flex items-center justify-between border-b border-hairline pb-2">
          <h3 className="truncate text-sm font-semibold text-ink">{activePool?.pool_name ?? tr("Pool Detail & Replay", "信号池详情与回放", "信號池詳情與回放")}</h3>
          {activePool && <span className={`shrink-0 text-xs font-medium ${activePool.enabled ? "text-success" : "text-ink-tertiary"}`}>{activePool.enabled ? tr("Enabled", "已启用", "已啟用") : tr("Paused", "已暂停", "已暫停")}</span>}
        </div>

        <div className="shrink-0 grid grid-cols-3 gap-1 border-b border-hairline pb-2 text-xs">
          {([
            ["rules", tr("Rules & Replay", "规则与回放", "規則與回放")],
            ["stats", tr("7d Stats", "7日统计", "7日統計")],
            ["watch", "巡查状态"],
          ] as const).map(([id, label]) => (
            <button key={id} type="button" onClick={() => setRightTab(id)}
              className={`rounded-md py-1.5 font-medium transition ${rightTab === id ? "qx-pill-active" : "text-ink-secondary hover:bg-raised hover:text-ink"}`}>
              {label}
            </button>
          ))}
        </div>

        <div className="pe-0.5">
        {rightTab === "rules" && (
          <div className="space-y-2.5 text-xs">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-ink-secondary">
                <span>{tr("Condition Rule Chain", "组合规则链路", "組合規則鏈路")}</span>
                {activePool && <span className="font-mono text-accent-text">{activePool.source_type==="wallet_tracking"?"钱包追踪":logicNames[activePool.logic]}</span>}
              </div>
              {activePoolSignals.length > 0 ? activePoolSignals.map((sig, idx) => (
                <div key={sig.id} className="flex items-start gap-2 rounded-lg border border-hairline bg-control p-2">
                  <span className="grid size-5 shrink-0 place-items-center rounded-full border border-accent text-[11px] font-semibold text-accent-text">{idx + 1}</span>
                  <div className="min-w-0">
                    <p className="font-semibold text-ink">{sig.signal_name}{!sig.enabled && " · 已停用"}</p>
                    {sig.description && <p className="mt-0.5 text-[11px] text-ink-secondary">{sig.description}</p>}
                  </div>
                </div>
              )) : (
                <p className="rounded-lg border border-hairline bg-control p-2.5 text-center text-ink-tertiary">
                  {tr("Select a pool on the left to inspect its numbered signal rule chain.", "选择左侧信号池查看规则链路与触发条件。", "選擇左側信號池檢視規則鏈路。")}
                </p>
              )}
            </div>

            {activePool?.source_type==="wallet_tracking"?<p>钱包事件保留独立来源，不参与合约行情回放。</p>:catalog?.data && valid && replaySymbol && (!equity || baseline) ? (
              <SignalAnalysis key={[venue,replaySymbol,activePool?.id].join("/")} tr={tr} venue={venue} symbol={replaySymbol} poolId={activePool?.id}
                instrumentId={baseline?.instrument_id}
                definitions={definitions} pools={pools.filter((item) => item.source_type === "market_signals")} />
            ) : (
              <div className="rounded-lg border border-hairline bg-control p-2.5 text-center text-ink-tertiary">
                {tr("Enter a symbol (e.g. BTC) in the filter bar to run historical K-line trigger replay.", "在中间筛选栏输入标的（如 BTC）即可运行历史 K 线触发回放。", "輸入標的即可運行歷史 K 線觸發回放。")}
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-lg border border-hairline bg-control p-2"><span className="block text-[10px] text-ink-tertiary">{tr("7d Hits", "7日触发", "7日觸發")}</span><strong className="mt-0.5 block text-sm font-bold text-ink tabular-nums">{stats?.data?.total ?? "—"}</strong></div>
              <div className="rounded-lg border border-hairline bg-control p-2"><span className="block text-[10px] text-ink-tertiary">{tr("Confidence", "平均置信度", "平均信心度")}</span><strong className="mt-0.5 block text-sm font-bold text-success tabular-nums">{stats?.data?.average_confidence == null ? "—" : `${stats.data.average_confidence.toFixed(0)}%`}</strong></div>
              <div className="rounded-lg border border-hairline bg-control p-2"><span className="block text-[10px] text-ink-tertiary">{tr("Rules", "规则数", "規則數")}</span><strong className="mt-0.5 block text-sm font-bold text-accent-text tabular-nums">{activePoolSignals.length}</strong></div>
            </div>
          </div>
        )}

        {rightTab === "stats" && (
          <div className="space-y-2.5 text-xs">
            <select className={`${CONTROL} w-full`} aria-label={tr("Filter signal", "筛选信号", "篩選訊號")} value={statTarget} onChange={(event) => setStatTarget(event.target.value)}>
              <option value="">{tr("All signals", "所有信号", "所有訊號")}</option>
              {definitions.map((item) => <option key={"signal:" + item.id} value={"signal:" + item.id}>{item.signal_name}</option>)}
              {pools.map((item) => <option key={"pool:" + item.id} value={"pool:" + item.id}>{item.pool_name}</option>)}
            </select>
            {stats?.error && <p className="text-danger" role="alert">{stats.error}</p>}
            {stats?.data ? (
              <>
                <div className="grid grid-cols-7 items-end gap-1.5 pt-2">
                  {stats.data.items.map((item) => (
                    <div key={item.day} className="text-center">
                      <div className="font-mono text-[10px] text-ink">{item.count}</div>
                      <div className="flex h-20 items-end justify-center">
                        <div className="w-4 rounded-t bg-accent" style={{ height: `${Math.max(8, (100 * item.count) / Math.max(1, ...stats.data!.items.map((r) => r.count)))}%` }} />
                      </div>
                      <span className="text-[10px] text-ink-tertiary">{item.day.slice(5)}</span>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] text-ink-tertiary">{tr("UTC days. No forward return is estimated.", "按 UTC 日统计，不估算未来收益。", "按 UTC 日統計。")}</p>
              </>
            ) : <p className="py-6 text-center text-ink-tertiary">{t("factor.loading")}</p>}
          </div>
        )}

        {rightTab === "watch" && (
          <div className="space-y-2.5 text-xs">
            <p>每池按标的独立冷却。连续命中合并，强度升级可以提前唤醒。回放沿用池内设置。</p>
            <p>默认监测 · {snapshot?.data?.symbols?.join("、")||"暂无可监测标的"}</p>
            {watch.length?watch.map(m=><div className="rounded-lg border border-hairline p-2" key={m.id}>
              <a href={"#"+m.id}>{subject(m.current.profile.goal)}</a>
              <p>{m.status==="paused"?"委托已暂停":m.current.profile.market?.include.includes("signals")?"范围内接收池级信号":"未订阅信号"}</p>
              <p>{m.scan?.summary??"等待巡查"}</p>
              {m.scan?.error && <p>{m.scan.error}</p>}
            </div>):<p>暂无持续投资委托</p>}
            <details open className="rounded-lg border border-hairline bg-control p-2.5">
              <summary className="cursor-pointer font-medium text-ink">{tr("Live Worker Conditions", "实时条件状态", "即時條件狀態")}</summary>
              {snapshot?.error && <p role="alert" className="mt-2 text-danger">{snapshot.error}</p>}
              {snapshot?.data && !snapshot.error && !Object.keys(snapshot.data.states).length &&
                <p className="mt-2 text-ink-secondary">{conditionLabels.UNKNOWN}</p>}
              <ul className="mt-2 divide-y divide-hairline">
                {Object.entries(snapshot?.data?.states ?? {}).filter(([, item]) => !normalized || item.symbol === normalized)
                  .map(([key, item]) => {
                    const status = snapshot?.error ? "STALE" : item.status ?? "UNKNOWN";
                    const name = item.signal_id ? definitions.find((r) => r.id === item.signal_id)?.signal_name : pools.find((p) => p.id === item.pool_id)?.pool_name;
                    return <li key={key} className="flex justify-between gap-2 py-1.5">
                      <span className="min-w-0 break-words">{name ?? key} · {item.symbol}
                        {item.observed_at != null && <span className="block text-xs text-ink-secondary">{dates.format(item.observed_at * 1000)}</span>}
                      </span>
                      <span className={status === "ACTIVE" ? "shrink-0 text-success" : "shrink-0 text-ink-secondary"}>{status==="UNKNOWN"?"待采集或窗口不足":conditionLabels[status]}</span>
                    </li>;
                  })}
              </ul>
            </details>
          </div>
        )}
        </div>
      </aside>
    </div>
    )}
  </section>;
}

const logicNames={AND:"全部满足", OR:"任一命中", MOMENTUM:"价格与资金同向共振"};
const periods=["1m","3m","5m","15m","30m","1h","2h","4h","8h","12h","1d"];
const commonMetrics = {price_change:"价格变化 (%)",volatility:"振幅 (%)",macd:"MACD 动能",cvd:"主动成交额差",taker_ratio:"主动买卖比",taker_volume:"主动成交额"};
const metrics:Record<string,string> = {
  volume_breakout:"放量价格突破 (%)",taker_skew:"主动买入偏离 (百分点)",cvd_pulse:"CVD 脉冲 (倍)",
  oi_delta_percent:"持仓量变化 (%)",funding_level:"资金费率 (基点)",range_spike:"振幅突增 (倍)",
  order_imbalance:"盘口失衡 (-1 至 1)",depth_ratio:"深度比",oi_delta:"持仓量增减",funding:"资金费率变化",...commonMetrics
};
const macdEvents:Record<string,string>={golden_cross:"金叉",death_cross:"死叉",histogram_positive:"柱转正",histogram_negative:"柱转负",macd_above_zero:"上穿零轴",macd_below_zero:"下穿零轴"};
const operators:Record<string,string>={abs_gt:"绝对值 >",abs_lt:"绝对值 <",gt:">",gte:"≥",lt:"<",lte:"≤",eq:"=",ne:"≠"};
function initialCondition(metric:string,period="3m") {
  const base={metric,time_window:period};
  if(metric==="macd")return {...base,event_types:["golden_cross","death_cross"]};
  if(metric==="taker_volume")return {...base,ratio_threshold:1.5,volume_threshold:0,direction:"any"};
  const extra=metric==="volume_breakout"?{volume_ratio:1.8}:metric==="range_spike"?{min_range_pct:0.45}:{};
  return {...base,operator:metric==="range_spike"?"gt":"abs_gt",threshold:"",...extra};
}

function RuleFields({raw,update,equity,busy}:{raw:string;update:(s:string)=>void;equity:boolean;busy:boolean}) {
  let c:Record<string,unknown>={};
  try{c=JSON.parse(raw)??{};}catch{/* Keep the advanced editor available while typing. */}
  const metric=String(c.metric??""),period=String(c.time_window??"3m");
  const options=equity?commonMetrics:metrics;
  const write=(fields:object)=>update(JSON.stringify(fields,null,2));
  const change=(key:string,value:unknown)=>write({...c,[key]:value});
  const numeric=(key:string,label:string)=><label className={LABEL}>{label}
    <input className={CONTROL} type="number" required step="any" value={String(c[key]??"")}
      onChange={e=>change(key,e.target.value===""?"":e.target.valueAsNumber)}/>
  </label>;
  const selected=Array.isArray(c.event_types)?c.event_types:[];
  return <>
    <fieldset disabled={busy} className="grid grid-cols-2 gap-2">
      <label className={LABEL}>指标
        <select className={CONTROL} value={metric} onChange={e=>write(initialCondition(e.target.value,period))}>
          {!(metric in options) && <option value={metric}>{metric||"自定义条件"}</option>}
          {Object.entries(options).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      <label className={LABEL}>收盘窗口
        <select className={CONTROL} value={period} onChange={e=>change("time_window",e.target.value)}>
          {!periods.includes(period)&&<option value={period}>{period} 秒</option>}
          {periods.map(p=><option key={p}>{p}</option>)}
        </select>
      </label>
      {metric==="macd"?Object.entries(macdEvents).map(([k,v])=><label key={k} className="flex gap-2">
        <input type="checkbox" checked={selected.includes(k)} onChange={e=>change("event_types",e.target.checked?[...selected,k]:selected.filter(item=>item!==k))}/>{v}
      </label>):metric==="taker_volume"?<>
        {numeric("ratio_threshold","买卖比阈值")}{numeric("volume_threshold","最低成交额")}
        <label className={LABEL}>方向<select className={CONTROL} value={String(c.direction??"any")} onChange={e=>change("direction",e.target.value)}>
          <option value="any">双向</option><option value="buy">主动买</option><option value="sell">主动卖</option>
        </select></label>
      </>:metric&&<>
        <label className={LABEL}>比较方式<select className={CONTROL} value={String(c.operator??"")} onChange={e=>change("operator",e.target.value)}>
          {!(String(c.operator) in operators)&&<option value={String(c.operator??"")}>{String(c.operator??"选择比较方式")}</option>}
          {Object.entries(operators).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select></label>
        {numeric("threshold","触发阈值")}
        {metric==="volume_breakout"&&numeric("volume_ratio","最低成交量倍数")}
        {metric==="range_spike"&&numeric("min_range_pct","最低振幅 (%)")}
      </>}
    </fieldset>
    <details><summary>高级条件 · JSON</summary>
      <textarea aria-label="触发条件 JSON" className={CONTROL+" w-full py-2 font-mono"} rows={6} value={raw} spellCheck={false} disabled={busy} onChange={e=>update(e.target.value)}/>
    </details>
  </>;
}

function SignalConfiguration({ tr, venue, definitions, pools, changed }: {
  tr: Language; venue: QuantSignalVenue; definitions: QuantSignalDefinition[]; pools: QuantSignalPool[];
  changed: () => void;
}) {
  const market = useQuantMarket();
  const [kind, setKind] = useState<"signal" | "pool" | "wallet">("signal");
  const [id, setId] = useState<number>();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const blank=()=>JSON.stringify(initialCondition(market==="CRYPTO"?"volume_breakout":"price_change"),null,2);
  const [conditions, setConditions] = useState(blank);
  const [symbols, setSymbols] = useState("");
  const [addresses, setAddresses] = useState("");
  const [eventTypes, setEventTypes] = useState("");
  const [members, setMembers] = useState<number[]>([]);
  const [logic, setLogic] = useState<QuantSignalPool["logic"]>("OR");
  const [cooldown,setCooldown]=useState("15");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  function clear(mode: "signal" | "pool" | "wallet") {
    setKind(mode); setId(undefined); setName(""); setDescription(""); setConditions(blank());
    setSymbols(""); setMembers([]); setLogic("OR"); setCooldown("15"); setEnabled(true); setError(""); setStatus("");
    setAddresses(""); setEventTypes("");
  }

  function editSignal(item: QuantSignalDefinition) {
    clear("signal");
    setId(item.id); setName(item.signal_name); setDescription(item.description ?? "");
    setConditions(JSON.stringify(item.trigger_condition, null, 2)); setEnabled(item.enabled);
  }

  function editPool(item: QuantSignalPool) {
    clear(item.source_type === "wallet_tracking" ? "wallet" : "pool");
    setId(item.id); setName(item.pool_name); setSymbols(item.symbols.join(", "));
    setMembers(item.signal_ids); setLogic(item.logic); setEnabled(item.enabled);
    setCooldown(String((item.cooldown_seconds??900)/60));
    setAddresses(item.source_config?.addresses?.join(", ") ?? "");
    setEventTypes(item.source_config?.event_types?.join(", ") ?? "");
  }

  function toggle(item:QuantSignalDefinition|QuantSignalPool){
    const common={id:item.id,enabled:!item.enabled,exchange:venue};
    if("signal_name" in item){
      void mutate("definition",{...common,signal_name:item.signal_name,description:item.description,trigger_condition:item.trigger_condition},item);
    }else{
      void mutate("pool",{...common,pool_name:item.pool_name,source_type:item.source_type,signal_ids:item.signal_ids,
        symbols:item.symbols,logic:item.logic,cooldown_seconds:item.cooldown_seconds,...(item.source_type==="wallet_tracking"?{exchange:"hyperliquid",source_config:item.source_config}:{})},item);
    }
  }

  async function mutate(path: string, body: object, toggled?:QuantSignalDefinition|QuantSignalPool) {
    setBusy(true); setError(""); setStatus("");
    try {
      const result = await api<MutationResult>("/api/quant/signals/" + path, { method: "POST", body: JSON.stringify({ ...body, market_type: market }) });
      if (result.state === "UNAVAILABLE") setError(result.reason ?? t("quant.unavailable"));
      else {
        if(toggled){
          if(id===toggled.id && (kind==="signal")===("signal_name" in toggled))setEnabled(!toggled.enabled);
        }else if (result.state === "DELETED") clear(kind);
        else if (result.id !== undefined) setId(result.id);
        setStatus(result.state === "DELETED" ? tr("Deleted", "已删除", "已刪除") : tr("Saved", "已保存", "已儲存"));
        changed();
      }
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally { setBusy(false); }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (kind === "signal") {
      let value: unknown;
      try { value = JSON.parse(conditions); } catch { value = null; }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        setError(tr("Enter a JSON object for the trigger condition.", "触发条件必须是 JSON 对象。", "觸發條件必須是 JSON 物件。"));
        return;
      }
      void mutate("definition", { id, signal_name: name, description: description || null,
        trigger_condition: value, enabled, exchange: venue });
    } else if (kind === "wallet") {
      void mutate("pool", { id, pool_name: name, signal_ids: [], symbols: [], logic, enabled, exchange: "hyperliquid",
        source_type: "wallet_tracking",
        source_config: { addresses: addresses.split(/[\s,，]+/).filter(Boolean),
          event_types: eventTypes.split(/[\s,，]+/).filter(Boolean) },
      });
    } else {
      void mutate("pool", { id, pool_name: name, signal_ids: members, symbols: symbols.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean),
        logic, enabled, cooldown_seconds:Math.round(Number(cooldown)*60), exchange: venue });
    }
  }

  return <section className={SECTION}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold text-ink">{tr("Signal definitions and pools", "信号定义和信号池", "訊號定義和訊號池")}</h3>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={CONTROL} disabled={busy} onClick={() => clear("signal")}>{tr("New signal", "新建信号", "新增訊號")}</button>
        <button type="button" className={CONTROL} disabled={busy} onClick={() => clear("pool")}>{tr("New pool", "新建信号池", "新增訊號池")}</button>
        {market === "CRYPTO" && <button type="button" className={CONTROL} disabled={busy} onClick={() => clear("wallet")}>
          {tr("New wallet pool", "新建钱包信号池", "新增錢包訊號池")}
        </button>}
      </div>
    </div>
    <div className="signal-editor">
    <ul className="divide-y divide-hairline">
      {definitions.map((item) => <li className="flex items-center justify-between gap-3 py-2 text-sm" key={"signal-" + item.id}>
        <div className="min-w-0 break-words">
          <p>{item.signal_name}</p>
          <p className="text-xs text-ink-secondary">{item.enabled ? tr("Enabled", "已启用", "已啟用") : tr("Disabled", "已停用", "已停用")}</p>
        </div>
        <button type="button" className={CONTROL} disabled={busy} onClick={()=>toggle(item)}>{item.enabled?"停用":"启用"}</button>
        <button type="button" className={CONTROL} disabled={busy} onClick={() => editSignal(item)}>{tr("Edit", "编辑", "編輯")}</button>
      </li>)}
      {pools.map((item) => <li className="flex items-center justify-between gap-3 py-2 text-sm" key={"pool-" + item.id}>
        <div className="min-w-0 break-words">
          <p>{item.pool_name}</p><p className="text-xs text-ink-secondary" translate="no">
            {item.source_type === "market_signals" ? [logicNames[item.logic], ...item.symbols].join(" · ")
              : item.source_type === "wallet_tracking" ? tr("Wallet tracking", "钱包追踪", "錢包追蹤") : item.source_type}
          </p>
        </div>
        <button type="button" className={CONTROL} disabled={busy} onClick={()=>toggle(item)}>{item.enabled?"停用":"启用"}</button>
        {(item.source_type === "market_signals" || item.source_type === "wallet_tracking") &&
          <button type="button" className={CONTROL} disabled={busy} onClick={() => editPool(item)}>
          {tr("Edit", "编辑", "編輯")}
        </button>}
      </li>)}
    </ul>
    <form onSubmit={submit} className="space-y-3 rounded-lg border border-hairline p-3">
      <label className={LABEL}>{kind === "signal" ? tr("Signal name", "信号名称", "訊號名稱") : tr("Pool name", "信号池名称", "訊號池名稱")}
        <input className={CONTROL} name="name" value={name} required maxLength={100} disabled={busy} onChange={(event) => setName(event.target.value)} />
      </label>
      {kind === "signal" ? <>
        <label className={LABEL}>{tr("Description", "说明", "說明")}
          <input className={CONTROL} name="description" maxLength={2000} value={description} disabled={busy}
            onChange={(event) => setDescription(event.target.value)} />
        </label>
        <RuleFields raw={conditions} update={setConditions} equity={market==="US_EQUITY"} busy={busy}/>
      </> : kind === "wallet" ? <>
        <label className={LABEL}>{tr("Wallet addresses (comma-separated)", "钱包地址（逗号分隔）", "錢包地址（逗號分隔）")}
          <textarea className={CONTROL + " py-2 font-mono"} name="addresses" autoComplete="off" rows={2} required
            value={addresses} spellCheck={false} disabled={busy} onChange={(event) => setAddresses(event.target.value)} />
        </label>
        <label className={LABEL}>{tr("Event types (optional)", "事件类型（可选）", "事件類型（選填）")}
          <input className={CONTROL} name="eventTypes" autoComplete="off" value={eventTypes} spellCheck={false}
            disabled={busy} onChange={(event) => setEventTypes(event.target.value)} />
        </label>
      </> : <>
        <label className={LABEL}>{tr("Symbols (comma-separated)", "标的（逗号分隔）", "標的（逗號分隔）")}
          <input className={CONTROL} name="symbols" placeholder={market==="CRYPTO"?"留空跟随已采集资产和本人名单":"留空跟随美股基准产品"} value={symbols} disabled={busy} onChange={(event) => setSymbols(event.target.value)} />
        </label>
        <label className={LABEL}>同一标的唤醒冷却（分钟）
          <input className={CONTROL} name="cooldown" type="number" min={0} max={1440} step="any" required
            disabled={busy} value={cooldown} onChange={event=>setCooldown(event.target.value)}/>
          <span className="text-xs text-ink-secondary">0 关闭计时冷却，连续命中仍合并。等级提升可提前唤醒。</span>
        </label>
        <label className={LABEL}>{tr("Pool logic", "组合逻辑", "組合邏輯")}
          <select className={CONTROL} value={logic} disabled={busy} onChange={(event) => setLogic(event.target.value as QuantSignalPool["logic"])}>
            {market==="CRYPTO" && <option value="MOMENTUM">放量突破 + 同向主动资金</option>}
            <option value="OR">{tr("Any signal", "任一信号", "任一訊號")}</option>
            <option value="AND">{tr("All signals", "全部信号", "全部訊號")}</option>
          </select>
        </label>
        {logic==="MOMENTUM"&&<p className="text-xs">放量突破与主动买卖倾斜或 CVD 脉冲须在同一闭盘时刻同向命中。MACD 仅辅助。</p>}
        <fieldset className="space-y-1" disabled={busy}>
          <legend className="text-xs text-ink-secondary">{tr("Member signals", "成员信号", "成員訊號")}</legend>
          {definitions.map((item) => <label key={item.id} className="flex min-h-10 items-center gap-2 text-sm">
            <input type="checkbox" checked={members.includes(item.id)}
              onChange={() => setMembers(members.includes(item.id) ? members.filter((member) => member !== item.id) : [...members, item.id])} />
            {item.signal_name}
          </label>)}
        </fieldset>
      </>}
      <label className="flex min-h-10 items-center gap-2 text-sm"><input type="checkbox" checked={enabled} disabled={busy}
        onChange={(event) => setEnabled(event.target.checked)} />{tr("Enabled", "启用", "啟用")}</label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={CONTROL} disabled={busy || !name.trim() || (kind === "pool" && !members.length)}>
          {busy ? tr("Saving…", "保存中…", "儲存中…") : tr("Save", "保存", "儲存")}
        </button>
        {id !== undefined && <details className="rounded-lg border border-hairline px-3">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm text-danger">{tr("Delete record", "删除记录", "刪除紀錄")}</summary>
          <button type="button" className={CONTROL + " mb-2 text-danger"} disabled={busy}
            onClick={() => void mutate("delete", { id, kind: kind === "signal" ? "signal" : "pool" })}>
            {tr("Delete", "删除", "刪除")} {name}
          </button>
        </details>}
      </div>
      {status && <p role="status" className="text-sm">{status}</p>}
      {error && <p role="alert" className="break-words text-sm text-danger">{error}</p>}
    </form>
    </div>
  </section>;
}

function SignalAnalysis({ tr, venue, symbol, definitions, pools, instrumentId, poolId }: {
  poolId?:number;
  tr: Language; venue: QuantSignalVenue; symbol: string; definitions: QuantSignalDefinition[]; pools: QuantSignalPool[];
  instrumentId?: string;
}) {
  const market = useQuantMarket();
  const [metric, setMetric] = useState("cvd");
  const [period, setPeriod] = useState("3m");
  const [days, setDays] = useState("7");
  const [target, setTarget] = useState(poolId?"pool:"+poolId:"");
  const [analysis, setAnalysis] = useState<AnalysisResult>();
  const [replay, setReplay] = useState<ReplayResult>();
  const [cursor,setCursor]=useState<number|null>(null);
  const [playing,setPlaying]=useState(false);
  const [speed,setSpeed]=useState(1);
  const count=replay?.items?.length??0;
  const [chartEnd,setChartEnd]=useState<number|null>(null);
  const chartPeriod:QuantPeriod=Number(days)>7?"4h":Number(days)>3?"1h":"15m";
  const chart=useQuantQuery<QuantMarketChart>(chartEnd!==null&&!instrumentId?"/api/quant/market/chart?"+new URLSearchParams({source:venue,symbol,period:chartPeriod,end_time:String(chartEnd)}):null,0,CHART_ROWS);
  const shownEvents=replay?.items?.slice(0,cursor===null?undefined:cursor+1)??[];
  const width=chartPeriod==="4h"?14400:chartPeriod==="1h"?3600:900;
  const cutoff=cursor===null?chartEnd:replay?.items?.[cursor]?.time??chartEnd;
  const equityChart = useQuantQuery<QuantEquityInstrumentData>(
    instrumentId && chartEnd !== null ? "/api/quant/market/instrument-data?" + new URLSearchParams({
      market_type: "US_EQUITY", instrument_id: instrumentId, end_time: String(chartEnd), minutes: "1440",
    }) : null, 0, ["klines", "flows"] as const,
  );
  const visibleBars=chart?.data?.klines.filter(bar=>cutoff!==null&&bar.timestamp+width<=cutoff)??[];

  useEffect(()=>{if(!playing||cursor===null||cursor>=count-1)return;const timer=setTimeout(()=>setCursor(cursor+1),1000/speed);return()=>clearTimeout(timer);},[playing,cursor,count,speed]);
  useEffect(()=>{if(cursor===null||cursor>=count-1)setPlaying(false);},[cursor,count]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const time = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "short" });
  const number = new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 5 });

  async function run(action: "analysis" | "replay") {
    setBusy(action); setError("");
    const end = Math.floor(Date.now() / 1000) - 5;
    const start = end - Number(days) * 86400;
    const scope = { symbol, source: venue, start, end, market_type: market };
    try {
      if (action === "analysis") {
        setAnalysis(undefined);
        const query = new URLSearchParams({ symbol, source: venue, start: String(start), end: String(end), metric, period, market_type: market });
        setAnalysis(await api<AnalysisResult>("/api/quant/signals/analysis?" + query, { timeoutMs: 40_000 }));
      } else {
        setReplay(undefined);setChartEnd(null);setPlaying(false);setCursor(null);
        const [kind, id] = target.split(":");
        setReplay(await api<ReplayResult>("/api/quant/signals/replay", { method: "POST", timeoutMs: 40_000,
          body: JSON.stringify({ ...scope, [kind === "pool" ? "pool_id" : "signal_id"]: Number(id) }) }));
        setChartEnd(end);
      }
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally { setBusy(""); }
  }

  return <section className={SECTION}>
    <h3 className="font-semibold text-ink">{symbol} · 指标分析与闭盘回放</h3>
    <div className="flex flex-wrap items-end gap-3">
      <label className={LABEL}>{tr("Metric", "指标", "指標")}
        <input name="metric" list="signal-metrics" className={CONTROL} value={metric} maxLength={100} disabled={!!busy}
          onChange={(event) => { setMetric(event.target.value); setAnalysis(undefined); }} />
        <datalist id="signal-metrics">{Object.entries(market==="CRYPTO"?metrics:commonMetrics).map(([k,v])=><option key={k} value={k}>{v}</option>)}</datalist>
      </label>
      <label className={LABEL}>分析周期
        <select className={CONTROL} value={period} disabled={!!busy} onChange={(event) => { setPeriod(event.target.value); setAnalysis(undefined); }}>
          {periods.map((value) => <option key={value}>{value}</option>)}
        </select>
      </label>
      <label className={LABEL}>{tr("Days", "天数", "天數")}
        <select className={CONTROL} value={days} disabled={!!busy} onChange={(event) => { setDays(event.target.value); setAnalysis(undefined); setReplay(undefined); }}>
          {[1, 3, 7, 14, 30].map((value) => <option key={value} value={value}>{number.format(value)}</option>)}
        </select>
      </label>
      <button type="button" className={CONTROL} disabled={!!busy || !metric.trim()} onClick={() => void run("analysis")}>{tr("Analyze", "分析", "分析")}</button>
      <label className={LABEL}>{tr("Signal or pool", "信号或信号池", "訊號或訊號池")}
        <select className={CONTROL} value={target} disabled={!!busy} onChange={(event) => { setTarget(event.target.value); setReplay(undefined); }}>
          <option value="">—</option>
          {definitions.map((item) => <option value={"signal:" + item.id} key={"signal:" + item.id}>{item.signal_name}</option>)}
          {pools.map((item) => <option value={"pool:" + item.id} key={"pool:" + item.id}>{item.pool_name}</option>)}
        </select>
      </label>
      <button type="button" className={CONTROL} disabled={!!busy || !target} onClick={() => void run("replay")}>闭盘回放</button>
    </div>
    <p className="text-xs text-ink-secondary">闭盘回放使用当前规则和历史行情，不唤醒投资负责人。原始触发可在记录中按当时规则核对。</p>
    {busy && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
    {(error || analysis?.reason || replay?.reason) && <p role="alert" className="text-sm text-danger">{error || analysis?.reason || replay?.reason}</p>}
    {analysis?.state === "NO_DATA" || replay?.state === "NO_DATA"
      ? <p className="text-sm text-ink-secondary">{tr("No observations in this window.", "所选区间暂无观测。", "所選區間暫無觀測。")}</p> : null}
    {analysis?.statistics && <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <div><dt className="text-xs text-ink-secondary">{tr("Samples", "样本数", "樣本數")}</dt><dd>{number.format(analysis.sample_count ?? 0)}</dd></div>
      {Object.entries(analysis.statistics).map(([name, value]) => <div key={name}>
        <dt className="text-xs text-ink-secondary" translate="no">{name}</dt><dd className="tabular-nums">{number.format(value)}</dd>
      </div>)}
    </dl>}
    {replay?.coverage && <div className="space-y-1 text-xs">
      <p>有效窗口 {replay.samples} · 命中 {replay.raw} · 合并 {replay.merged} · 冷却后 {replay.total}</p>
      {replay.coverage.map(row=><p key={row.signal_id}>
        {metrics[row.metric]??row.metric} · {row.period} · 样本 {row.samples} · 缺 {row.missing}
      </p>)}
    </div>}
    {replay?.state === "AVAILABLE" && <div className="space-y-2 text-sm">
      {count>0&&<div className="flex flex-wrap items-center gap-2">
        <button type="button" className={CONTROL} onClick={()=>{if(playing){setPlaying(false);return;}if(cursor===null||cursor>=count-1)setCursor(0);setPlaying(true);}}>{playing?tr("Pause","暂停","暫停"):tr("Play","播放","播放")}</button>
        <button type="button" className={CONTROL} disabled={cursor===null||cursor===0} onClick={()=>{setPlaying(false);setCursor(Math.max(0,(cursor??0)-1));}}>‹</button>
        <button type="button" className={CONTROL} disabled={cursor===count-1} onClick={()=>{setPlaying(false);setCursor(Math.min(count-1,(cursor??-1)+1));}}>›</button>
        <input type="range" aria-label={tr("Replay position","回放位置","回放位置")} min={0} max={Math.max(0,count-1)} value={cursor??count-1} onChange={event=>{setPlaying(false);setCursor(Number(event.target.value));}}/>
        <select className={CONTROL} aria-label={tr("Playback speed","播放速度","播放速度")} value={speed} onChange={event=>setSpeed(Number(event.target.value))}>{[1,2,4].map(n=><option key={n} value={n}>{n}×</option>)}</select>
        <button type="button" className={CONTROL} onClick={()=>{setPlaying(false);setCursor(null);}}>{tr("All returned events","全部返回事件","全部返回事件")}</button>
        <span>{cursor===null?count:cursor+1}/{count}</span>
      </div>}
      {chart?.error&&<p className="text-sm text-danger">{chart.error}</p>}
      {equityChart?.error && <p className="text-sm text-danger">{equityChart.error}</p>}
      {equityChart?.data && cutoff !== null && <EquityCandlesChart
        klines={equityChart.data.klines.filter((bar) => bar.timestamp + 60 <= cutoff)}
        flows={equityChart.data.flows.filter((row) => row.timestamp + 60 <= cutoff)}
        locale={intlLocale()} onInspect={ignoreInspect}
        label={tr("Benchmark candles (last 24 hours)", "基准 K 线（最近 24 小时）", "基準 K 線（最近 24 小時）")} />}
      {chart?.data&&visibleBars.length>0&&<MarketChart data={{...chart.data,klines:visibleBars,indicators:{},cvd:[]}}
        type="candles" overlays={[]} markers={false} log={false} levels={[]} onInspect={ignoreInspect}
        label={tr("Closed signal replay chart","闭合信号回放行情","閉合訊號回放行情")} locale={intlLocale()} signalTimes={shownEvents.map(item=>item.time)}/>}
      {chart?.data&&<p className="text-xs text-ink-secondary">{tr("Chart covers stored closed candles only; signals outside this chart range are retained in the event list.","图表仅覆盖已保存闭合K线，超出范围的信号仍保留在事件列表。","圖表僅涵蓋已儲存閉合K線，超出範圍的訊號仍保留於事件清單。")}</p>}
      {count<(replay.total??0)&&<p className="text-xs text-ink-secondary">{tr("Playback is limited to the first 250 returned events.","回放限于前250条返回事件。","回放限於前250條返回事件。")}</p>}
      {replay.items?.slice(0,cursor===null?undefined:cursor+1).map((item) => <details key={item.time} open={cursor!==null&&item.time===replay.items?.[cursor]?.time||undefined}>
        <summary className="cursor-pointer">{time.format(item.time * 1000)}</summary>
        <SignalEvidence matches={item.matches} level={item.level}/>
      </details>)}
    </div>}
  </section>;
}
