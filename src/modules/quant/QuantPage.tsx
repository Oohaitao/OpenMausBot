import { useEffect, useRef, useState } from "react";
import { Settings, Shield, Landmark, FlaskConical, Server } from "lucide-react";
import { QUANT_MARKET_TYPES, type QuantMarketType } from "../../../shared/quant-market";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageActions, ToolPageHeader } from "@/components/ToolPageShell";
import { MessageBoundary } from "@/components/MessageBoundary";
import { t } from "@/lib/i18n";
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
import { UsEquitySettingsWorkspace } from "./UsEquityResearchWorkspaces";
import { UsEquityExchangesWorkspace, UsEquityRiskWorkspace } from "./UsEquityTradingWorkspaces";
import { QuantAgentHall } from "./QuantAgentHall";
import { QuantPageBanner, QuantThemeAppearanceCard, QuantThemeQuickButton, qtr } from "./quant-ui";
import "./quant-theme.css";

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
            <nav aria-label={t("quant.title")} className="qx-nav shrink-0 flex flex-wrap items-center gap-1.5 px-3 py-1.5 sm:px-4">
              {QUANT_PAGES.map((item) => (
                <a
                  key={item}
                  href={quantHref(item, undefined, market)}
                  aria-current={page === item ? "page" : undefined}
                  className="qx-nav-link inline-flex min-h-8 items-center rounded-lg px-2.5 text-xs sm:text-sm focus-visible:outline-2 focus-visible:outline-focus"
                >
                  {pageLabel(item)}
                </a>
              ))}
            </nav>
            <div className="qx-stage overflow-auto lg:overflow-hidden px-3 py-2.5 sm:px-4">
              <MessageBoundary key={`${market}:${page}`} fallbackText={t("quant.unavailable")}>
                {page === "trader" && <QuantAgentHall market={market} onSelectMarket={selectMarket} />}
                {page === "macro" && <MacroWorkspace />}
                {page === "strategy" && <StrategyWorkspace />}
                {page === "factors" && <FactorWorkspace />}
                {page === "diagnostics" && <QuantDiagnostics />}
                {page === "attribution" && <AttributionWorkspace />}
                {page === "signals" && <SignalWorkspace />}
                {page === "collection" && <CollectionWorkspace />}
                {page === "settings" && <QuantSettingsHub market={market} />}
                {page === "portfolio" && <PortfolioWorkspace tab="overview" setTab={() => {}} />}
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
    <section className="qx-page qx-page-fit">
      <QuantPageBanner
        icon={<Settings size={18} aria-hidden="true" />}
        title={qtr("System Settings", "系统设置", "系統設定")}
        badge={market === "US_EQUITY" ? qtr("US Equity", "美股代币", "美股代幣") : qtr("Crypto", "加密市场", "加密市場")}
        subtitle={qtr(
          "Unified exchange connections, account risk boundaries, research settings, and quant theme. AI models and global accounts reuse OpenMausBot global settings.",
          "统一管理交易所接入、风险参数、研究配置与模块外观；AI 模型与账户体系直接复用 OpenMausBot 全局设置。",
          "統一管理交易所接入、風險參數、研究配置與模組外觀；AI 模型與帳戶體系直接複用 OpenMausBot 全域設定。",
        )}
        actions={<QuantThemeQuickButton />}
      />

      <div className="shrink-0"><QuantThemeAppearanceCard /></div>

      <div role="tablist" aria-label={qtr("Settings sections", "系统设置分区", "系統設定分區")} className="shrink-0 grid grid-cols-2 gap-2 sm:grid-cols-4">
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
              className={`flex min-h-9 items-center justify-center gap-2 rounded-xl border px-3 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-focus sm:text-sm ${
                active ? "qx-pill-active" : "border-hairline bg-card text-ink-secondary hover:bg-raised hover:text-ink"
              }`}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {/* Prototype 2-Column Split on default Exchanges tab matching v17_09_system_settings.png */}
      {section === "exchanges" && (
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1.6fr)_clamp(290px,24cqw,400px)]">
          <div className="qx-card min-h-0 min-w-0 overflow-auto p-3.5">
            {market === "US_EQUITY" ? <UsEquityExchangesWorkspace /> : <ExchangeWorkspace />}
          </div>
          <aside className="min-h-0 min-w-0 space-y-3 overflow-auto">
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
        <div className="qx-card min-h-0 flex-1 overflow-auto p-3.5 space-y-3">
          {market === "US_EQUITY" ? <UsEquityRiskWorkspace /> : <RiskWorkspace />}
        </div>
      )}
      {section === "research" && (
        <div className="qx-card min-h-0 flex-1 overflow-auto p-3.5 space-y-3">
          {market === "US_EQUITY" ? <UsEquitySettingsWorkspace /> : <QuantResearchSettings />}
        </div>
      )}
      {section === "runtime" && (
        <div className="min-h-0 flex-1 overflow-auto space-y-3">
          <section className="qx-card p-3.5 space-y-1.5 text-sm text-ink-secondary">
            <h3 className="text-sm font-semibold text-ink">{qtr("OpenMausBot Shared Platform Reuse", "OpenMausBot 平台复用说明", "OpenMausBot 平台複用說明")}</h3>
            <p className="text-xs">{qtr("LLM providers, API keys, agent personas, and user authentication are managed centrally by OpenMausBot global settings and automatically inherited by all quant agents.", "模型接入、主密钥、智能体身份与登录认证全部直接复用 OpenMausBot 全局设置，不在量化模块内重复维护第二套模型或账号页面。")}</p>
          </section>
          <div className="qx-card p-3.5">
            {market === "US_EQUITY" ? <UsEquitySettingsWorkspace /> : <QuantResearchSettings />}
          </div>
        </div>
      )}
    </section>
  );
}
