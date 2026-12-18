import { useEffect, useState, type FormEvent } from "react";
import { Radio, RefreshCw } from "lucide-react";
import type {
  QuantPageResult, QuantSignalCatalog, QuantSignalDefinition, QuantSignalEvent, QuantSignalPool, QuantSignalState, QuantSignalVenue,
} from "../../../shared/quant-news-signals";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { EquityCandlesChart, MarketChart } from "./MarketChart";
import { useQuantMarket } from "./location";
import { AssistantReports } from "./AssistantReports";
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
type ReplayResult = MutationResult & { total?: number; samples?: number; items?: Array<{time: number; matches: unknown[]}> };
type SignalStatistics={items:Array<{day:string;count:number}>;total:number;confidence_samples:number;average_confidence:number|null};
type SignalBindings={items:Array<{account_id:number;name:string;signal_pool_ids:number[];trigger_interval:number;price_threshold:number;enabled:string;scheduled_trigger_enabled:boolean}>};
type AnalysisResult = MutationResult & { sample_count?: number; statistics?: Record<string, number> };

export function SignalWorkspace() {
  const market = useQuantMarket();
  const equity = market === "US_EQUITY";
  const [venue, setVenue] = useState<QuantSignalVenue>(equity ? "binance" : "hyperliquid");
  const [symbol, setSymbol] = useState("");
  const [revision, refresh] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const locale = intlLocale();
  const language = locale.toLowerCase();
  const tr: Language = (en, zh, tw) => language.startsWith("zh")
    ? language.includes("tw") || language.includes("hant") ? tw : zh : en;
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const normalized = symbol.trim().toUpperCase();
  const valid = normalized === "" || /^[A-Z0-9][A-Z0-9:._/-]{0,19}$/.test(normalized);
  const catalog = useQuantQuery<QuantSignalCatalog>(`/api/quant/signals/catalog?market_type=${market}`, revision, CATALOG);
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
    !equity && venue === "hyperliquid" ? "/api/quant/signals/wallet-status" : null, revision, STATES, 15_000);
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
  const bindings=useQuantQuery<SignalBindings>(equity ? null : "/api/quant/signals/account-bindings?source="+venue,revision,HISTORY);
  const definitions = catalog?.data?.signals.filter((item) => item.exchange === venue) ?? [];
  const pools = catalog?.data?.pools.filter((item) => item.exchange === venue) ?? [];

  const [selectedPoolId, setSelectedPoolId] = useState<number>();
  const [rightTab, setRightTab] = useState<"rules" | "stats" | "bindings">("rules");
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

  return <section className="qx-page qx-page-fit">
    {/* Prototype Top Context Strip matching v17_07_signal_system.png */}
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
          {showConfig ? tr("Back to Monitor", "返回信号监控", "返回信號監控") : `+ ${tr("Manage Signals & Pools", "新建信号 / 信号池", "新建信號 / 信號池")}`}
        </button>
        <button type="button" className={CONTROL + " inline-flex items-center gap-1.5 hover:bg-raised"} onClick={() => refresh((value) => value + 1)}>
          <RefreshCw size={13} aria-hidden="true" />{tr("Refresh", "刷新", "重新整理")}
        </button>
      </div>
    </header>

    {!valid && <p role="alert" className="shrink-0 text-xs text-danger">{tr("Enter a valid symbol.", "请输入有效标的。", "請輸入有效標的。")}</p>}
    {catalog?.error && <p className="shrink-0 text-xs text-danger" role="alert">{catalog.error}</p>}

    {showConfig && catalog?.data ? (
      <div className="min-h-0 flex-1 overflow-auto">
        <SignalConfiguration key={venue} tr={tr} venue={venue} definitions={definitions} pools={pools} changed={() => refresh((value) => value + 1)} />
      </div>
    ) : (
    /* Prototype Exact 3-Column Dark Command Workspace */
    <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[clamp(230px,18cqw,310px)_minmax(0,1fr)_clamp(300px,24cqw,420px)]">
      {/* Left Column: Signal Pools List */}
      <aside className="qx-card flex min-h-0 flex-col overflow-hidden">
        <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3.5 py-2.5">
          <h3 className="text-sm font-semibold text-ink">{tr("Signal Pools", "信号池列表", "信號池列表")} ({pools.length})</h3>
          <span className="text-xs text-ink-tertiary" translate="no">{venue}</span>
        </div>
        <div className="min-h-0 flex-1 space-y-2 overflow-auto p-2.5">
          {pools.length > 0 ? pools.map((pool) => {
            const active = activePool?.id === pool.id;
            return (
              <button
                key={pool.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedPoolId(pool.id)}
                className={`block w-full rounded-xl border p-2.5 text-start transition hover:bg-raised ${active ? "border-accent bg-raised shadow-[0_0_14px_rgba(19,186,255,0.2)]" : "border-hairline bg-control"}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <strong className="truncate text-xs font-semibold text-ink sm:text-[13px]">{pool.pool_name}</strong>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${pool.enabled ? "bg-success/20 text-success" : "bg-raised text-ink-tertiary"}`}>
                    {pool.enabled ? "ON" : "OFF"}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-ink-tertiary">
                  <span className="rounded border border-accent-border/40 bg-raised px-1.5 py-0.5 font-semibold text-accent-text">{pool.logic}</span>
                  <span>{pool.signal_ids.length} {tr("rules", "条规则", "條規則")}</span>
                  <span className="truncate" translate="no">{pool.symbols.slice(0, 3).join("/") || "ALL"}</span>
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

      {/* Center Column: Live Signal Trigger Feed */}
      <section className="qx-card flex min-h-0 min-w-0 flex-col overflow-hidden">
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-ink">{tr("Live Signal Trigger Feed", "实时信号触发流", "即時信號觸發流")}</h3>
            <span className="inline-flex items-center gap-1.5 text-xs text-success">
              <span className="inline-block size-2 rounded-full bg-success" />{tr("Listening", "实时监听中", "即時監聽中")}
            </span>
          </div>
          {!equity && venue === "hyperliquid" && (
            <span className="text-[11px] text-ink-tertiary">
              {tr("Wallet:", "钱包追踪:", "錢包追蹤:")} {wallet?.error ?? walletStates[wallet?.data?.state ?? "unknown"] ?? wallet?.data?.state}
            </span>
          )}
        </div>

        <div className="shrink-0 flex flex-wrap items-center gap-2 border-b border-hairline bg-panel/40 px-3.5 py-2 text-xs">
          <select aria-label={tr("Exchange", "交易所", "交易所")} className="min-h-8 rounded-md border border-hairline bg-control px-2.5 text-xs text-ink" value={venue}
            onChange={(event) => { setStatTarget(""); setVenue(event.target.value as QuantSignalVenue); if (equity) setSymbol(""); setPage(0); }}>
            <option value="hyperliquid">Hyperliquid</option><option value="binance">Binance</option>
          </select>
          {equity ? (
            <select aria-label={tr("Symbol", "标的", "標的")} className="min-h-8 min-w-40 flex-1 rounded-md border border-hairline bg-control px-2.5 text-xs text-ink" value={symbol}
              onChange={(event) => { setSymbol(event.target.value); setPage(0); }}>
              <option value="">{tr("All symbols", "全部标的", "全部標的")}</option>
              {Object.entries(baselines ?? {}).map(([key, item]) => <option key={key} value={key}>{item.venue_symbol}</option>)}
            </select>
          ) : (
            <input className="min-h-8 min-w-40 flex-1 rounded-md border border-hairline bg-control px-2.5 text-xs text-ink" name="signalSymbol" autoComplete="off" maxLength={20} spellCheck={false}
              placeholder={tr("Filter symbol (e.g. BTC)...", "筛选品种 (如 BTC)...", "篩選品種...")} value={symbol} aria-invalid={!valid}
              onChange={(event) => { setSymbol(event.target.value); setPage(0); }} />
          )}
        </div>

        {history?.error && <p role="alert" className="shrink-0 px-3.5 py-1.5 text-xs text-danger">{history.error}</p>}

        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full text-start text-xs">
            <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
              <tr>
                <th className="px-3 py-2 text-start">{tr("Time", "触发时间", "觸發時間")}</th>
                <th className="px-3 py-2 text-start">{tr("Pool / Signal", "信号池 / 信号", "信號池 / 信號")}</th>
                <th className="px-3 py-2 text-start">{tr("Symbol", "品种", "品種")}</th>
                <th className="px-3 py-2 text-start">{tr("Regime", "市场状态", "市場狀態")}</th>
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
                      {item.pool_name || item.signal_name || "—"}
                      {item.pool_name && item.signal_name && <span className="block text-[11px] font-normal text-ink-tertiary">{item.signal_name}</span>}
                    </td>
                    <td className="px-3 py-2 font-mono text-accent-text" translate="no">{item.symbol}</td>
                    <td className="max-w-44 truncate px-3 py-2 text-ink-secondary" translate="no">{typeof item.market_regime === "string" ? item.market_regime : item.market_regime ? JSON.stringify(item.market_regime) : "—"}</td>
                  </tr>
                );
              }) : (
                <tr><td colSpan={4} className="p-8 text-center text-ink-tertiary">{valid && !history ? t("factor.loading") : tr("No trigger records match these filters.", "暂无匹配触发记录。", "暫無匹配觸發記錄。")}</td></tr>
              )}
            </tbody>
          </table>
        </div>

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
          hasMore={Boolean(history?.data?.has_more)}
          onPageChange={setPage}
          onPageSizeChange={(n) => { setPageSize(n); setPage(0); }}
          note={`${historyItems.length} ${tr("rows loaded", "条本页数据", "條本頁資料")}`}
        />
      </section>

      {/* Right Column: Selected Signal Pool Rules, Replay & Stats */}
      <aside className="qx-card flex min-h-0 flex-col gap-2.5 overflow-hidden p-3.5">
        <div className="shrink-0 flex items-center justify-between border-b border-hairline pb-2">
          <h3 className="truncate text-sm font-semibold text-ink">{activePool?.pool_name ?? tr("Pool Detail & Replay", "信号池详情与回放", "信號池詳情與回放")}</h3>
          {activePool && <span className={`shrink-0 text-xs font-medium ${activePool.enabled ? "text-success" : "text-ink-tertiary"}`}>{activePool.enabled ? tr("Enabled", "已启用", "已啟用") : tr("Paused", "已暂停", "已暫停")}</span>}
        </div>

        <div className="shrink-0 grid grid-cols-3 gap-1 border-b border-hairline pb-2 text-xs">
          {([
            ["rules", tr("Rules & Replay", "规则与回放", "規則與回放")],
            ["stats", tr("7d Stats", "7日统计", "7日統計")],
            ["bindings", tr("Bindings", "账户关联", "帳戶關聯")],
          ] as const).map(([id, label]) => (
            <button key={id} type="button" onClick={() => setRightTab(id)}
              className={`rounded-md py-1.5 font-medium transition ${rightTab === id ? "qx-pill-active" : "text-ink-secondary hover:bg-raised hover:text-ink"}`}>
              {label}
            </button>
          ))}
        </div>

        <div className="min-h-0 flex-1 overflow-auto pe-0.5">
        {rightTab === "rules" && (
          <div className="space-y-2.5 text-xs">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-ink-secondary">
                <span>{tr("Condition Rule Chain", "组合规则链路", "組合規則鏈路")}</span>
                {activePool && <span className="font-mono text-accent-text">{tr("Logic", "逻辑", "邏輯")}: {activePool.logic}</span>}
              </div>
              {activePoolSignals.length > 0 ? activePoolSignals.map((sig, idx) => (
                <div key={sig.id} className="flex items-start gap-2 rounded-lg border border-hairline bg-control p-2">
                  <span className="grid size-5 shrink-0 place-items-center rounded-full border border-accent text-[11px] font-semibold text-accent-text">{idx + 1}</span>
                  <div className="min-w-0">
                    <p className="font-semibold text-ink">{sig.signal_name}</p>
                    {sig.description && <p className="mt-0.5 text-[11px] text-ink-secondary">{sig.description}</p>}
                  </div>
                </div>
              )) : (
                <p className="rounded-lg border border-hairline bg-control p-2.5 text-center text-ink-tertiary">
                  {tr("Select a pool on the left to inspect its numbered signal rule chain.", "选择左侧信号池查看规则链路与触发条件。", "選擇左側信號池檢視規則鏈路。")}
                </p>
              )}
            </div>

            {catalog?.data && valid && normalized && (!equity || baseline) ? (
              <SignalAnalysis key={venue + normalized} tr={tr} venue={venue} symbol={normalized}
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
            {!equity && valid && normalized && <AssistantReports kind="signal" source={venue} symbol={normalized} onSaved={() => refresh((n) => n + 1)} />}
          </div>
        )}

        {rightTab === "bindings" && (
          <div className="space-y-2.5 text-xs">
            {bindings?.error && <p className="text-danger">{bindings.error}</p>}
            {bindings?.data?.items.length ? bindings.data.items.map((item) => (
              <div key={item.account_id} className="rounded-lg border border-hairline bg-control p-2.5">
                <strong className="text-ink">{item.name}</strong>
                <p className="mt-1 text-ink-secondary">{item.signal_pool_ids.map((id) => pools.find((p) => p.id === id)?.pool_name ?? String(id)).join(" / ") || "—"}</p>
                <p className="mt-1 text-[11px] text-ink-tertiary">{item.trigger_interval}s · {item.price_threshold} · {item.enabled === "true" ? tr("Enabled", "已启用", "已啟用") : tr("Disabled", "已停用", "已停用")}</p>
              </div>
            )) : <p className="py-4 text-center text-ink-tertiary">{tr("No account bindings yet.", "暂无账户绑定记录。", "暫無帳戶綁定記錄。")}</p>}

            <details className="rounded-lg border border-hairline bg-control p-2.5">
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
                      <span className={status === "ACTIVE" ? "shrink-0 text-success" : "shrink-0 text-ink-secondary"}>{conditionLabels[status]}</span>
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

function SignalConfiguration({ tr, venue, definitions, pools, changed }: {
  tr: Language; venue: QuantSignalVenue; definitions: QuantSignalDefinition[]; pools: QuantSignalPool[];
  changed: () => void;
}) {
  const market = useQuantMarket();
  const [kind, setKind] = useState<"signal" | "pool" | "wallet">("signal");
  const [id, setId] = useState<number>();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [conditions, setConditions] = useState("");
  const [symbols, setSymbols] = useState("");
  const [addresses, setAddresses] = useState("");
  const [eventTypes, setEventTypes] = useState("");
  const [members, setMembers] = useState<number[]>([]);
  const [logic, setLogic] = useState<"AND" | "OR">("OR");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  function clear(mode: "signal" | "pool" | "wallet") {
    setKind(mode); setId(undefined); setName(""); setDescription(""); setConditions("");
    setSymbols(""); setMembers([]); setLogic("OR"); setEnabled(true); setError(""); setStatus("");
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
    setAddresses(item.source_config?.addresses?.join(", ") ?? "");
    setEventTypes(item.source_config?.event_types?.join(", ") ?? "");
  }

  async function mutate(path: string, body: object) {
    setBusy(true); setError(""); setStatus("");
    try {
      const result = await api<MutationResult>("/api/quant/signals/" + path, { method: "POST", body: JSON.stringify({ ...body, market_type: market }) });
      if (result.state === "UNAVAILABLE") setError(result.reason ?? t("quant.unavailable"));
      else {
        if (result.state === "DELETED") clear(kind);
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
      void mutate("pool", { id, pool_name: name, signal_ids: [], symbols: [], logic, enabled, exchange: venue,
        source_type: "wallet_tracking",
        source_config: { addresses: addresses.split(/[\s,，]+/).filter(Boolean),
          event_types: eventTypes.split(/[\s,，]+/).filter(Boolean) },
      });
    } else {
      void mutate("pool", { id, pool_name: name, signal_ids: members, symbols: symbols.split(",").map((x) => x.trim()).filter(Boolean),
        logic, enabled, exchange: venue });
    }
  }

  return <section className={SECTION}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold text-ink">{tr("Signal definitions and pools", "信号定义和信号池", "訊號定義和訊號池")}</h3>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={CONTROL} disabled={busy} onClick={() => clear("signal")}>{tr("New signal", "新建信号", "新增訊號")}</button>
        <button type="button" className={CONTROL} disabled={busy} onClick={() => clear("pool")}>{tr("New pool", "新建信号池", "新增訊號池")}</button>
        {market === "CRYPTO" && venue === "hyperliquid" && <button type="button" className={CONTROL} disabled={busy} onClick={() => clear("wallet")}>
          {tr("New wallet pool", "新建钱包信号池", "新增錢包訊號池")}
        </button>}
      </div>
    </div>
    <ul className="divide-y divide-hairline">
      {definitions.map((item) => <li className="flex items-center justify-between gap-3 py-2 text-sm" key={"signal-" + item.id}>
        <div className="min-w-0 break-words">
          <p>{item.signal_name}</p>
          <p className="text-xs text-ink-secondary">{item.enabled ? tr("Enabled", "已启用", "已啟用") : tr("Disabled", "已停用", "已停用")}</p>
        </div>
        <button type="button" className={CONTROL} disabled={busy} onClick={() => editSignal(item)}>{tr("Edit", "编辑", "編輯")}</button>
      </li>)}
      {pools.map((item) => <li className="flex items-center justify-between gap-3 py-2 text-sm" key={"pool-" + item.id}>
        <div className="min-w-0 break-words">
          <p>{item.pool_name}</p><p className="text-xs text-ink-secondary" translate="no">
            {item.source_type === "market_signals" ? [item.logic, ...item.symbols].join(" · ")
              : item.source_type === "wallet_tracking" ? tr("Wallet tracking", "钱包追踪", "錢包追蹤") : item.source_type}
          </p>
        </div>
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
        <label className={LABEL}>{tr("Trigger condition (JSON)", "触发条件（JSON）", "觸發條件（JSON）")}
          <textarea className={CONTROL + " py-2 font-mono"} name="conditions" rows={4} required value={conditions} spellCheck={false}
            disabled={busy} onChange={(event) => setConditions(event.target.value)} />
        </label>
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
          <input className={CONTROL} name="symbols" value={symbols} disabled={busy} onChange={(event) => setSymbols(event.target.value)} />
        </label>
        <label className={LABEL}>{tr("Pool logic", "组合逻辑", "組合邏輯")}
          <select className={CONTROL} value={logic} disabled={busy} onChange={(event) => setLogic(event.target.value as "AND" | "OR")}>
            <option value="OR">{tr("Any signal", "任一信号", "任一訊號")}</option>
            <option value="AND">{tr("All signals", "全部信号", "全部訊號")}</option>
          </select>
        </label>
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
  </section>;
}

function SignalAnalysis({ tr, venue, symbol, definitions, pools, instrumentId }: {
  tr: Language; venue: QuantSignalVenue; symbol: string; definitions: QuantSignalDefinition[]; pools: QuantSignalPool[];
  instrumentId?: string;
}) {
  const market = useQuantMarket();
  const [metric, setMetric] = useState("cvd");
  const [period, setPeriod] = useState("15m");
  const [days, setDays] = useState("1");
  const [target, setTarget] = useState("");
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
    <h3 className="font-semibold text-ink">{tr("Analysis and replay", "指标分析与回测", "指標分析與回測")}</h3>
    <div className="flex flex-wrap items-end gap-3">
      <label className={LABEL}>{tr("Metric", "指标", "指標")}
        <input name="metric" className={CONTROL} value={metric} maxLength={100} disabled={!!busy}
          onChange={(event) => { setMetric(event.target.value); setAnalysis(undefined); }} />
      </label>
      <label className={LABEL}>{tr("Period", "周期", "週期")}
        <select className={CONTROL} value={period} disabled={!!busy} onChange={(event) => { setPeriod(event.target.value); setAnalysis(undefined); }}>
          {["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "12h", "1d"].map((value) => <option key={value}>{value}</option>)}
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
      <button type="button" className={CONTROL} disabled={!!busy || !target} onClick={() => void run("replay")}>{tr("Replay", "回测", "回測")}</button>
    </div>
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
    {replay?.state === "AVAILABLE" && <div className="space-y-2 text-sm">
      <p>{tr("Triggers", "触发次数", "觸發次數")} {number.format(replay.total ?? 0)}</p>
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
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-raised p-3 text-xs">
          {JSON.stringify(item.matches, null, 2)}
        </pre>
      </details>)}
    </div>}
  </section>;
}
