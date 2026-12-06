import { useEffect, useRef, useState } from "react";
import { RotateCw, Settings, Shield, Landmark, FlaskConical, Server } from "lucide-react";
import {
  QUANT_MARKET_TYPES, type QuantEquityBaseline, type QuantInstrument, type QuantMarketType,
} from "../../../shared/quant-market";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageActions, ToolPageHeader } from "@/components/ToolPageShell";
import { MessageBoundary } from "@/components/MessageBoundary";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import {
  QUANT_PAGES, QuantMarketContext, QuantThemeContext, quantHref, readSettingsSection,
  useQuantMarketState, useQuantPage, useQuantThemeState, type QuantPageId, type SettingsSection,
} from "./location";
import { FactorWorkspace } from "./FactorWorkspace";
import { CollectionWorkspace } from "./CollectionWorkspace";
import { StrategyWorkspace } from "./StrategyWorkspace";
import { MacroWorkspace } from "./MacroWorkspace";
import { SignalWorkspace } from "./SignalWorkspace";
import { QuantDiagnostics } from "./QuantDiagnostics";
import { QuantResearchSettings } from "./QuantResearchSettings";
import { AttributionWorkspace, ExchangeWorkspace, PortfolioWorkspace, RiskWorkspace } from "./TradingWorkspaces";
import { UsEquityFactorWorkspace, UsEquityMacroWorkspace, UsEquitySettingsWorkspace, UsEquityStrategyWorkspace } from "./UsEquityResearchWorkspaces";
import { UsEquityAttributionWorkspace, UsEquityExchangesWorkspace, UsEquityPortfolioWorkspace, UsEquityRiskWorkspace } from "./UsEquityTradingWorkspaces";
import { QuantAgentHall } from "./QuantAgentHall";
import { useQuantQuery } from "./query";
import { QuantPageBanner, QuantThemeAppearanceCard, QuantThemeQuickButton, qtr } from "./quant-ui";
import "./quant-theme.css";

const CONTROL = "min-h-10 rounded-lg border border-hairline bg-control px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

const MARKET_LABELS: Record<QuantMarketType, "quant.marketType.CRYPTO" | "quant.marketType.US_EQUITY"> = {
  CRYPTO: "quant.marketType.CRYPTO",
  US_EQUITY: "quant.marketType.US_EQUITY",
};

function pageLabel(page: QuantPageId): string {
  switch (page) {
    case "trader": return qtr("Trading Center", "交易中心", "交易中心");
    case "macro": return qtr("Macro Intelligence", "宏观情报", "宏觀情報");
    case "strategy": return qtr("Factor Strategy Lab", "因子策略实验室", "因子策略實驗室");
    case "factors": return qtr("Factor Library", "因子库", "因子庫");
    case "diagnostics": return qtr("System Logs", "系统日志", "系統日誌");
    case "attribution": return qtr("Attribution Analysis", "归因分析", "歸因分析");
    case "signals": return qtr("Signal System", "信号系统", "信號系統");
    case "collection": return qtr("Data Collection", "数据采集", "數據採集");
    case "settings": return qtr("System Settings", "系统设置", "系統設定");
    case "portfolio": return qtr("Data Dashboard", "数据看板", "數據看板");
  }
}

export function QuantPage() {
  const dispatch = useStoreDispatch();
  const back = useRef<HTMLButtonElement>(null);
  const page = useQuantPage();
  const [market, selectMarket] = useQuantMarketState();
  const themeState = useQuantThemeState();

  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);

  return (
    <QuantThemeContext.Provider value={themeState}>
      <div className="quant-shell flex h-full min-w-0 flex-1 flex-col" data-quant-theme={themeState.theme}>
        <ToolPage label={t("quant.title")}>
          <ToolPageHeader backLabel={t("automations.back")} backRef={back} onBack={() => dispatch({ type: "showChat" })}>
            <h1 className={TOOL_PAGE_TITLE}>{t("quant.title")}</h1>
            <ToolPageActions>
              <div role="group" aria-label={t("quant.marketScope")} className="qx-market-switch inline-flex rounded-full p-0.5">
                {QUANT_MARKET_TYPES.map((item) => (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={market === item}
                    onClick={() => selectMarket(item)}
                    className="min-h-8 rounded-full px-3.5 text-xs font-medium text-ink-secondary transition hover:text-ink focus-visible:outline-2 focus-visible:outline-focus sm:text-sm"
                  >
                    {t(MARKET_LABELS[item])}
                  </button>
                ))}
              </div>
            </ToolPageActions>
          </ToolPageHeader>
          <QuantMarketContext.Provider value={market}>
            <nav aria-label={t("quant.title")} className="qx-nav flex flex-wrap items-center gap-1.5 px-4 py-2 sm:px-6">
              {QUANT_PAGES.map((item) => (
                <a
                  key={item}
                  href={quantHref(item, undefined, market)}
                  aria-current={page === item ? "page" : undefined}
                  className="qx-nav-link inline-flex min-h-9 items-center rounded-lg px-3 text-sm focus-visible:outline-2 focus-visible:outline-focus"
                >
                  {pageLabel(item)}
                </a>
              ))}
            </nav>
            <div className="min-h-0 flex-1 overflow-auto px-4 py-4 sm:px-6">
              <MessageBoundary key={`${market}:${page}`} fallbackText={t("quant.unavailable")}>
                {market === "US_EQUITY" ? <>
                  {page === "trader" && <QuantAgentHall market="US_EQUITY" onSelectMarket={selectMarket} />}
                  {page === "macro" && <UsEquityMacroWorkspace />}
                  {page === "strategy" && <UsEquityStrategyWorkspace />}
                  {page === "factors" && <UsEquityFactorWorkspace />}
                  {page === "diagnostics" && <QuantDiagnostics />}
                  {page === "attribution" && <UsEquityAttributionWorkspace />}
                  {page === "signals" && <SignalWorkspace />}
                  {page === "collection" && <UsEquityCollectionWorkspace />}
                  {page === "settings" && <QuantSettingsHub market="US_EQUITY" />}
                  {page === "portfolio" && <UsEquityPortfolioWorkspace />}
                </> : <>
                  {page === "trader" && <QuantAgentHall market="CRYPTO" onSelectMarket={selectMarket} />}
                  {page === "macro" && <MacroWorkspace />}
                  {page === "strategy" && <StrategyWorkspace />}
                  {page === "factors" && <FactorWorkspace />}
                  {page === "diagnostics" && <QuantDiagnostics />}
                  {page === "attribution" && <AttributionWorkspace />}
                  {page === "signals" && <SignalWorkspace />}
                  {page === "collection" && <CollectionWorkspace />}
                  {page === "settings" && <QuantSettingsHub market="CRYPTO" />}
                  {page === "portfolio" && <PortfolioWorkspace tab="overview" setTab={() => {}} />}
                </>}
              </MessageBoundary>
            </div>
          </QuantMarketContext.Provider>
        </ToolPage>
      </div>
    </QuantThemeContext.Provider>
  );
}

function QuantSettingsHub({ market }: { market: QuantMarketType }) {
  const [section, setSection] = useState<SettingsSection>(readSettingsSection);

  useEffect(() => {
    const sync = () => setSection(readSettingsSection());
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  function chooseSection(next: SettingsSection) {
    setSection(next);
    const nextHref = quantHref("settings", undefined, market, next === "exchanges" ? undefined : next);
    if (location.hash !== nextHref) history.replaceState(history.state, "", nextHref);
  }

  const tabs: Array<{ id: SettingsSection; label: string; icon: typeof Landmark }> = [
    { id: "exchanges", label: qtr("Exchanges", "交易所接入", "交易所接入"), icon: Landmark },
    { id: "risk", label: qtr("Risk Parameters", "风险参数", "風險參數"), icon: Shield },
    { id: "research", label: qtr("Research Configuration", "研究配置", "研究配置"), icon: FlaskConical },
    { id: "runtime", label: qtr("Runtime & Theme", "外观与运行连接", "外觀與運行連接"), icon: Server },
  ];

  return (
    <section className="mx-auto w-full max-w-[1600px] space-y-4">
      <QuantPageBanner
        icon={<Settings size={20} aria-hidden="true" />}
        title={qtr("System Settings", "系统设置", "系統設定")}
        badge={market === "US_EQUITY" ? qtr("US Equity", "美股代币", "美股代幣") : qtr("Crypto", "加密市场", "加密市場")}
        subtitle={qtr(
          "Unified exchange connections, account risk boundaries, research settings, and quant theme. AI models and global accounts reuse OpenMausBot global settings.",
          "统一管理交易所接入、风险参数、研究配置与模块外观；AI 模型与账户体系直接复用 OpenMausBot 全局设置。",
          "統一管理交易所接入、風險參數、研究配置與模組外觀；AI 模型與帳戶體系直接複用 OpenMausBot 全域設定。",
        )}
        actions={<QuantThemeQuickButton />}
      />

      <QuantThemeAppearanceCard />

      <div role="tablist" aria-label={qtr("Settings sections", "系统设置分区", "系統設定分區")} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {tabs.map(({ id, label, icon: Icon }) => {
          const active = section === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`settings-tab-${id}`}
              onClick={() => chooseSection(id)}
              className={`flex min-h-11 items-center justify-center gap-2 rounded-xl border px-3 text-sm font-medium transition focus-visible:outline-2 focus-visible:outline-focus ${
                active ? "qx-pill-active" : "border-hairline bg-card text-ink-secondary hover:bg-raised hover:text-ink"
              }`}
            >
              <Icon size={15} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {/* Prototype 2-Column Split on default Exchanges tab matching v17_09_system_settings.png */}
      {section === "exchanges" && (
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(340px,1fr)]">
          <div className="qx-card min-w-0 p-4">
            {market === "US_EQUITY" ? <UsEquityExchangesWorkspace /> : <ExchangeWorkspace />}
          </div>
          <aside className="min-w-0 space-y-4">
            <section className="qx-card space-y-3 p-4">
              <div className="flex items-center justify-between gap-2 border-b border-hairline pb-2.5">
                <div>
                  <h3 className="text-sm font-semibold text-ink">{qtr("Risk Boundaries & Execution Lock", "风险参数与实盘安全锁")}</h3>
                  <p className="text-xs text-ink-tertiary">{qtr("Hard account guardrails enforced before any execution.", "账户级硬性风控边界，所有交易执行前强制校验。")}</p>
                </div>
                <button type="button" onClick={() => chooseSection("risk")} className="rounded-lg border border-accent-border/50 bg-raised px-2.5 py-1.5 text-xs font-medium text-accent-text hover:bg-raised-hover">
                  {qtr("Configure →", "详细配置 →")}
                </button>
              </div>
              <dl className="divide-y divide-hairline text-xs">
                <div className="flex justify-between py-2"><dt className="text-ink-secondary">{qtr("Live Execution Lock", "实盘执行安全锁")}</dt><dd className="font-semibold text-warning">{qtr("Protected (Default OFF)", "默认保护关闭")}</dd></div>
                <div className="flex justify-between py-2"><dt className="text-ink-secondary">{qtr("Approval Requirement", "策略准入门禁")}</dt><dd className="text-ink">{qtr("Approval + Account Enabled", "需策略审批通过且显式开启")}</dd></div>
                <div className="flex justify-between py-2"><dt className="text-ink-secondary">{qtr("Collateral Deduplication", "共享抵押品防重算")}</dt><dd className="text-success">{qtr("Active", "已启用")}</dd></div>
              </dl>
            </section>

            <section className="qx-card space-y-3 p-4">
              <div className="flex items-center justify-between gap-2 border-b border-hairline pb-2.5">
                <h3 className="text-sm font-semibold text-ink">{qtr("Research Configuration Summary", "研究配置摘要")}</h3>
                <button type="button" onClick={() => chooseSection("research")} className="rounded-lg border border-hairline bg-control px-2.5 py-1.5 text-xs text-ink hover:bg-raised">
                  {qtr("Edit →", "编辑 →")}
                </button>
              </div>
              <dl className="divide-y divide-hairline text-xs">
                <div className="flex justify-between py-2"><dt className="text-ink-secondary">{qtr("AI Model Engine", "AI 模型引擎")}</dt><dd className="font-medium text-accent-text">{qtr("Reuses OpenMausBot Global", "复用 OpenMausBot 全局设置")}</dd></div>
                <div className="flex justify-between py-2"><dt className="text-ink-secondary">{qtr("GBrain Memory Sync", "GBrain 记忆自动沉淀")}</dt><dd className="text-success">{qtr("Enabled", "已开启")}</dd></div>
                <div className="flex justify-between py-2"><dt className="text-ink-secondary">{qtr("User & Auth", "账户与登录体系")}</dt><dd className="text-ink">{qtr("Reuses OpenMausBot Global", "复用 OpenMausBot 平台认证")}</dd></div>
              </dl>
            </section>
          </aside>
        </div>
      )}
      {section === "risk" && (
        <div className="qx-card p-4 space-y-4">
          {market === "US_EQUITY" ? <UsEquityRiskWorkspace /> : <RiskWorkspace />}
        </div>
      )}
      {section === "research" && (
        <div className="qx-card p-4 space-y-4">
          {market === "US_EQUITY" ? <UsEquitySettingsWorkspace /> : <QuantResearchSettings />}
        </div>
      )}
      {section === "runtime" && (
        <div className="space-y-4">
          <section className="qx-card p-4 space-y-2 text-sm text-ink-secondary">
            <h3 className="text-base font-semibold text-ink">{qtr("OpenMausBot Shared Platform Reuse", "OpenMausBot 平台复用说明", "OpenMausBot 平台複用說明")}</h3>
            <p>{qtr("LLM providers, API keys, agent personas, and user authentication are managed centrally by OpenMausBot global settings and automatically inherited by all quant agents.", "模型接入、主密钥、智能体身份与登录认证全部直接复用 OpenMausBot 全局设置，不在量化模块内重复维护第二套模型或账号页面。")}</p>
          </section>
          <div className="qx-card p-4">
            {market === "US_EQUITY" ? <UsEquitySettingsWorkspace /> : <QuantResearchSettings />}
          </div>
        </div>
      )}
    </section>
  );
}

const EQUITY_COLLECTION_LISTS = ["instruments", "backfill_tasks"] as const;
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

function underlyingLabel(underlyingId: string | null, fallback: string): string {
  if (!underlyingId) return fallback;
  const parts = underlyingId.split("/");
  return parts.at(-1) || underlyingId;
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
    <QuantPageBanner
      title={qtr("Data Collection & Flow Monitor", "数据采集与数据流监控", "數據採集與數據流監控")}
      badge="US_EQUITY"
      subtitle={tr(
        "Canonical single-baseline collection, historical backfill queue, and live coverage monitor.",
        "统一主库单基准行情采集、历史补数任务与覆盖度监控。",
      )}
      actions={<>
        <select aria-label={t("collection.range")} className={CONTROL} value={days} onChange={(event) => setDays(event.target.value as typeof days)}>
          {(["1", "7", "30"] as const).map((item) => <option key={item} value={item}>{t("collection.days", { count: item })}</option>)}
        </select>
        <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </>}
    />
    {(statusQuery?.error || error) && <p role="alert" className="text-sm text-danger">{error || statusQuery?.error}</p>}
    {notice && <p role="status" className="rounded-lg border border-hairline bg-card px-3 py-2 text-xs text-ink">{notice}</p>}
    {data && <>
      <section className="qx-card space-y-3 p-4">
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
          <button type="button" className={`${CONTROL} qx-pill-active`} disabled={busy || !selectedId} onClick={() => void enqueueBackfill()}>
            {t("collection.backfill")}
          </button>
        </div>
        <p className="text-xs text-ink-secondary">
          {t("collection.cutoff")}: {time(data.as_of)} · worker: {data.worker ? "present" : "unavailable"} · catalog: {data.catalog ? "present" : "unavailable"}
        </p>
      </section>

      <section className="qx-card space-y-3 p-4">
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

      <section className="qx-card space-y-3 p-4">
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
