import { useEffect, useRef } from "react";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageHeader } from "@/components/ToolPageShell";
import { MessageBoundary } from "@/components/MessageBoundary";
import { t } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store-select";
import {
  DEFAULT_QUANT_MARKET,
  QUANT_PAGES,
  QuantMarketContext,
  QuantMarketControlContext,
  QuantThemeContext,
  SHARED_QUANT_PAGES,
  quantHref,
  useQuantMarketState,
  useQuantPage,
  useQuantThemeState,
  type QuantPageId,
} from "./location";
import { FactorWorkspace } from "./FactorWorkspace";
import { CollectionWorkspace } from "./CollectionWorkspace";
import { StrategyWorkspace } from "./StrategyWorkspace";
import { MacroWorkspace } from "./MacroWorkspace";
import { SignalWorkspace } from "./SignalWorkspace";
import { QuantDiagnostics } from "./QuantDiagnostics";
import { AttributionWorkspace, PortfolioWorkspace } from "./TradingWorkspaces";
import { QuantAgentHall } from "./QuantAgentHall";
import { QuantSettingsWorkspace } from "./QuantSettingsWorkspace";
import { qtr } from "./quant-ui";
import { TradingRecords } from "./TradingRecords";
import { useQuantParams } from "./record-navigation";
import "./quant-theme.css";
import "./records.css";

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
  const [params] = useQuantParams();
  const { market, marketsByPage, selectMarket } = useQuantMarketState(page);
  const themeState = useQuantThemeState();
  const isShared = SHARED_QUANT_PAGES.has(page);
  const hrefFor = (item:QuantPageId) => quantHref(item, undefined, SHARED_QUANT_PAGES.has(item) ? DEFAULT_QUANT_MARKET : marketsByPage[item]);

  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);

  return (
    <QuantThemeContext.Provider value={themeState}>
      <div className="quant-shell flex h-full min-w-0 flex-1 flex-col" data-quant-theme={themeState.theme}>
        <ToolPage label={t("quant.title")}>
          <ToolPageHeader backLabel={t("automations.back")} backRef={back} onBack={() => dispatch({ type: "showChat" })}>
            <h1 className={TOOL_PAGE_TITLE}>{t("quant.title")}</h1>
          </ToolPageHeader>
          <QuantMarketContext.Provider value={market}>
            <QuantMarketControlContext.Provider value={{ market, setMarket: selectMarket }}>
              <nav aria-label={t("quant.title")} className="qx-nav shrink-0 flex flex-wrap items-center gap-1.5 px-3 py-1.5 sm:px-4">
                <select aria-label={qtr("Trading sections","交易菜单")} className="qr-menu" value={page}
                  onChange={event=>{location.hash=hrefFor(event.target.value as QuantPageId);}}>
                  {QUANT_PAGES.map(item=><option key={item} value={item}>{pageLabel(item)}</option>)}
                </select>
                {QUANT_PAGES.map((item) => (
                  <a
                    key={item}
                    data-quick={item!==page && (item==="trader" || item==="strategy")}
                    href={hrefFor(item)}
                    aria-current={page === item ? "page" : undefined}
                    className="qx-nav-link inline-flex min-h-8 items-center rounded-lg px-2.5 text-xs sm:text-sm focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    {pageLabel(item)}
                  </a>
                ))}
              </nav>
              <div className="qx-stage overflow-auto lg:overflow-hidden px-3 py-2.5 sm:px-4">
                <MessageBoundary key={isShared ? page : `${market}:${page}`} fallbackText={t("quant.unavailable")}>
                  {page === "trader" && (params.get("section")==="records"
                    ? <TradingRecords key={market} market={market}/>
                    : <QuantAgentHall market={market} onSelectMarket={selectMarket}/>)}
                  {page === "macro" && <MacroWorkspace />}
                  {page === "strategy" && <StrategyWorkspace />}
                  {page === "factors" && <FactorWorkspace />}
                  {page === "diagnostics" && <QuantDiagnostics />}
                  {page === "attribution" && <AttributionWorkspace />}
                  {page === "signals" && <SignalWorkspace />}
                  {page === "collection" && <CollectionWorkspace />}
                  {page === "settings" && <QuantSettingsWorkspace />}
                  {page === "portfolio" && <PortfolioWorkspace tab="overview" setTab={() => {}} />}
                </MessageBoundary>
              </div>
            </QuantMarketControlContext.Provider>
          </QuantMarketContext.Provider>
        </ToolPage>
      </div>
    </QuantThemeContext.Provider>
  );
}
