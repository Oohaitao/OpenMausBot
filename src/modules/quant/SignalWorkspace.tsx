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
import type { QuantEquityInstrumentData, QuantMarketChart, QuantPeriod } from "../../../shared/quant-market";
import { QuantKpiTile, QuantPageBanner } from "./quant-ui";

const CATALOG = ["signals", "pools"] as const;
const HISTORY = ["items"] as const;
const STATES = [] as const;
const CHART_ROWS = ["klines", "cvd"] as const;
const ignoreInspect = () => {};
const CONTROL = "min-h-10 rounded-lg border border-hairline bg-control px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";
const LABEL = "flex min-w-0 flex-col gap-1 text-xs text-ink-secondary";
const SECTION = "qx-card space-y-3 p-4";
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
  const locale = intlLocale();
  const language = locale.toLowerCase();
  const tr: Language = (en, zh, tw) => language.startsWith("zh")
    ? language.includes("tw") || language.includes("hant") ? tw : zh : en;
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const limit = 30;
  const normalized = symbol.trim().toUpperCase();
  const valid = normalized === "" || /^[A-Z0-9][A-Z0-9:._/-]{0,19}$/.test(normalized);
  const catalog = useQuantQuery<QuantSignalCatalog>(`/api/quant/signals/catalog?market_type=${market}`, revision, CATALOG);
  const baselines = catalog?.data?.baselines?.[venue];
  const baseline = baselines?.[normalized];
  const historyQuery = new URLSearchParams({ market_type: market, source: venue, limit: String(limit), offset: String(page * limit) });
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

  const enabledPools = pools.filter((p) => p.enabled).length;

  return <section className="mx-auto max-w-7xl space-y-4">
    <QuantPageBanner
      icon={<Radio size={20} aria-hidden="true" />}
      title={tr("Signal System", "信号系统", "信號系統")}
      badge={tr("Mainnet Real-Time", "主网实时计算", "主網即時計算")}
      subtitle={tr(
        "Multi-condition signal pools, live trigger stream, historical K-line replay, and agent routing.",
        "多条件信号池编排、实时触发监控与历史 K 线回放验证，直接驱动策略与智能体协作。",
        "多條件信號池編排、即時觸發監控與歷史 K 線回放驗證。",
      )}
      actions={
        <button type="button" className={CONTROL + " inline-flex items-center gap-1.5 hover:bg-raised"} onClick={() => refresh((value) => value + 1)}>
          <RefreshCw size={14} aria-hidden="true" />{tr("Refresh", "刷新", "重新整理")}
        </button>
      }
    />
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <QuantKpiTile label={tr("Active Pools", "活跃信号池", "活躍信號池")} value={`${enabledPools} / ${pools.length}`} tone="mint" />
      <QuantKpiTile label={tr("Signal Rules", "信号规则数", "信號規則數")} value={definitions.length} tone="cyan" />
      <QuantKpiTile label={tr("7-Day Triggers", "近 7 日触发", "近 7 日觸發")} value={stats?.data?.total ?? "—"} tone="violet" />
      <QuantKpiTile label={tr("Mean Confidence", "平均置信度", "平均信心度")} value={stats?.data?.average_confidence == null ? "—" : `${stats.data.average_confidence.toFixed(1)}%`} tone="amber" />
    </div>
    <div className="qx-card flex flex-wrap gap-3 p-3.5">
      <label className={LABEL}>{tr("Exchange", "交易所", "交易所")}
        <select className={CONTROL} value={venue}
          onChange={(event) => { setStatTarget("");setVenue(event.target.value as QuantSignalVenue); if (equity) setSymbol(""); setPage(0); }}>
          <option value="hyperliquid">Hyperliquid</option><option value="binance">Binance</option>
        </select>
      </label>
      <label className={LABEL}>{tr("Symbol", "标的", "標的")}
        {equity ? <select className={CONTROL} value={symbol} onChange={(event) => { setSymbol(event.target.value); setPage(0); }}>
          <option value="">{tr("All symbols", "全部标的", "全部標的")}</option>
          {Object.entries(baselines ?? {}).map(([key, item]) => <option key={key} value={key}>{item.venue_symbol}</option>)}
        </select> : <input className={CONTROL} name="signalSymbol" autoComplete="off" maxLength={20} spellCheck={false} value={symbol} aria-invalid={!valid}
          onChange={(event) => { setSymbol(event.target.value); setPage(0); }} />}
      </label>
    </div>
    {!valid && <p role="alert" className="text-sm text-danger">{tr("Enter a valid symbol.", "请输入有效标的。", "請輸入有效標的。")}</p>}
    {catalog?.error && <p className="text-sm text-danger" role="alert">{catalog.error}</p>}
    {!catalog && <p className="text-sm text-ink-secondary" role="status">{t("factor.loading")}</p>}
    {catalog?.data && <SignalConfiguration key={venue} tr={tr} venue={venue} definitions={definitions}
      pools={pools} changed={() => refresh((value) => value + 1)} />}
    {!equity && venue === "hyperliquid" && <p className="text-sm text-ink-secondary" role="status">
      {tr("Wallet tracking", "钱包追踪", "錢包追蹤")}{" · "}
      {wallet?.error ?? walletStates[wallet?.data?.state ?? "unknown"] ?? wallet?.data?.state}
      {!!wallet?.data?.last_event_at && <>{" · "}
        <time dateTime={new Date(wallet.data.last_event_at * 1000).toISOString()}>{dates.format(wallet.data.last_event_at * 1000)}</time>
      </>}
    </p>}
    {catalog?.data && valid && normalized && (!equity || baseline) && <SignalAnalysis key={venue + normalized} tr={tr} venue={venue} symbol={normalized}
      instrumentId={baseline?.instrument_id}
      definitions={definitions} pools={pools.filter((item) => item.source_type === "market_signals")} />}
    {!equity&&valid&&normalized&&<AssistantReports kind="signal" source={venue} symbol={normalized} onSaved={()=>refresh(n=>n+1)}/>}
    <section className={SECTION}>
      <h3 className="font-semibold">{tr("Seven-day trigger statistics","最近七日触发统计","最近七日觸發統計")}</h3>
      <select className={CONTROL} aria-label={tr("Filter signal","筛选信号","篩選訊號")} value={statTarget} onChange={event=>setStatTarget(event.target.value)}>
        <option value="">{tr("All signals","所有信号","所有訊號")}</option>
        {definitions.map(item=><option key={"signal:"+item.id} value={"signal:"+item.id}>{item.signal_name}</option>)}
        {pools.map(item=><option key={"pool:"+item.id} value={"pool:"+item.id}>{item.pool_name}</option>)}
      </select>
      {stats?.error&&<p className="text-danger text-sm" role="alert">{stats.error}</p>}
      {stats?.data&&<>
        <p className="text-sm tabular-nums">{tr("Triggers","触发次数","觸發次數")} {stats.data.total} · {tr("Mean recorded confidence","平均已记录置信度","平均已記錄信心度")} {stats.data.average_confidence===null?"—":stats.data.average_confidence.toFixed(1)+"%"} ({stats.data.confidence_samples})</p>
        <div className="grid grid-cols-7 gap-2 items-end">{stats.data.items.map(item=><div key={item.day} className="text-center text-xs">
          <div className="tabular-nums">{item.count}</div><div className="h-20 flex items-end justify-center"><div className="bg-accent rounded-t w-3/4" style={{height:100*item.count/Math.max(1,...stats.data!.items.map(row=>row.count))+"%"}}/></div><span>{item.day.slice(5)}</span>
        </div>)}</div>
        <p className="text-xs text-ink-secondary">{tr("UTC days. No forward return is estimated.","按 UTC 日统计，不估算未来收益。","按 UTC 日統計，不估算未來收益。")}</p>
      </>}
    </section>
    {!equity && <section className={SECTION}>
      <h3 className="font-semibold">{tr("Account signal pool bindings","账户信号池关联","帳戶訊號池關聯")}</h3>
      <p className="text-xs text-ink-secondary">{tr("Classic execution remains with Alpha-X. Edit bindings in AI Trader settings.","Classic 执行仍归 Alpha-X，关联配置在 AI Trader 中修改。","Classic 執行仍歸 Alpha-X，關聯設定在 AI Trader 中修改。")}</p>
      {bindings?.error&&<p className="text-danger text-sm">{bindings.error}</p>}
      {bindings?.data?.items.map(item=><div key={item.account_id} className="border-t border-hairline pt-2 text-sm">
        <strong>{item.name}</strong> · {item.signal_pool_ids.map(id=>pools.find(pool=>pool.id===id)?.pool_name??String(id)).join(" / ")||"—"}
        <p className="text-xs text-ink-secondary">{item.trigger_interval}s · {item.price_threshold} · {item.enabled==="true"?tr("Enabled","已启用","已啟用"):tr("Disabled","已停用","已停用")}</p>
      </div>)}
    </section>}
    <details className={SECTION}>
      <summary className="cursor-pointer font-semibold text-ink">{tr("Current conditions", "当前触发状态", "目前觸發狀態")}</summary>
      {snapshot?.error && <p role="alert" className="text-sm text-danger">{snapshot.error}</p>}
      {snapshot && !snapshot.error && !snapshot.data?.observed_at && <p className="text-sm text-ink-secondary">
        {tr("No signal worker observations are available.", "暂无信号进程观测记录。", "暫無訊號程序觀測紀錄。")}
      </p>}
      {!!snapshot?.data?.observed_at && <p className="text-xs text-ink-secondary">
        {dates.format(snapshot.data.observed_at * 1000)}
      </p>}
      <ul className="divide-y divide-hairline">
        {Object.entries(snapshot?.data?.states ?? {}).filter(([, item]) => !normalized || item.symbol === normalized)
          .map(([key, item]) => <li key={key} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <span className="break-words">
              {item.signal_id ? definitions.find((row) => row.id === item.signal_id)?.signal_name ?? key
                : pools.find((row) => row.id === item.pool_id)?.pool_name ?? key}
              {" · "}<span translate="no">{item.symbol}</span>
            </span>
            <span className="text-ink-secondary">{item.is_active
              ? tr("Condition met", "条件满足", "條件符合") : tr("Condition not met", "条件未满足", "條件未符合")}</span>
          </li>)}
      </ul>
    </details>
    <section className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Trigger history", "触发历史", "觸發歷史")}</h3>
      {history?.error && <p role="alert" className="text-sm text-danger">{history.error}</p>}
      {valid && !history && <p className="text-sm text-ink-secondary" role="status">{t("factor.loading")}</p>}
      {history?.data?.items.length === 0 && <p className="text-sm text-ink-secondary">
        {tr("No trigger records match these filters.", "没有符合筛选条件的触发记录。", "沒有符合篩選條件的觸發紀錄。")}
      </p>}
      <div className="divide-y divide-hairline">
        {history?.data?.items.map((item) => <details className="py-2" key={item.id}>
          <summary className="cursor-pointer break-words text-sm">
            {item.triggered_at && <time dateTime={item.triggered_at}>{dates.format(new Date(item.triggered_at))}</time>}
            {" · "}<span translate="no">{item.symbol}</span>
            {item.signal_name && " · " + item.signal_name}{item.pool_name && " · " + item.pool_name}
          </summary>
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-raised p-3 text-xs">
            {JSON.stringify({ trigger_value: item.trigger_value, market_regime: item.market_regime }, null, 2)}
          </pre>
        </details>)}
      </div>
      {(page > 0 || history?.data?.has_more) && <div className="flex flex-wrap gap-2">
        <button type="button" className={CONTROL} disabled={!page} onClick={() => setPage(page - 1)}>
          {tr("Previous", "上一页", "上一頁")}
        </button>
        <button type="button" className={CONTROL} disabled={!history?.data?.has_more} onClick={() => setPage(page + 1)}>
          {tr("Next", "下一页", "下一頁")}
        </button>
      </div>}
    </section>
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
