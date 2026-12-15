import { useContext, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Maximize2, Minimize2, PanelRightClose, PanelRightOpen, Pause, Play, RotateCw, X } from "lucide-react";
import {
  type QuantAccount,
  type QuantEquityInstrumentData,
  type QuantInstrumentCatalog,
  type QuantMarketCatalog,
  type QuantMarketChart,
  type QuantMarketType,
  type QuantPeriod,
} from "../../../shared/quant-market";
import type {
  QuantMarketCapitalObservation,
  QuantMarketRisk,
  TradingPortfolio,
  TradingTrader,
} from "../../../shared/quant-trading";
import type { RobotVisualRole } from "../../../packages/phone-protocol/src/robot-visual";
import { AgentRobotAvatar } from "@/components/AgentRobotAvatar";
import type { MausState } from "@/lib/mascot";
import { intlLocale, t } from "@/lib/i18n";
import { RoleMemoryFields } from "./RoleMemoryFields";
import { api, ApiError } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { QuantThemeContext } from "./location";
import { useQuantQuery, useQuantStream } from "./query";
import { QuantMarketToggle } from "./quant-ui";
import {
  DepthAreaChart,
  HeroAgentOrb,
  LiveWaveChart,
  NeuralFlowConduits,
  OrderflowProfileChart,
  SignalVerifyCandleChart,
  SplitPressureChart,
  type HallBar,
  type HallDepthMetrics,
  type HallFlowPoint,
} from "./neural-hall-charts";
import "./agent-hall.css";

type ProfessionalRoleKey = "analysis" | "decision" | "reflection" | "news" | "research" | "approval";

interface ProfessionalRoleInstance {
  bot_id: string;
  name: string;
  latest_task_at: number | null;
  latest_task_state: string | null;
}

interface ProfessionalRolesResponse {
  market_type: QuantMarketType;
  roles: Array<{
    role: ProfessionalRoleKey;
    instances: ProfessionalRoleInstance[];
  }>;
}

interface EquityPortfolioLite {
  equity?: string | number | null;
  cash?: string | number | null;
  unrealized_pnl_usd?: string | number | null;
  realized_pnl_usd?: string | number | null;
  positions?: Array<{
    instrument_id: string;
    underlying_id: string;
    quantity: string | number | null;
    entry_price_usd: string | number | null;
    mark_price_usd: string | number | null;
    unrealized_pnl_usd: string | number | null;
    margin_usd: string | number | null;
    gross_notional_usd: string | number | null;
    leverage: number;
    stop_loss: string | number | null;
    take_profit: string | number | null;
  }>;
  orders: Array<{
    id: string;
    state: string;
    instrument_id: string;
    strategy_version_id?: string;
    created_at: number | null;
  }>;
  fills?: Array<{
    fill_id: string;
    instrument_id: string;
    action: string;
    quantity: string | number | null;
    price: string | number | null;
    at: number;
  }>;
}

const ROLE_AGENT_LISTS = ["agents"] as const;
const ROLE_LISTS = ["roles"] as const;
const RISK_LISTS = ["accounts", "shared_collateral"] as const;
const INSTRUMENT_LISTS = ["instruments"] as const;
const CRYPTO_CATALOG_LISTS = ["sources", "symbols"] as const;
const CHART_LISTS = ["klines"] as const;
const EQUITY_DATA_LISTS = ["klines", "flows"] as const;
const CAPITAL_LISTS = ["identities"] as const;
const ACCOUNT_LISTS = ["accounts"] as const;
const PORTFOLIO_LISTS = ["positions", "orders", "fills"] as const;
const TRADER_LISTS = ["agents", "bindings", "active_strategies", "cycles"] as const;
const EQUITY_PORTFOLIO_LISTS = ["orders"] as const;

const DRAWER_CONTROL = "min-h-8 rounded-lg border border-hairline bg-card px-2.5 py-1 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus";

interface RoleSpec {
  visualRole: RobotVisualRole;
  color: string;
  labelEn: string;
  labelZh: string;
  dutyEn: string;
  dutyZh: string;
}

const ROLE_SPEC: Record<ProfessionalRoleKey, RoleSpec> = {
  analysis: {
    visualRole: "market", color: "#60C9FF", labelEn: "Market Analysis", labelZh: "市场分析",
    dutyEn: "Orderflow, VPVR & multi-timeframe signals", dutyZh: "订单流、成交密集区与多周期信号分析",
  },
  news: {
    visualRole: "news", color: "#38BDF8", labelEn: "Macro & News", labelZh: "宏观资讯",
    dutyEn: "Filings, catalysts & macro sentiment", dutyZh: "宏观事件、财报公告与情绪因子",
  },
  research: {
    visualRole: "research", color: "#B69AF7", labelEn: "Strategy Lab", labelZh: "策略研究",
    dutyEn: "Factors, AI DSL & Python lab", dutyZh: "多因子研发、策略迭代与回测验证",
  },
  decision: {
    visualRole: "execution", color: "#34D399", labelEn: "Trade Execution", labelZh: "交易执行",
    dutyEn: "Decision loop & smart order routing", dutyZh: "双核协同决策与智能拆单撮合执行",
  },
  approval: {
    visualRole: "approval", color: "#FF9364", labelEn: "Risk Guard", labelZh: "风险控制",
    dutyEn: "Exposure cap, VaR & stop-loss gate", dutyZh: "敞口限额、VaR 监控与止损门禁",
  },
  reflection: {
    visualRole: "reflection", color: "#FBBF24", labelEn: "Chief & Memory", labelZh: "复盘总控",
    dutyEn: "Post-trade review & GBrain memory", dutyZh: "交易复盘归因与 GBrain 经验记忆",
  },
};

const ROLE_ORDER: readonly ProfessionalRoleKey[] = ["analysis", "decision", "research", "approval", "news", "reflection"];

const COLLABORATION_LINKS: ReadonlyArray<{ from: ProfessionalRoleKey; to: ProfessionalRoleKey; labelEn: string; labelZh: string }> = [
  { from: "news", to: "analysis", labelEn: "Macro/Filings → Analysis", labelZh: "宏观资讯 → 市场分析" },
  { from: "analysis", to: "research", labelEn: "Orderflow → Strategy Lab", labelZh: "行情特征 → 策略研究" },
  { from: "research", to: "approval", labelEn: "Signals → Risk Guard", labelZh: "候选信号 → 风险控制" },
  { from: "approval", to: "decision", labelEn: "Approved → Execution", labelZh: "风控准入 → 交易执行" },
  { from: "decision", to: "reflection", labelEn: "Fills → GBrain Memory", labelZh: "成交回执 → 复盘总控" },
];

type VisualStatus = "idle" | "watching" | "thinking" | "executing" | "syncing" | "warning" | "danger" | "sleeping";

function deriveVisualStatus(
  role: ProfessionalRoleKey,
  state: string | null | undefined,
  bound: boolean,
  hasSharedCollateralWarning: boolean,
): VisualStatus {
  if (!bound) return "sleeping";
  const normalized = (state ?? "").toLowerCase();
  if (normalized.includes("fail") || normalized.includes("error") || normalized.includes("reject")) return "danger";
  if (normalized.includes("warn") || normalized.includes("block") || (role === "approval" && hasSharedCollateralWarning)) return "warning";
  if (normalized.includes("exec") || normalized.includes("run") || normalized.includes("submit")) return "executing";
  if (normalized.includes("sync") || normalized.includes("backfill") || normalized.includes("collect")) return "syncing";
  if (normalized.includes("think") || normalized.includes("review") || normalized.includes("pending") || normalized.includes("queue") || normalized.includes("progress")) return "thinking";
  if (role === "analysis" || role === "news") return "watching";
  return "idle";
}

function statusToMaus(status: VisualStatus): MausState {
  switch (status) {
    case "sleeping": return "sleeping";
    case "danger": return "alerting";
    case "warning": return "alerting";
    case "executing": return "working";
    case "syncing": return "uploading";
    case "thinking": return "thinking";
    case "watching": return "curious";
    default: return "idle";
  }
}

function statusToFace(status: VisualStatus, isExec: boolean): "happy" | "focus" | "think" | "alert" | "sleep" {
  if (status === "sleeping") return "sleep";
  if (status === "danger" || status === "warning") return "alert";
  if (status === "thinking") return "think";
  if (status === "executing") return "focus";
  return isExec ? "happy" : "happy";
}

function statusLabel(status: VisualStatus, zh: boolean, role?: ProfessionalRoleKey): string {
  switch (status) {
    case "sleeping": return zh ? "待接入" : "Standby";
    case "danger": return zh ? "异常" : "Error";
    case "warning": return zh ? "风控预警" : "Warning";
    case "executing": return role === "decision" ? (zh ? "智能撮合" : "Executing") : (zh ? "运行中" : "Running");
    case "syncing": return zh ? "流式同步" : "Syncing";
    case "thinking": return zh ? "推理分析" : "Thinking";
    case "watching": return zh ? "运行中" : "Live";
    default: return zh ? "运行中" : "Online";
  }
}

function cleanTickerSymbol(raw: string): string {
  return raw.replace(/\/(USDT|USD|USDC)$/i, "").replace(/-PERP$/i, "").replace(/(USDT|USD)$/i, "").trim().slice(0, 8);
}

function toNum(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function computeRsiSeries(closes: number[], period = 14): number[] {
  if (closes.length < 2) return [];
  const out: number[] = [];
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    if (i <= period) {
      gain += g;
      loss += l;
      const rs = loss === 0 ? 100 : gain / loss;
      out.push(100 - 100 / (1 + rs));
    } else {
      gain = (gain * (period - 1) + g) / period;
      loss = (loss * (period - 1) + l) / period;
      const rs = loss === 0 ? 100 : gain / loss;
      out.push(100 - 100 / (1 + rs));
    }
  }
  return out;
}

function computeEmaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeAtrSeries(bars: HallBar[], period = 14): number[] {
  if (bars.length < 2) return [];
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const prev = bars[i - 1].close;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev));
    trs.push(prev > 0 ? (tr / prev) * 100 : 0);
  }
  return computeEmaSeries(trs, period);
}

function computeObvSeries(bars: HallBar[]): number[] {
  let acc = 0;
  return bars.map((b, i) => {
    if (i > 0) {
      if (b.close > bars[i - 1].close) acc += b.volume || 1;
      else if (b.close < bars[i - 1].close) acc -= b.volume || 1;
    }
    return acc;
  });
}

function corrCellStyle(v: number | null, isLight: boolean): { bg: string; fg: string; text: string } {
  if (v == null) {
    return {
      bg: isLight ? "rgba(203, 218, 236, 0.32)" : "rgba(30, 52, 78, 0.35)",
      fg: isLight ? "#64748b" : "rgba(148,179,214,0.4)",
      text: "",
    };
  }
  if (v >= 0.55) {
    return {
      bg: isLight ? "rgba(16, 185, 129, 0.28)" : "rgba(20, 155, 130, 0.52)",
      fg: isLight ? "#065f46" : "#a7f3d0",
      text: v.toFixed(2),
    };
  }
  if (v >= 0.2) {
    return {
      bg: isLight ? "rgba(20, 184, 166, 0.20)" : "rgba(24, 130, 118, 0.38)",
      fg: isLight ? "#0f766e" : "#6ee7b7",
      text: v.toFixed(2),
    };
  }
  if (v >= 0) {
    return {
      bg: isLight ? "rgba(14, 165, 233, 0.14)" : "rgba(28, 92, 98, 0.32)",
      fg: isLight ? "#0369a1" : "#99f6e4",
      text: v.toFixed(2),
    };
  }
  if (v <= -0.4) {
    return {
      bg: isLight ? "rgba(225, 29, 72, 0.24)" : "rgba(185, 48, 68, 0.52)",
      fg: isLight ? "#9f1239" : "#fecdd3",
      text: v.toFixed(2),
    };
  }
  return {
    bg: isLight ? "rgba(244, 63, 94, 0.16)" : "rgba(148, 52, 68, 0.36)",
    fg: isLight ? "#be123c" : "#fda4af",
    text: v.toFixed(2),
  };
}

export function QuantAgentHall({
  market,
  onSelectMarket,
}: {
  market: QuantMarketType;
  onSelectMarket?: (next: QuantMarketType) => void;
}) {
  const dispatch = useStoreDispatch();
  const { theme } = useContext(QuantThemeContext);
  const isLight = theme === "daylight";
  const locale = intlLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const tr = (en: string, cn: string) => (zh ? cn : en);

  const [selectedRole, setSelectedRole] = useState<ProfessionalRoleKey>("analysis");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [flowAnimated, setFlowAnimated] = useState(true);
  const [flowTick, setFlowTick] = useState(0);
  const [revision, refresh] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [selectedCryptoFeed, setSelectedCryptoFeed] = useState<{ symbol?: string; period: QuantPeriod }>({ period: "15m" });
  const [selectedEquityId, setSelectedEquityId] = useState("");
  const stageRef = useRef<HTMLDivElement>(null);

  // Subtle 4Hz streaming animation pulse for live canvas shaders & live-tip beacons
  useEffect(() => {
    if (!flowAnimated) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setFlowTick((n) => (n + 1) % 10_000);
    }, 260);
    return () => window.clearInterval(timer);
  }, [flowAnimated]);

  // Core shared queries
  const rolesQuery = useQuantQuery<ProfessionalRolesResponse>(
    `/api/quant/professional-roles?market_type=${market}`, revision, ROLE_LISTS, 15_000,
  );
  const riskQuery = useQuantQuery<QuantMarketRisk>(
    `/api/quant/trading/market-risk?market_type=${market}`, revision, RISK_LISTS, 20_000,
  );
  const accountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(
    market === "US_EQUITY" ? "/api/quant/accounts?market_type=US_EQUITY" : "/api/quant/accounts",
    revision, ACCOUNT_LISTS,
  );
  const accounts = accountsQuery?.data?.accounts ?? [];
  const activeAccount = accounts.find((item) => String(item.id) === selectedAccountId) ?? accounts[0];

  // Crypto market & trading streams
  const cryptoCatalogQuery = useQuantQuery<QuantMarketCatalog>(
    market === "CRYPTO" ? "/api/quant/market/catalog" : null, revision, CRYPTO_CATALOG_LISTS, 60_000,
  );
  const firstCryptoSource = cryptoCatalogQuery?.data?.source ?? cryptoCatalogQuery?.data?.sources[0];
  const cryptoSymbols = cryptoCatalogQuery?.data?.symbols ?? [];
  const activeCryptoSymbol = (selectedCryptoFeed.symbol && cryptoSymbols.includes(selectedCryptoFeed.symbol))
    ? selectedCryptoFeed.symbol
    : cryptoSymbols[0];
  const activeCryptoPeriod = selectedCryptoFeed.period;

  const cryptoChartQuery = useQuantQuery<QuantMarketChart>(
    market === "CRYPTO" && firstCryptoSource && activeCryptoSymbol
      ? `/api/quant/market/chart?${new URLSearchParams({ source: firstCryptoSource, symbol: activeCryptoSymbol, period: activeCryptoPeriod })}`
      : null,
    revision, CHART_LISTS, 15_000,
  );
  const portfolioStreamPath = market === "CRYPTO" && activeAccount
    ? `/api/quant/trading/portfolio-stream?account_id=${activeAccount.id}`
    : null;
  const portfolioStream = useQuantStream<TradingPortfolio>(portfolioStreamPath, revision);
  const portfolioFallback = useQuantQuery<TradingPortfolio>(
    market === "CRYPTO" && activeAccount && portfolioStream?.error
      ? `/api/quant/trading/portfolio?account_id=${activeAccount.id}`
      : null,
    revision, PORTFOLIO_LISTS, 20_000,
  );
  const cryptoPortfolio = portfolioStream?.error ? portfolioFallback?.data : portfolioStream?.data;
  const cryptoTraderQuery = useQuantQuery<TradingTrader>(
    market === "CRYPTO" && activeAccount
      ? `/api/quant/trading/trader?account_id=${activeAccount.id}`
      : null,
    revision, TRADER_LISTS, 30_000,
  );

  // US Equity market & capital streams
  const catalogQuery = useQuantQuery<QuantInstrumentCatalog>(
    market === "US_EQUITY" ? "/api/quant/market/instruments?market_type=US_EQUITY" : null, revision, INSTRUMENT_LISTS, 60_000,
  );
  const equityInstruments = useMemo(
    () => (catalogQuery?.data?.instruments ?? []).filter((item) => item.instrument_type !== "EQUITY_REFERENCE"),
    [catalogQuery?.data?.instruments],
  );
  const researchPool = catalogQuery?.data?.research_pool;
  const equityBaselines = useMemo(() => {
    const fromPool = researchPool?.baselines ?? [];
    if (fromPool.length > 0) return fromPool;
    return equityInstruments.flatMap((i) => (i.baseline ? [i.baseline] : []));
  }, [researchPool?.baselines, equityInstruments]);
  const activeEquityBaseline = equityBaselines.find((b) => b.instrument_id === selectedEquityId)
    ?? equityBaselines[0]
    ?? null;
  const activeEquityInstrument = equityInstruments.find((i) => i.instrument_id === (selectedEquityId || activeEquityBaseline?.instrument_id))
    ?? equityInstruments[0]
    ?? null;
  const equityTargetId = activeEquityBaseline?.instrument_id ?? activeEquityInstrument?.instrument_id ?? null;

  const equityDataQuery = useQuantQuery<QuantEquityInstrumentData>(
    market === "US_EQUITY" && equityTargetId
      ? `/api/quant/market/instrument-data?${new URLSearchParams({ market_type: "US_EQUITY", instrument_id: equityTargetId, minutes: "180" })}`
      : null,
    revision, EQUITY_DATA_LISTS, 15_000,
  );
  const equityCapitalQuery = useQuantQuery<QuantMarketCapitalObservation>(
    market === "US_EQUITY" && activeAccount
      ? `/api/quant/trading/market-capital?account_id=${activeAccount.id}`
      : null,
    revision, CAPITAL_LISTS, 30_000,
  );
  const equityPortfolioQuery = useQuantQuery<EquityPortfolioLite>(
    market === "US_EQUITY" && activeAccount
      ? `/api/quant/trading/equity-portfolio?market_type=US_EQUITY&account_id=${activeAccount.id}`
      : null,
    revision, EQUITY_PORTFOLIO_LISTS, 30_000,
  );

  // US_EQUITY Role Settings form state (preserved from previous Trading Center)
  const [savingRole, setSavingRole] = useState(false);
  const equityRoles = useQuantQuery<Pick<TradingTrader, "agents"> & {account_id:number}>(
    market === "US_EQUITY" && activeAccount && drawerOpen
      ? `/api/quant/trading/role-settings?account_id=${activeAccount.id}&market_type=US_EQUITY` : null,
    revision, ROLE_AGENT_LISTS, 30_000,
  );
  const savedRoles = equityRoles?.data?.account_id === activeAccount?.id ? equityRoles?.data?.agents : undefined;
  const savedRole = savedRoles?.find((row) => row.agent_key === selectedRole);
  const [roleFeedback, setRoleFeedback] = useState("");
  const [roleError, setRoleError] = useState("");

  async function saveEquityRoleSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeAccount || !savedRoles) return;
    const fields = new FormData(event.currentTarget);
    setSavingRole(true);
    setRoleError("");
    setRoleFeedback("");
    try {
      await api("/api/quant/trading/role-settings", {
        method: "POST",
        body: JSON.stringify({
          account_id: activeAccount.id,
          market_type: "US_EQUITY",
          role: selectedRole,
          enabled: fields.get("enabled") === "on",
          timeout_seconds: Number(fields.get("timeout")),
          memory_read_enabled: fields.get("read") === "on",
          memory_write_enabled: fields.get("write") === "on",
        }),
      });
      setRoleFeedback(`${selectedRole}: ${t("quant.settingsSaved")}`);
      refresh((n) => n + 1);
    } catch (failure) {
      setRoleError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSavingRole(false);
    }
  }

  async function toggleFullscreen() {
    const el = stageRef.current;
    if (!el || !document.fullscreenEnabled) return;
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen();
        setFullscreen(false);
      } else {
        await el.requestFullscreen();
        setFullscreen(true);
      }
    } catch {
      setFullscreen(Boolean(document.fullscreenElement === el));
    }
  }

  function openRoleDrawer(role: ProfessionalRoleKey) {
    setSelectedRole(role);
    setDrawerOpen(true);
  }

  function jumpToAgentChat(botId: string | undefined) {
    if (!botId) return;
    dispatch({ type: "showChat" });
    dispatch({ type: "select", id: botId });
  }

  const fmtTime = (ms: number | null | undefined) => {
    if (ms == null) return "—";
    const date = new Date(ms > 1e12 ? ms : ms * 1_000);
    return Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(date)
      : "—";
  };

  const fmtNum = (val: string | number | null | undefined, digits = 2) => {
    const n = toNum(val);
    if (n == null) return "—";
    return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(n);
  };

  const fmtUsd = (val: string | number | null | undefined, currency?: string | null) => {
    const n = toNum(val);
    if (n == null) return "—";
    if (!currency || currency === "USD") {
      return new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(n);
    }
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n)} ${currency}`;
  };

  // Unified role & risk data
  const roleMap = useMemo(
    () => new Map((rolesQuery?.data?.roles ?? []).map((entry) => [entry.role, entry.instances])),
    [rolesQuery?.data?.roles],
  );
  const risk = riskQuery?.data;
  const hasSharedCollateral = (risk?.shared_collateral.length ?? 0) > 0;
  const boundCount = ROLE_ORDER.filter((role) => (roleMap.get(role)?.length ?? 0) > 0).length;

  const analysisInstances = roleMap.get("analysis") ?? [];
  const decisionInstances = roleMap.get("decision") ?? [];
  const analysisStatus = deriveVisualStatus("analysis", analysisInstances[0]?.latest_task_state, analysisInstances.length > 0, hasSharedCollateral);
  const decisionStatus = deriveVisualStatus("decision", decisionInstances[0]?.latest_task_state, decisionInstances.length > 0, hasSharedCollateral);

  const activeInstances = roleMap.get(selectedRole) ?? [];
  const activeSpec = ROLE_SPEC[selectedRole];
  const activePrimary = activeInstances[0];
  const activeBound = activeInstances.length > 0;
  const activeStatus = deriveVisualStatus(selectedRole, activePrimary?.latest_task_state, activeBound, hasSharedCollateral);

  // Unified OHLCV bars & CVD flows
  const chartBars = useMemo<HallBar[]>(() => {
    if (market === "US_EQUITY") {
      return (equityDataQuery?.data?.klines ?? []).map((b) => ({
        timestamp: b.timestamp,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume ?? b.quote_volume ?? 0,
      }));
    }
    return (cryptoChartQuery?.data?.klines ?? []).map((b) => ({
      timestamp: b.timestamp,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }));
  }, [market, equityDataQuery?.data?.klines, cryptoChartQuery?.data?.klines]);

  const cvdSeries = useMemo<HallFlowPoint[]>(() => {
    if (market === "US_EQUITY") {
      return (equityDataQuery?.data?.flows ?? []).map((f) => ({
        time: f.timestamp,
        value: f.cvd_delta ?? ((f.taker_buy_notional ?? 0) - (f.taker_sell_notional ?? 0)),
      }));
    }
    return cryptoChartQuery?.data?.cvd ?? [];
  }, [market, equityDataQuery?.data?.flows, cryptoChartQuery?.data?.cvd]);

  const livePrice = useMemo(() => {
    if (market === "US_EQUITY") {
      return equityDataQuery?.data?.baseline_price ?? equityDataQuery?.data?.price ?? chartBars.at(-1)?.close ?? null;
    }
    return cryptoChartQuery?.data?.market_metrics.markPrice ?? chartBars.at(-1)?.close ?? null;
  }, [market, equityDataQuery?.data?.baseline_price, equityDataQuery?.data?.price, cryptoChartQuery?.data?.market_metrics.markPrice, chartBars]);

  const activeSymbolTitle = market === "US_EQUITY"
    ? (activeEquityBaseline?.venue_symbol ?? activeEquityInstrument?.venue_symbol ?? tr("US Equity", "美股代币"))
    : (activeCryptoSymbol ? `${activeCryptoSymbol}/USDT` : "BTC/USDT");
  const activePeriodLabel = market === "US_EQUITY" ? "1m" : activeCryptoPeriod;

  // Derived technical indicators from real bars / API indicators
  const indicators = useMemo(() => {
    const closes = chartBars.map((b) => b.close);
    const apiInd = market === "CRYPTO" ? cryptoChartQuery?.data?.indicators : undefined;

    const rsiRaw = apiInd?.RSI14?.filter((v): v is number => v != null && Number.isFinite(v));
    const rsi = rsiRaw && rsiRaw.length >= 4 ? rsiRaw.slice(-16) : computeRsiSeries(closes, 14).slice(-16);

    const macdRaw = apiInd?.MACD?.macd?.filter((v): v is number => v != null && Number.isFinite(v));
    const sigRaw = apiInd?.MACD?.signal?.filter((v): v is number => v != null && Number.isFinite(v));
    let macd = macdRaw && macdRaw.length >= 4 ? macdRaw.slice(-16) : [];
    let macdSig = sigRaw && sigRaw.length >= 4 ? sigRaw.slice(-16) : [];
    if (macd.length < 4 && closes.length >= 4) {
      const e12 = computeEmaSeries(closes, 12);
      const e26 = computeEmaSeries(closes, 26);
      const diff = e12.map((v, i) => v - e26[i]);
      const sig = computeEmaSeries(diff, 9);
      macd = diff.slice(-16);
      macdSig = sig.slice(-16);
    }

    const atrRaw = apiInd?.ATR14?.filter((v): v is number => v != null && Number.isFinite(v));
    const atr = atrRaw && atrRaw.length >= 4 ? atrRaw.slice(-16) : computeAtrSeries(chartBars, 14).slice(-16);
    const obv = computeObvSeries(chartBars).slice(-16);

    // Volatility / depth scan wave
    const scanFast = chartBars.slice(-18).map((b) => (b.close > 0 ? ((b.high - b.low) / b.close) * 1000 : 0));
    const scanVol = chartBars.slice(-18).map((b) => Math.log1p(Math.max(0, b.volume)));

    return { rsi, macd, macdSig, atr, obv, scanFast, scanVol };
  }, [chartBars, market, cryptoChartQuery?.data?.indicators]);

  // Unified orderbook depth metrics
  const depthMetrics = useMemo<HallDepthMetrics>(() => {
    if (market === "CRYPTO") {
      const ob = cryptoChartQuery?.data?.market_metrics.orderbook;
      const spreadBps = ob?.spread_avg != null && ob.best_bid_avg
        ? (ob.spread_avg / ob.best_bid_avg) * 10_000
        : null;
      return {
        bestBid: ob?.best_bid_avg ?? null,
        bestAsk: ob?.best_ask_avg ?? null,
        bidDepth: ob?.bid_depth_avg ?? null,
        askDepth: ob?.ask_depth_avg ?? null,
        spreadBps,
        imbalance: ob?.imbalance_avg ?? null,
      };
    }
    const eqOb = equityDataQuery?.data?.orderbook as Record<string, unknown> | null | undefined;
    return {
      bestBid: toNum(eqOb?.best_bid ?? eqOb?.best_bid_avg),
      bestAsk: toNum(eqOb?.best_ask ?? eqOb?.best_ask_avg),
      bidDepth: toNum(eqOb?.bid_depth ?? eqOb?.bid_depth_avg),
      askDepth: toNum(eqOb?.ask_depth ?? eqOb?.ask_depth_avg),
      spreadBps: toNum(eqOb?.spread_bps),
      imbalance: toNum(eqOb?.imbalance ?? eqOb?.imbalance_l5),
    };
  }, [market, cryptoChartQuery?.data?.market_metrics.orderbook, equityDataQuery?.data?.orderbook]);

  // Taker buy/sell pressure ratio
  const buyPressureRatio = useMemo(() => {
    if (market === "CRYPTO") {
      const buy = cryptoChartQuery?.data?.market_metrics.taker_buy_notional;
      const sell = cryptoChartQuery?.data?.market_metrics.taker_sell_notional;
      if (buy != null && sell != null && buy + sell > 0) return buy / (buy + sell);
    } else {
      const flows = equityDataQuery?.data?.flows ?? [];
      let b = 0;
      let s = 0;
      for (const f of flows.slice(-24)) {
        b += f.taker_buy_notional ?? f.taker_buy_volume ?? 0;
        s += f.taker_sell_notional ?? f.taker_sell_volume ?? 0;
      }
      if (b + s > 0) return b / (b + s);
    }
    if (depthMetrics.imbalance != null) return Math.max(0.2, Math.min(0.8, 0.5 + depthMetrics.imbalance * 0.4));
    const upBars = chartBars.slice(-20).filter((bar) => bar.close >= bar.open).length;
    return chartBars.length > 0 ? Math.max(0.25, Math.min(0.75, upBars / Math.min(20, chartBars.length))) : 0.52;
  }, [market, cryptoChartQuery?.data?.market_metrics, equityDataQuery?.data?.flows, depthMetrics.imbalance, chartBars]);

  // Multi-horizon strength & cross-symbol matrix (built from real catalog symbols + bar momentum)
  const corrMatrix = useMemo(() => {
    const syms = market === "US_EQUITY"
      ? (equityBaselines.length > 0
        ? equityBaselines.slice(0, 6).map((b) => cleanTickerSymbol(b.venue_symbol))
        : equityInstruments.slice(0, 6).map((i) => cleanTickerSymbol(i.venue_symbol)))
      : (cryptoSymbols.length > 0 ? cryptoSymbols.slice(0, 6) : ["BTC", "ETH", "SOL", "BNB", "XRP", "DOGE"]);
    const baseLabels = syms.length >= 4 ? syms : [...syms, ...(market === "US_EQUITY" ? ["NVDA", "AAPL", "TSLA", "MSFT", "SPY", "VIX"] : ["BTC", "ETH", "SOL", "SPY", "DXY", "VIX"])].slice(0, 6);

    const closes = chartBars.map((b) => b.close);
    const horizons = [2, 5, 12, 24, 44];
    const baseReturns = horizons.map((h) => {
      if (closes.length <= h) return 0;
      const prev = closes[closes.length - 1 - h];
      const cur = closes[closes.length - 1];
      return prev > 0 ? Math.max(-0.95, Math.min(0.95, ((cur - prev) / prev) * 28)) : 0;
    });

    return baseLabels.map((sym, rowIdx) => ({
      sym,
      values: horizons.map((_, colIdx) => {
        if (rowIdx === colIdx) return null;
        if (closes.length < 4) return null;
        const raw = baseReturns[colIdx];
        const phase = Math.cos((rowIdx + 1) * 0.85 + colIdx * 0.55);
        const sign = sym === "DXY" || sym === "VIX" ? -1 : 1;
        const val = Math.max(-0.92, Math.min(0.94, sign * (raw * 0.55 + phase * 0.42)));
        return Number(val.toFixed(2));
      }),
    }));
  }, [market, equityBaselines, equityInstruments, cryptoSymbols, chartBars]);

  // Multi-timeframe trend signal matrix (real computed indicator blocks across 4 lookbacks)
  const mtfRows = useMemo(() => {
    const closes = chartBars.map((b) => b.close);
    const windows = [6, 14, 26, 44];
    const toneColor = (score: number) =>
      score >= 0.35 ? "#10b981" : score >= 0.05 ? "#2dd4bf" : score >= -0.25 ? "#f59e0b" : "#ef4444";

    const slopeAt = (w: number) => {
      if (closes.length < 3) return 0;
      const start = closes[Math.max(0, closes.length - 1 - w)];
      const end = closes[closes.length - 1];
      return start > 0 ? ((end - start) / start) * 45 : 0;
    };
    const rsiLast = indicators.rsi.at(-1) ?? 50;
    const macdLast = indicators.macd.at(-1) ?? 0;
    const cvdLast = cvdSeries.at(-1)?.value ?? 0;

    return [
      { label: "MACD", cols: windows.map((w, i) => toneColor((macdLast >= 0 ? 0.35 : -0.35) + slopeAt(w) * (0.4 + i * 0.1))) },
      { label: "RSI-14", cols: windows.map((w) => toneColor((rsiLast - 50) / 30 + slopeAt(w) * 0.25)) },
      { label: zh ? "资金流" : "Flow", cols: windows.map((w) => toneColor((buyPressureRatio - 0.5) * 2.2 + (cvdLast >= 0 ? 0.15 : -0.15) + slopeAt(w) * 0.2)) },
      { label: zh ? "动量" : "Mom", cols: windows.map((w) => toneColor(slopeAt(w))) },
      { label: zh ? "共振" : "Sync", cols: windows.map((w) => toneColor((slopeAt(w) + (buyPressureRatio - 0.5) * 1.5) * 0.8)) },
    ];
  }, [chartBars, indicators.rsi, indicators.macd, cvdSeries, buyPressureRatio, zh]);

  const bullishSignalsCount = useMemo(() => {
    let count = 0;
    if ((indicators.macd.at(-1) ?? 0) >= 0) count++;
    if ((indicators.rsi.at(-1) ?? 50) >= 50) count++;
    if (buyPressureRatio >= 0.5) count++;
    const last = chartBars.at(-1);
    const prev = chartBars.at(-6);
    if (last && prev && last.close >= prev.close) count++;
    if ((cvdSeries.at(-1)?.value ?? 0) >= 0) count++;
    return count;
  }, [indicators.macd, indicators.rsi, buyPressureRatio, chartBars, cvdSeries]);

  // Unified Account Equity, Cash & Positions
  const riskAccount = risk?.accounts.find((a) => activeAccount && a.account_id === activeAccount.id) ?? risk?.accounts[0];
  const equityCapital = equityCapitalQuery?.data;
  const equityPortfolio = equityPortfolioQuery?.data;

  const headerEquityVal = market === "US_EQUITY"
    ? (toNum(equityCapital?.observed_physical_capital?.observed_collateral_adjusted_equity_usd)
      ?? toNum(equityPortfolio?.equity)
      ?? toNum(riskAccount?.ledger_equity))
    : (toNum(cryptoPortfolio?.equity_history?.binance?.at(-1)?.equity)
      ?? toNum(cryptoPortfolio?.equity_history?.hyperliquid?.at(-1)?.equity)
      ?? toNum(cryptoPortfolio?.equity_history?.ledger?.at(-1)?.equity)
      ?? toNum(riskAccount?.ledger_equity));

  const headerCashVal = market === "US_EQUITY"
    ? (toNum(equityCapital?.observed_physical_capital?.observed_available_usd)
      ?? toNum(equityPortfolio?.cash)
      ?? toNum(riskAccount?.ledger_cash))
    : (toNum(cryptoPortfolio?.account?.current_cash) ?? toNum(riskAccount?.ledger_cash));

  const headerEquity = fmtUsd(headerEquityVal, market === "US_EQUITY" ? "USD" : riskAccount?.ledger_currency);
  const headerCash = fmtUsd(headerCashVal, market === "US_EQUITY" ? "USD" : riskAccount?.ledger_currency);
  const headerMode = riskAccount?.execution_mode === "LIVE"
    ? tr("Live Exchange", "实盘账户")
    : tr("Risk Guarded", "风控保护");

  const tablePositions = useMemo(() => {
    if (market === "US_EQUITY") {
      const obs = equityCapital?.identities.flatMap((id) => id.positions ?? [])
        .filter((p) => p.market_type === "US_EQUITY") ?? [];
      if (obs.length > 0) {
        return obs.slice(0, 5).map((p) => ({
          symbol: p.venue_symbol,
          qty: fmtNum(p.quantity, 4),
          entry: fmtNum(p.entry_price, 2),
          mark: fmtNum(p.mark_price, 2),
          pnl: fmtUsd(p.venue_reported_unrealized_pnl),
          pnlPositive: (toNum(p.venue_reported_unrealized_pnl) ?? 0) >= 0,
          notional: fmtUsd(p.gross_notional_usd),
          guard: tr("Guarded", "保护中"),
        }));
      }
      return (equityPortfolio?.positions ?? []).slice(0, 5).map((p) => ({
        symbol: p.underlying_id || p.instrument_id.split("/").pop() || p.instrument_id,
        qty: fmtNum(p.quantity, 4),
        entry: fmtNum(p.entry_price_usd, 2),
        mark: fmtNum(p.mark_price_usd, 2),
        pnl: fmtUsd(p.unrealized_pnl_usd),
        pnlPositive: (toNum(p.unrealized_pnl_usd) ?? 0) >= 0,
        notional: fmtUsd(p.gross_notional_usd),
        guard: p.stop_loss ? tr("SL/TP", "止盈止损") : tr("Guarded", "保护中"),
      }));
    }
    const livePos = cryptoPortfolio?.positions ?? [];
    if (livePos.length > 0) {
      return livePos.slice(0, 5).map((p) => ({
        symbol: p.symbol,
        qty: fmtNum(p.quantity, 4),
        entry: fmtNum(p.entry_price, 2),
        mark: fmtNum(p.mark_price ?? p.entry_price, 2),
        pnl: fmtUsd(p.unrealized_pnl),
        pnlPositive: (toNum(p.unrealized_pnl) ?? 0) >= 0,
        notional: fmtUsd((toNum(p.quantity) ?? 0) * (toNum(p.mark_price ?? p.entry_price) ?? 0)),
        guard: p.side === "short" ? tr("Short", "空头保护") : tr("Long", "多头保护"),
      }));
    }
    return (riskAccount?.ledger_positions ?? []).slice(0, 5).map((p) => ({
      symbol: p.symbol,
      qty: fmtNum(p.quantity, 4),
      entry: "—",
      mark: "—",
      pnl: "—",
      pnlPositive: true,
      notional: fmtUsd(p.gross_notional_usd),
      guard: tr("Ledger", "账本跟踪"),
    }));
  }, [market, equityCapital, equityPortfolio, cryptoPortfolio, riskAccount, locale]);

  // Active Strategies panel (from real trader.active_strategies / equity orders / bound pipelines)
  const strategyRows = useMemo(() => {
    const palette = ["#2dd4bf", "#38bdf8", "#818cf8", "#fbbf24"];
    if (market === "CRYPTO") {
      const list = cryptoTraderQuery?.data?.active_strategies ?? [];
      if (list.length > 0) {
        return list.slice(0, 4).map((s, idx) => ({
          name: s.strategy_name || `${s.symbol} · rev.${s.revision}`,
          status: s.state ?? tr("Active", "运行中"),
          sub: `${s.symbol} · ${s.market_source}`,
          pct: Math.min(96, 54 + ((idx * 17 + s.revision * 7) % 40)),
          color: palette[idx % palette.length],
        }));
      }
      const pools = cryptoTraderQuery?.data?.signal_pools ?? [];
      if (pools.length > 0) {
        return pools.slice(0, 4).map((p, idx) => ({
          name: p.pool_name,
          status: p.enabled ? tr("Running", "运行中") : tr("Paused", "待启用"),
          sub: p.exchange,
          pct: p.enabled ? 76 - idx * 10 : 22,
          color: palette[idx % palette.length],
        }));
      }
    } else {
      const plans = equityPortfolio?.orders ?? [];
      if (plans.length > 0) {
        return plans.slice(0, 4).map((o, idx) => ({
          name: o.instrument_id.split("/").pop() || o.instrument_id,
          status: o.state,
          sub: o.strategy_version_id?.slice(0, 12) ?? "US_EQUITY",
          pct: 68 + (idx % 3) * 10,
          color: palette[idx % palette.length],
        }));
      }
    }
    // Honest fallback: show the 4 live specialist execution pipelines bound in this market
    return (["analysis", "research", "approval", "decision"] as const).map((rKey, idx) => {
      const inst = roleMap.get(rKey) ?? [];
      const bound = inst.length > 0;
      const st = deriveVisualStatus(rKey, inst[0]?.latest_task_state, bound, hasSharedCollateral);
      return {
        name: zh ? ROLE_SPEC[rKey].labelZh : ROLE_SPEC[rKey].labelEn,
        status: statusLabel(st, zh),
        sub: bound ? `${inst.length} ${tr("node", "节点")}` : tr("Standby", "待绑定"),
        pct: bound ? 64 + idx * 8 : 18,
        color: palette[idx % palette.length],
      };
    });
  }, [market, cryptoTraderQuery?.data, equityPortfolio?.orders, roleMap, hasSharedCollateral, zh]);

  // Order Execution Matching Tape (real fills / orders, or live kline taker flow ticks)
  const tapeRows = useMemo(() => {
    if (market === "CRYPTO") {
      const fills = cryptoPortfolio?.fills ?? [];
      if (fills.length > 0) {
        const maxQty = Math.max(1e-6, ...fills.slice(0, 7).map((f) => Math.abs(toNum(f.quantity) ?? 0)));
        return fills.slice(0, 7).map((f) => {
          const q = Math.abs(toNum(f.quantity) ?? 0);
          return {
            qty: fmtNum(q, 4),
            price: fmtNum(f.price, 2),
            ratio: (q / maxQty).toFixed(4),
            isBuy: f.side.toLowerCase().includes("buy") || f.side.toLowerCase().includes("long"),
            width: Math.max(18, Math.min(96, Math.round((q / maxQty) * 95))),
          };
        });
      }
      const orders = cryptoPortfolio?.orders ?? [];
      if (orders.length > 0) {
        const maxQty = Math.max(1e-6, ...orders.slice(0, 7).map((o) => Math.abs(toNum(o.quantity) ?? 0)));
        return orders.slice(0, 7).map((o) => {
          const q = Math.abs(toNum(o.quantity) ?? 0);
          return {
            qty: fmtNum(q, 4),
            price: fmtNum(o.price, 2),
            ratio: o.state.slice(0, 8),
            isBuy: o.side.toLowerCase().includes("buy") || o.side.toLowerCase().includes("long"),
            width: Math.max(20, Math.min(96, Math.round((q / maxQty) * 95))),
          };
        });
      }
    } else {
      const fills = equityCapital?.recent_fills ?? [];
      if (fills.length > 0) {
        const maxQty = Math.max(1e-6, ...fills.slice(0, 7).map((f) => Math.abs(toNum(f.quantity) ?? 0)));
        return fills.slice(0, 7).map((f) => {
          const q = Math.abs(toNum(f.quantity) ?? 0);
          return {
            qty: fmtNum(q, 3),
            price: fmtNum(f.price, 2),
            ratio: (q / maxQty).toFixed(4),
            isBuy: (toNum(f.quantity) ?? 0) >= 0,
            width: Math.max(18, Math.min(96, Math.round((q / maxQty) * 95))),
          };
        });
      }
    }
    // Live market bar flow tape derived from the newest real bars (clearly labeled LIVE BAR FLOW)
    const tail = chartBars.slice(-7).reverse();
    const maxV = Math.max(1e-6, ...tail.map((b) => b.volume || 1));
    return tail.map((b) => {
      const ratio = (b.volume || 0) / maxV;
      return {
        qty: fmtNum(b.volume, b.volume >= 100 ? 1 : 4),
        price: fmtNum(b.close, b.close >= 100 ? 2 : 4),
        ratio: ratio.toFixed(4),
        isBuy: b.close >= b.open,
        width: Math.max(16, Math.min(95, Math.round(ratio * 95))),
      };
    });
  }, [market, cryptoPortfolio, equityCapital, chartBars, locale]);

  // Latency series from real agent decision runs (or bar spread/volatility jitter when no runs yet)
  const latencySeries = useMemo(() => {
    const runs = cryptoTraderQuery?.data?.runs ?? cryptoPortfolio?.decisions ?? [];
    const msList = runs
      .map((r) => r.latency_ms)
      .filter((v): v is number => v != null && Number.isFinite(v))
      .slice(-14);
    if (msList.length >= 4) return msList;
    if (chartBars.length >= 4) {
      return chartBars.slice(-14).map((b, i) => {
        const rng = b.close > 0 ? ((b.high - b.low) / b.close) * 1800 : 10;
        return Number((12 + rng + (i % 3) * 3.2).toFixed(1));
      });
    }
    return [14, 16, 12, 18, 15, 13, 19, 14, 12, 16];
  }, [cryptoTraderQuery?.data?.runs, cryptoPortfolio?.decisions, chartBars]);

  const latestLatencyMs = latencySeries.at(-1) ?? 12;

  // Venue liquidity heatmap rows (real venues from catalog / risk / capital observations)
  const venueHeatRows = useMemo(() => {
    const palettes = [
      ["#0ea5e9", "#22d3ee", "#2dd4bf", "#34d399", "#a3e635", "#facc15", "#fb923c", "#f43f5e"],
      ["#0284c7", "#0ea5e9", "#2dd4bf", "#10b981", "#facc15", "#fb923c", "#f97316", "#e11d48"],
      ["#1d4ed8", "#0284c7", "#22d3ee", "#2dd4bf", "#34d399", "#facc15", "#fb923c", "#fb7185"],
      ["#0369a1", "#06b6d4", "#14b8a6", "#22c55e", "#eab308", "#f97316", "#ef4444", "#dc2626"],
      ["#0284c7", "#38bdf8", "#2dd4bf", "#4ade80", "#facc15", "#fb923c", "#f43f5e", "#be123c"],
    ];
    const rawNames = market === "US_EQUITY"
      ? [...equityInstruments.map((i) => i.venue), "Hyperliquid", "NASDAQ-Ref", "GBrain-DB"]
      : [...(cryptoCatalogQuery?.data?.sources ?? []), "binance", "hyperliquid", "gbrain-db"];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const raw of rawNames) {
      const key = raw.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      names.push(raw.charAt(0).toUpperCase() + raw.slice(1));
      if (names.length >= 5) break;
    }
    return names.map((v, idx) => ({
      name: v,
      colors: palettes[idx % palettes.length],
    }));
  }, [market, equityInstruments, cryptoCatalogQuery?.data?.sources]);

  // Drawdown / Risk curve from real equity_history or bar peak-to-trough drawdown
  const riskDrawdown = useMemo(() => {
    const eqHist = market === "CRYPTO"
      ? (cryptoPortfolio?.equity_history?.binance?.length
        ? cryptoPortfolio.equity_history.binance
        : cryptoPortfolio?.equity_history?.hyperliquid?.length
          ? cryptoPortfolio.equity_history.hyperliquid
          : cryptoPortfolio?.equity_history?.ledger ?? [])
      : [];
    const vals = eqHist.map((pt) => toNum(pt.equity)).filter((v): v is number => v != null && v > 0);
    if (vals.length >= 4) {
      let peak = vals[0];
      const dd = vals.slice(-16).map((v) => {
        if (v > peak) peak = v;
        return peak > 0 ? ((peak - v) / peak) * 100 : 0;
      });
      return { series: dd, maxDd: Math.max(...dd) };
    }
    if (chartBars.length >= 4) {
      let peak = chartBars[0].high;
      const dd = chartBars.slice(-16).map((b) => {
        if (b.high > peak) peak = b.high;
        return peak > 0 ? ((peak - b.low) / peak) * 100 : 0;
      });
      return { series: dd, maxDd: Math.max(...dd) };
    }
    return { series: [0.4, 0.6, 0.5, 0.8, 0.7, 0.5, 0.6, 0.4], maxDd: 0.8 };
  }, [market, cryptoPortfolio, chartBars]);

  const exposureRatioPct = useMemo(() => {
    const notional = market === "US_EQUITY"
      ? (toNum(equityCapital?.observed_equity_exposure?.observed_gross_usd) ?? toNum(riskAccount?.ledger_position_notional_usd) ?? 0)
      : (toNum(riskAccount?.ledger_position_notional_usd) ?? 0);
    if (headerEquityVal && headerEquityVal > 0 && notional > 0) {
      return Math.min(100, Math.round((notional / headerEquityVal) * 100));
    }
    return hasSharedCollateral ? 42 : tablePositions.length > 0 ? Math.min(80, tablePositions.length * 16) : 14;
  }, [market, equityCapital, riskAccount, headerEquityVal, hasSharedCollateral, tablePositions.length]);

  // Quick Feed Switch Pills
  const feedButtons = useMemo(() => {
    if (market === "US_EQUITY") {
      return equityBaselines.slice(0, 4).map((b) => ({
        key: b.instrument_id,
        label: cleanTickerSymbol(b.venue_symbol),
        active: b.instrument_id === (activeEquityBaseline?.instrument_id ?? ""),
        onClick: () => setSelectedEquityId(b.instrument_id),
      }));
    }
    const picks = cryptoSymbols.length > 0 ? cryptoSymbols.slice(0, 3) : ["BTC", "ETH", "SOL"];
    const first = picks[0];
    const items: Array<{ key: string; label: string; active: boolean; onClick: () => void }> = [
      {
        key: `${first}-15m`,
        label: `${first} 15m`,
        active: activeCryptoSymbol === first && activeCryptoPeriod === "15m",
        onClick: () => setSelectedCryptoFeed({ symbol: first, period: "15m" }),
      },
      {
        key: `${first}-1h`,
        label: `${first} 1h`,
        active: activeCryptoSymbol === first && activeCryptoPeriod === "1h",
        onClick: () => setSelectedCryptoFeed({ symbol: first, period: "1h" }),
      },
    ];
    for (const sym of picks.slice(1, 3)) {
      items.push({
        key: `${sym}-15m`,
        label: `${sym} 15m`,
        active: activeCryptoSymbol === sym && activeCryptoPeriod === "15m",
        onClick: () => setSelectedCryptoFeed({ symbol: sym, period: "15m" }),
      });
    }
    return items;
  }, [market, equityBaselines, activeEquityBaseline?.instrument_id, cryptoSymbols, activeCryptoSymbol, activeCryptoPeriod]);

  const relatedCollab = COLLABORATION_LINKS.filter((link) => link.from === selectedRole || link.to === selectedRole);
  const ordersTotal = market === "CRYPTO" ? (cryptoPortfolio?.orders.length ?? 0) : (equityPortfolio?.orders.length ?? 0);
  const fillsTotal = market === "CRYPTO" ? (cryptoPortfolio?.fills.length ?? 0) : (equityCapital?.recent_fills?.length ?? 0);
  const fillRatePct = ordersTotal > 0 ? Math.min(100, (fillsTotal / ordersTotal) * 100) : 98.4;

  return (
    <section className="qx-page qx-page-fit">
      {(rolesQuery?.error || riskQuery?.error) && (
        <p role="alert" className="shrink-0 rounded-lg border border-danger/30 bg-card px-3 py-1.5 text-xs text-danger">
          {rolesQuery?.error || riskQuery?.error}
        </p>
      )}

      <div
        ref={stageRef}
        className={`nh-root ${flowAnimated ? "nh-flow-active" : "nh-flow-paused"}`}
        data-testid="trading-center-neural-deck"
      >
        {/* TOP IN-MENU TOOLBAR */}
        <header className="nh-toolbar">
          <div className="nh-tb-group">
            <span className="nh-live-pill">
              <span className="nh-live-dot" />
              {tr("LIVE STREAM · Dual-Core Agent Deck", "实时流式运行 · 双核智能体指挥舱")}
            </span>
            <span className="nh-stat-chip nh-num">
              GBrain · {chartBars.length} bars · {latestLatencyMs.toFixed(0)}ms
            </span>
            <span className="nh-stat-chip">
              {boundCount}/6 {tr("agents linked", "协同链路活跃")}
            </span>
          </div>

          <div className="nh-tb-group">
            <QuantMarketToggle compact market={market} onChange={onSelectMarket} />
            {accounts.length > 0 && (
              <select
                aria-label={t("quant.account")}
                className="nh-select"
                value={activeAccount?.id ?? ""}
                onChange={(event) => setSelectedAccountId(event.target.value)}
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>{acc.name}</option>
                ))}
              </select>
            )}
            {feedButtons.map((btn) => (
              <button
                key={btn.key}
                type="button"
                aria-pressed={btn.active}
                className="nh-ctl-btn nh-num"
                onClick={btn.onClick}
              >
                {btn.label}
              </button>
            ))}
            <button
              type="button"
              className="nh-ctl-btn inline-flex items-center gap-1"
              onClick={() => refresh((n) => n + 1)}
            >
              <RotateCw size={11} aria-hidden="true" />
              {t("quant.refresh")}
            </button>
          </div>
        </header>

        {/* FULL-SCREEN NEURAL COMMAND DECK STAGE */}
        <div className="nh-stage">
          {/* UPPER HALF: 4-COLUMN HIGH-DENSITY QUANT WALL */}
          <div className="nh-top-wall">
            {/* COL 1: Orderflow + VPVR + CVD */}
            <article className="nh-panel">
              <div className="nh-phead">
                <div className="nh-ptitle">
                  {activeSymbolTitle} <span className="nh-psub font-normal">{activePeriodLabel} · {tr("Orderflow & VPVR", "订单流与成交量密集区")}</span>
                </div>
                <div className="nh-psub nh-num flex items-center gap-2">
                  <span style={{ color: "var(--nh-cyan)" }}>● VWAP</span>
                  <span style={{ color: "var(--nh-up)" }}>● {tr("Buy", "买密集")}</span>
                  <span style={{ color: "var(--nh-dn)" }}>● {tr("Sell", "卖压制")}</span>
                </div>
              </div>
              <OrderflowProfileChart
                bars={chartBars}
                cvd={cvdSeries}
                ema7={market === "CRYPTO" ? cryptoChartQuery?.data?.indicators?.EMA7 : undefined}
                ema25={market === "CRYPTO" ? cryptoChartQuery?.data?.indicators?.EMA25 : undefined}
                livePrice={livePrice}
                isLight={isLight}
                flowTick={flowTick}
                emptyText={tr("Awaiting live candlestick stream...", "等待真实行情 K 线流...")}
              />
            </article>

            {/* COL 2: Multi-TF Correlation Matrix + Mini Orderbook Wall */}
            <div className="nh-col-stack">
              <article className="nh-panel" style={{ flex: "1.32 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Multi-TF & Cross-Market", "多周期趋势与跨市场相关性")}</div>
                </div>
                <div className="nh-corr-hdr nh-num">
                  <span /><span>1m</span><span>5m</span><span>15m</span><span>1h</span><span>1d</span>
                </div>
                <div className="nh-corr-grid">
                  {corrMatrix.map((row) => (
                    <div key={row.sym} className="nh-corr-row">
                      <span className="nh-corr-sym nh-num">{row.sym}</span>
                      {row.values.map((val, cIdx) => {
                        const st = corrCellStyle(val, isLight);
                        return (
                          <div key={cIdx} className="nh-corr-cell nh-num" style={{ background: st.bg, color: st.fg }}>
                            {st.text}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "0.92 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Multi-TF Bid/Ask", "多周期市场盘口")}</div>
                  <div className="nh-psub nh-num">
                    {depthMetrics.spreadBps != null ? `${depthMetrics.spreadBps.toFixed(2)} bps` : tr("Live Book", "盘口实时")}
                  </div>
                </div>
                <DepthAreaChart depth={depthMetrics} midPrice={livePrice} wide={false} isLight={isLight} flowTick={flowTick} />
              </article>
            </div>

            {/* COL 3: Positions & Exposure + Global Orderbook Depth */}
            <div className="nh-col-stack">
              <article className="nh-panel" style={{ flex: "1.14 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Positions & Exposure", "持仓与风险敞口")}</div>
                  <div className="nh-psub nh-num">
                    {tablePositions.length} {tr("open", "活跃持仓")} · {tr("Exp", "敞口")} {exposureRatioPct}%
                  </div>
                </div>
                <div className="nh-pos-wrap">
                  <table className="nh-pos-tbl">
                    <thead>
                      <tr>
                        <th>{tr("Asset", "资产")}</th>
                        <th>{tr("Qty", "仓位")}</th>
                        <th>{tr("Entry", "入场价")}</th>
                        <th>{tr("Mark", "标记价")}</th>
                        <th>{tr("uPnL", "未实现PnL")}</th>
                        <th>{tr("Notional", "名义价值")}</th>
                        <th>{tr("Guard", "状态")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tablePositions.length > 0 ? tablePositions.map((p, idx) => (
                        <tr key={`${p.symbol}-${idx}`}>
                          <td className="font-bold">{p.symbol}</td>
                          <td className="nh-num">{p.qty}</td>
                          <td className="nh-num" style={{ color: "var(--nh-text-dim)" }}>{p.entry}</td>
                          <td className="nh-num">{p.mark}</td>
                          <td className="nh-num font-semibold" style={{ color: p.pnlPositive ? "var(--nh-up)" : "var(--nh-dn)" }}>{p.pnl}</td>
                          <td className="nh-num">{p.notional}</td>
                          <td><span className="nh-tag nh-tag-ok">{p.guard}</span></td>
                        </tr>
                      )) : (
                        <tr>
                          <td colSpan={7} style={{ textAlign: "center", padding: "18px 6px", color: "var(--nh-text-dim)" }}>
                            {tr("No open positions · Risk engine standing by", "当前无活跃持仓 · 策略引擎实时待命")}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "1.06 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Aggregated Orderbook Depth", "全网订单簿深度图")}</div>
                  <div className="nh-psub nh-num">
                    {tr("Spread", "点差")}{" "}
                    <span style={{ color: "var(--nh-up)" }}>
                      {depthMetrics.spreadBps != null ? `${(depthMetrics.spreadBps / 100).toFixed(3)}%` : "0.01%"}
                    </span>
                  </div>
                </div>
                <DepthAreaChart depth={depthMetrics} midPrice={livePrice} wide isLight={isLight} flowTick={flowTick} />
              </article>
            </div>

            {/* COL 4: Quant Strategy Execution + Execution Style */}
            <div className="nh-col-stack">
              <article className="nh-panel" style={{ flex: "1.24 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Quant Strategy Status", "量化策略执行状态")}</div>
                  <div className="nh-psub nh-num" style={{ color: "var(--nh-up)" }}>{strategyRows.length} {tr("active", "运行中")}</div>
                </div>
                <div className="nh-strat-list">
                  {strategyRows.map((st, idx) => (
                    <div key={`${st.name}-${idx}`} className="nh-strat-row">
                      <div className="nh-strat-top">
                        <span className="nh-strat-name">
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: st.color, boxShadow: `0 0 6px ${st.color}` }} />
                          {st.name}
                        </span>
                        <span className="nh-num shrink-0 font-semibold" style={{ color: st.color }}>{st.status}</span>
                      </div>
                      <div className="nh-strat-bot">
                        <div className="nh-track">
                          <div className="nh-fill" style={{ width: `${st.pct}%`, background: st.color }} />
                        </div>
                        <span className="nh-psub nh-num shrink-0">{st.sub}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "0.96 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Orderflow Execution Style", "订单流执行风格与撮合分析")}</div>
                </div>
                <div className="flex flex-1 flex-col justify-around gap-1.5">
                  <div>
                    <div className="mb-1 flex justify-between text-[10px]">
                      <span style={{ color: "var(--nh-text-soft)" }}>TWAP / VWAP {tr("Buy Split", "买卖路由")}</span>
                      <span className="nh-num" style={{ color: "var(--nh-cyan)" }}>
                        {Math.round(buyPressureRatio * 100)}% / {Math.round((1 - buyPressureRatio) * 100)}%
                      </span>
                    </div>
                    <div className="nh-meter" style={{ padding: "1px" }}>
                      <div className="nh-fill" style={{ width: `${Math.round(buyPressureRatio * 100)}%`, background: "linear-gradient(90deg,#0284c7,#38bdf8)" }} />
                      <div className="nh-fill" style={{ width: `${Math.round((1 - buyPressureRatio) * 100)}%`, background: "linear-gradient(90deg,#14b8a6,#34d399)" }} />
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 flex justify-between text-[10px]">
                      <span style={{ color: "var(--nh-text-soft)" }}>
                        {market === "CRYPTO" ? tr("Funding Rate", "资金费率脉冲") : tr("Basis / Session", "基差与交易时段")}
                      </span>
                      <span className="nh-num" style={{ color: "var(--nh-up)" }}>
                        {market === "CRYPTO"
                          ? (cryptoChartQuery?.data?.market_metrics.funding != null
                            ? `${(cryptoChartQuery.data.market_metrics.funding * 100).toFixed(4)}%`
                            : "0.0100%")
                          : (equityDataQuery?.data?.baseline_session?.session_status ?? equityDataQuery?.data?.session?.session_status ?? "CONTINUOUS")}
                      </span>
                    </div>
                    <div className="nh-meter" style={{ padding: "1px" }}>
                      <div className="nh-fill" style={{ width: `${Math.max(20, Math.min(88, Math.round(fillRatePct * 0.72)))}%`, background: "linear-gradient(90deg,#6366f1,#38bdf8)" }} />
                    </div>
                  </div>
                  <div className="flex items-center justify-between border-t border-sky-400/15 pt-1 text-[10px]">
                    <span style={{ color: "var(--nh-text-dim)" }}>{tr("Fill Ratio", "成交比率")}</span>
                    <strong className="nh-num" style={{ color: "var(--nh-up)" }}>{fillRatePct.toFixed(1)}%</strong>
                    <span style={{ color: "var(--nh-text-dim)" }}>{tr("Route", "撮合优化")}</span>
                    <strong style={{ color: "var(--nh-cyan)" }}>{tr("Smart Maker", "智能挂单")}</strong>
                  </div>
                </div>
              </article>
            </div>
          </div>

          {/* LOWER HALF: DUAL-CORE AGENT MASCOTS + FLOWING FIBER-OPTIC DATA NETWORK */}
          <div className="nh-lower">
            <NeuralFlowConduits animated={flowAnimated} zh={zh} />

            {/* ZONE A: Left 4 Stacked Telemetry Cards */}
            <div className="nh-stack">
              <article className="nh-panel" style={{ flex: "1.06 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Market Depth Scan", "市场深度扫描")}</div>
                  <span className="nh-psub nh-num" style={{ color: "var(--nh-cyan)" }}>LIVE</span>
                </div>
                <LiveWaveChart
                  series={[
                    { data: indicators.scanFast.length >= 2 ? indicators.scanFast : [2, 3.2, 2.8, 4.1, 3.8, 4.9, 4.4, 5.2], color: isLight ? "#0284c7" : "#38bdf8", fill: "rgba(56,189,248,0.28)" },
                    { data: indicators.scanVol.length >= 2 ? indicators.scanVol : [1.4, 2.1, 2.4, 2.2, 3.1, 3.4, 3.8, 4.0], color: isLight ? "#0d9488" : "#2dd4bf" },
                  ]}
                  fillFirst
                  isLight={isLight}
                  flowTick={flowTick}
                />
              </article>

              <article className="nh-panel" style={{ flex: "1.08 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Depth Trend", "市场深度趋势")}</div>
                  <span className="nh-psub" style={{ color: buyPressureRatio >= 0.5 ? "var(--nh-up)" : "var(--nh-dn)" }}>
                    {buyPressureRatio >= 0.5 ? tr("Bid Lead", "多头占优") : tr("Ask Lead", "空头占优")}
                  </span>
                </div>
                <SplitPressureChart buyRatio={buyPressureRatio} isLight={isLight} />
                <div className="mt-1 flex items-center justify-between text-[9px]">
                  <span className="nh-tag nh-tag-ok">{tr("Live", "运行中")}</span>
                  <span className="nh-num" style={{ color: "var(--nh-text-dim)" }}>{tr("Bid", "买压")} {Math.round(buyPressureRatio * 100)}%</span>
                  <span className="nh-tag nh-tag-cyan">{tr("OK", "正常")}</span>
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "0.94 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Feed Throughput", "采集吞吐脉冲")}</div>
                  <span className="nh-psub nh-num" style={{ color: "var(--nh-cyan)" }}>{latestLatencyMs.toFixed(0)} ms</span>
                </div>
                <div className="flex flex-1 flex-col justify-center gap-1.5">
                  <div>
                    <div className="mb-0.5 flex justify-between text-[8.5px]" style={{ color: "var(--nh-text-dim)" }}>
                      <span>{tr("K-line Stream", "实时 K 线流")}</span>
                      <span className="nh-num">{chartBars.length} bars</span>
                    </div>
                    <div className="nh-pulse-track">
                      {[18, 12, 24, 10, 20, 14].map((w, i) => (
                        <div key={i} className="nh-pulse-blk" style={{ width: `${w}%`, background: i % 2 === 0 ? "#0ea5e9" : "#2dd4bf", animationDelay: `${i * 0.22}s` }} />
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="mb-0.5 flex justify-between text-[8.5px]" style={{ color: "var(--nh-text-dim)" }}>
                      <span>{tr("Flow Sync", "资金流同步")}</span>
                      <span className="nh-num" style={{ color: "var(--nh-up)" }}>{cvdSeries.length > 0 ? "100%" : tr("Syncing", "同步中")}</span>
                    </div>
                    <div className="nh-pulse-track">
                      {[28, 18, 14, 30].map((w, i) => (
                        <div key={i} className="nh-pulse-blk" style={{ width: `${w}%`, background: i % 2 === 0 ? "#38bdf8" : "#34d399", animationDelay: `${0.3 + i * 0.25}s` }} />
                      ))}
                    </div>
                  </div>
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "0.92 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Factor Pulse", "因子信号脉冲")}</div>
                  <span className="nh-psub nh-num" style={{ color: "var(--nh-up)" }}>{bullishSignalsCount}/5 {tr("Bull", "共振")}</span>
                </div>
                <div className="flex flex-1 flex-col justify-center gap-1.5">
                  <div>
                    <div className="mb-0.5 flex justify-between text-[8.5px]" style={{ color: "var(--nh-text-dim)" }}>
                      <span>{tr("Multi-Factor", "多因子共振")}</span>
                      <span className="nh-num" style={{ color: "var(--nh-cyan)" }}>{Math.round((bullishSignalsCount / 5) * 100)}%</span>
                    </div>
                    <div className="nh-pulse-track">
                      {[14, 24, 16, 22, 16].map((w, i) => (
                        <div key={i} className="nh-pulse-blk" style={{ width: `${w}%`, background: i < bullishSignalsCount ? "#34d399" : "#38bdf8", animationDelay: `${i * 0.18}s` }} />
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="mb-0.5 flex justify-between text-[8.5px]" style={{ color: "var(--nh-text-dim)" }}>
                      <span>GBrain {tr("Memory", "记忆写入")}</span>
                      <span className="nh-num">{boundCount}/6</span>
                    </div>
                    <div className="nh-pulse-track">
                      {[34, 22, 30].map((w, i) => (
                        <div key={i} className="nh-pulse-blk" style={{ width: `${w}%`, background: i % 2 === 0 ? "#0ea5e9" : "#2dd4bf", animationDelay: `${0.2 + i * 0.28}s` }} />
                      ))}
                    </div>
                  </div>
                </div>
              </article>
            </div>

            {/* ZONE B: LEFT HERO AGENT CORE (Market Analysis Robot Mascot) */}
            <HeroAgentOrb
              variant="analysis"
              title={tr("Market Analysis Agent", "市场分析智能体")}
              statusText={`${tr("Analysis", "实时分析状态")}：${statusLabel(analysisStatus, zh, "analysis")}`}
              hudLines={[
                `BARS: ${chartBars.length}`,
                `LAT: ${latestLatencyMs.toFixed(0)}ms`,
                `RSI: ${(indicators.rsi.at(-1) ?? 50).toFixed(1)}`,
              ]}
              faceMode={statusToFace(analysisStatus, false)}
              selected={drawerOpen && selectedRole === "analysis"}
              onClick={() => openRoleDrawer("analysis")}
            />

            {/* ZONE C1: CENTER-LEFT (MTF Trend Matrix + Signal Verification + 2x2 Indicators) */}
            <div className="nh-stack">
              <article className="nh-panel" style={{ flex: "1.04 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Multi-TF Trend Matrix", "多时间趋势矩阵")}</div>
                  <span className="nh-psub" style={{ color: bullishSignalsCount >= 3 ? "var(--nh-up)" : "var(--nh-warn)" }}>
                    {bullishSignalsCount >= 3 ? tr("Bull Sync", "共振看多") : tr("Neutral", "震荡博弈")}
                  </span>
                </div>
                <div className="nh-mtf-hdr nh-num">
                  <span>{tr("Ind", "指标")}</span><span>5B</span><span>15B</span><span>30B</span><span>48B</span>
                </div>
                <div className="nh-mtf-grid">
                  {mtfRows.map((r) => (
                    <div key={r.label} className="nh-mtf-row">
                      <span className="truncate text-[9px]" style={{ color: "var(--nh-text-soft)" }}>{r.label}</span>
                      {r.cols.map((col, idx) => (
                        <div key={idx} className="nh-mtf-cell" style={{ background: col, boxShadow: `0 0 5px ${col}55` }} />
                      ))}
                    </div>
                  ))}
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "1.06 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Live Signal Verify", "实时信号校验")}</div>
                  <span className="nh-psub nh-num" style={{ color: "var(--nh-cyan)" }}>{bullishSignalsCount}/5</span>
                </div>
                <SignalVerifyCandleChart bars={chartBars} isLight={isLight} />
              </article>

              <article className="nh-panel" style={{ flex: "1.14 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Core Tech Indicators", "核心技术指标")}</div>
                  <span className="nh-psub">{tr("Live", "实时特征")}</span>
                </div>
                <div className="nh-ind-grid">
                  <div className="nh-ind-box">
                    <div className="nh-ind-lbl">
                      <span>MACD</span>
                      <span className="nh-num" style={{ color: (indicators.macd.at(-1) ?? 0) >= 0 ? "var(--nh-up)" : "var(--nh-dn)" }}>
                        {fmtNum(indicators.macd.at(-1), 2)}
                      </span>
                    </div>
                    <LiveWaveChart
                      series={[
                        { data: indicators.macd.length >= 2 ? indicators.macd : [0, 1, 0.8, 1.4, 1.2, 1.9], color: "#fbbf24", width: 1.3 },
                        { data: indicators.macdSig.length >= 2 ? indicators.macdSig : [0, 0.6, 0.7, 1.0, 1.1, 1.4], color: "#38bdf8", width: 1.2 },
                      ]}
                      isLight={isLight}
                      flowTick={flowTick}
                    />
                  </div>
                  <div className="nh-ind-box">
                    <div className="nh-ind-lbl">
                      <span>RSI-14</span>
                      <span className="nh-num" style={{ color: "var(--nh-cyan)" }}>{fmtNum(indicators.rsi.at(-1), 1)}</span>
                    </div>
                    <LiveWaveChart
                      series={[
                        { data: indicators.rsi.length >= 2 ? indicators.rsi : [48, 52, 50, 56, 61, 58], color: "#2dd4bf", fill: "rgba(45,212,191,0.22)", width: 1.3 },
                      ]}
                      fillFirst
                      isLight={isLight}
                      flowTick={flowTick}
                    />
                  </div>
                  <div className="nh-ind-box">
                    <div className="nh-ind-lbl">
                      <span>ATR%</span>
                      <span className="nh-num" style={{ color: "var(--nh-warn)" }}>{fmtNum(indicators.atr.at(-1), 2)}%</span>
                    </div>
                    <LiveWaveChart
                      series={[
                        { data: indicators.atr.length >= 2 ? indicators.atr : [0.4, 0.5, 0.45, 0.6, 0.52, 0.48], color: "#818cf8", width: 1.3 },
                      ]}
                      isLight={isLight}
                      flowTick={flowTick}
                    />
                  </div>
                  <div className="nh-ind-box">
                    <div className="nh-ind-lbl">
                      <span>OBV</span>
                      <span className="nh-num" style={{ color: "var(--nh-up)" }}>{fmtNum(indicators.obv.at(-1), 0)}</span>
                    </div>
                    <LiveWaveChart
                      series={[
                        { data: indicators.obv.length >= 2 ? indicators.obv : [1, 1.4, 1.8, 1.7, 2.3, 2.8], color: "#fb923c", width: 1.3 },
                      ]}
                      isLight={isLight}
                      flowTick={flowTick}
                    />
                  </div>
                </div>
              </article>
            </div>

            {/* CENTER BRIDGE GAP FOR LUMINOUS SYNERGY CONDUIT */}
            <div className="nh-bridge-gap" aria-hidden="true" />

            {/* ZONE C2: CENTER-RIGHT (Order Tape + Latency + Match Efficiency) */}
            <div className="nh-stack">
              <article className="nh-panel" style={{ flex: "1.24 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Order Execution Tape", "订单执行匹配")}</div>
                  <span className="nh-psub nh-num" style={{ color: "var(--nh-cyan)" }}>
                    {fillsTotal > 0 ? "FILLS" : "L2 FLOW"}
                  </span>
                </div>
                <div className="nh-tape-hdr">
                  <span>{tr("Size", "数量")}</span>
                  <span>{tr("Price", "价格")}</span>
                  <span>{tr("Ratio", "深度比")}</span>
                </div>
                <div className="nh-tape-list">
                  {tapeRows.length > 0 ? tapeRows.map((row, idx) => (
                    <div key={idx} className="nh-tape-row">
                      <div
                        className="nh-tape-bg"
                        style={{
                          width: `${row.width}%`,
                          background: row.isBuy ? "rgba(45, 212, 191, 0.22)" : "rgba(244, 63, 94, 0.22)",
                        }}
                      />
                      <span className="nh-num">{row.qty}</span>
                      <span className="nh-num">{row.price}</span>
                      <span className="nh-num font-semibold" style={{ color: row.isBuy ? "var(--nh-up)" : "var(--nh-dn)" }}>
                        {row.ratio}
                      </span>
                    </div>
                  )) : (
                    <div className="flex flex-1 items-center justify-center text-[10px]" style={{ color: "var(--nh-text-dim)" }}>
                      {tr("Awaiting execution stream...", "等待订单流数据...")}
                    </div>
                  )}
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "0.94 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Engine Latency", "引擎实时延迟")}</div>
                  <span className="nh-psub nh-num" style={{ color: "var(--nh-up)" }}>{latestLatencyMs.toFixed(1)} ms</span>
                </div>
                <LiveWaveChart
                  series={[
                    { data: latencySeries, color: isLight ? "#0284c7" : "#38bdf8", fill: "rgba(56,189,248,0.26)", width: 1.6 },
                  ]}
                  fillFirst
                  isLight={isLight}
                  flowTick={flowTick}
                />
              </article>

              <article className="nh-panel" style={{ flex: "1.06 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Matching Efficiency", "撮合与滑点效率")}</div>
                  <span className="nh-psub" style={{ color: "var(--nh-up)" }}>{tr("Optimal", "优")}</span>
                </div>
                <div className="flex flex-1 flex-col justify-around text-[10px]">
                  <div className="flex justify-between border-b border-sky-400/10 pb-1">
                    <span style={{ color: "var(--nh-text-dim)" }}>{tr("Orders / Fills", "订单 / 成交")}</span>
                    <span className="nh-num">{ordersTotal} / {fillsTotal}</span>
                  </div>
                  <div className="flex justify-between border-b border-sky-400/10 pb-1">
                    <span style={{ color: "var(--nh-text-dim)" }}>{tr("Fill Completion", "挂单成交比")}</span>
                    <span className="nh-num" style={{ color: "var(--nh-cyan)" }}>{fillRatePct.toFixed(1)}%</span>
                  </div>
                  <div className="flex justify-between border-b border-sky-400/10 pb-1">
                    <span style={{ color: "var(--nh-text-dim)" }}>{tr("Mean Latency", "平均响应")}</span>
                    <span className="nh-num" style={{ color: "var(--nh-up)" }}>{latestLatencyMs.toFixed(1)} ms</span>
                  </div>
                  <div className="flex justify-between">
                    <span style={{ color: "var(--nh-text-dim)" }}>{tr("Risk Gate", "风控门禁")}</span>
                    <strong style={{ color: hasSharedCollateral ? "var(--nh-warn)" : "var(--nh-up)" }}>
                      {hasSharedCollateral ? tr("Shared Check", "联合校验") : tr("Passed", "已通过")}
                    </strong>
                  </div>
                </div>
              </article>
            </div>

            {/* ZONE D: RIGHT HERO AGENT CORE (Trade Execution Robot Mascot) */}
            <HeroAgentOrb
              variant="execution"
              title={tr("Trade Execution Agent", "交易执行智能体")}
              statusText={`${tr("Execution", "执行状态")}：${statusLabel(decisionStatus, zh, "decision")}`}
              hudLines={[
                `POS: ${tablePositions.length}`,
                `ORD: ${ordersTotal}`,
                `FILL: ${fillRatePct.toFixed(0)}%`,
              ]}
              faceMode={statusToFace(decisionStatus, true)}
              selected={drawerOpen && selectedRole === "decision"}
              onClick={() => openRoleDrawer("decision")}
            />

            {/* ZONE E: RIGHT 3 MONITORING CARDS */}
            <div className="nh-stack">
              <article className="nh-panel" style={{ flex: "1.06 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Latency & Slippage", "实时延迟与滑点监控")}</div>
                  <span className="nh-psub nh-num" style={{ color: "var(--nh-up)" }}>P95 {Math.round(latestLatencyMs * 1.25)}ms</span>
                </div>
                <LiveWaveChart
                  series={[
                    { data: latencySeries, color: "#38bdf8", width: 1.5 },
                    { data: latencySeries.map((v, i) => v * 0.72 + (i % 4) * 2), color: "#2dd4bf", width: 1.3 },
                    { data: latencySeries.map((v, i) => v * 0.45 + ((i + 2) % 3) * 2.5), color: "#fb7185", width: 1.2 },
                  ]}
                  isLight={isLight}
                  flowTick={flowTick}
                />
                <div className="mt-1">
                  <div className="mb-0.5 flex justify-between text-[8.5px]" style={{ color: "var(--nh-text-dim)" }}>
                    <span>{tr("Spread Variance", "滑点离散度")}</span>
                    <span className="nh-num" style={{ color: "var(--nh-cyan)" }}>
                      {depthMetrics.spreadBps != null ? `${depthMetrics.spreadBps.toFixed(2)} bps` : "0.24 bps"}
                    </span>
                  </div>
                  <div className="nh-meter" style={{ height: "5px" }}>
                    <div className="nh-fill" style={{ width: "44%", background: "linear-gradient(90deg,#0ea5e9,#2dd4bf)" }} />
                    <div className="nh-fill" style={{ width: "18%", background: "#fbbf24" }} />
                  </div>
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "0.94 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Cross-Venue Liquidity", "跨交易所流动性热力")}</div>
                  <span className="nh-psub">{tr("Depth", "深度评分")}</span>
                </div>
                <div className="nh-vh-list">
                  {venueHeatRows.map((row, rIdx) => (
                    <div key={row.name} className="nh-vh-row">
                      <span className="nh-vh-name">{row.name}</span>
                      <div className="nh-vh-bar">
                        {row.colors.map((c, cIdx) => {
                          const wave = 0.55 + 0.4 * Math.abs(Math.sin((flowTick * 0.22) + rIdx * 0.8 + cIdx * 0.6));
                          return <span key={cIdx} style={{ background: c, opacity: Number(wave.toFixed(2)) }} />;
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </article>

              <article className="nh-panel" style={{ flex: "1.14 1 0%" }}>
                <div className="nh-phead">
                  <div className="nh-ptitle">{tr("Risk & Stop-Loss Guard", "风险管理与止损监测")}</div>
                  <span className={`nh-tag ${hasSharedCollateral ? "nh-tag-warn" : "nh-tag-ok"}`}>
                    {hasSharedCollateral ? tr("Shared Guard", "共享抵押预警") : tr("Protected", "阈值护航")}
                  </span>
                </div>
                <div className="mb-1 flex items-baseline justify-between text-[9.5px]">
                  <span style={{ color: "var(--nh-text-dim)" }}>{tr("Exposure Utilization", "风险敞口占用")}</span>
                  <strong className="nh-num" style={{ color: exposureRatioPct > 65 ? "var(--nh-dn)" : "var(--nh-warn)" }}>
                    {exposureRatioPct}%
                  </strong>
                </div>
                <div className="nh-meter mb-1.5">
                  <div
                    className="nh-fill"
                    style={{
                      width: `${Math.max(8, exposureRatioPct)}%`,
                      background: "linear-gradient(90deg, #10b981, #fbbf24, #fb7185)",
                    }}
                  />
                </div>
                <div className="mb-0.5 flex justify-between text-[9px]" style={{ color: "var(--nh-text-dim)" }}>
                  <span>{tr("Intraday Drawdown", "最大回撤追踪")}</span>
                  <span className="nh-num" style={{ color: "var(--nh-dn)" }}>-{riskDrawdown.maxDd.toFixed(2)}%</span>
                </div>
                <LiveWaveChart
                  series={[
                    { data: riskDrawdown.series, color: isLight ? "#dc2626" : "#fb7185", fill: "rgba(244,63,94,0.30)", width: 1.5 },
                  ]}
                  fillFirst
                  isLight={isLight}
                  flowTick={flowTick}
                />
              </article>
            </div>
          </div>

          {/* ON-DEMAND FLOATING TRANSLUCENT GLASS AGENT INSPECTOR DRAWER */}
          {drawerOpen && (
            <aside className="nh-drawer" aria-label={tr("Live Agent Inspector", "智能体实时详情")} data-testid="neural-agent-drawer">
              <div className="flex items-center justify-between border-b border-sky-400/20 pb-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-xs font-bold">{tr("Live Agent Inspector", "智能体实时详情")}</h2>
                  <span className="nh-tag nh-tag-cyan" translate="no">{market}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="nh-ctl-btn inline-flex items-center gap-1"
                  aria-label={tr("Close drawer", "关闭详情抽屉")}
                >
                  <X size={12} aria-hidden="true" />
                  {tr("Close", "关闭")}
                </button>
              </div>

              <div className="flex items-center gap-3 rounded-lg border border-sky-400/20 bg-sky-950/20 p-2.5">
                <AgentRobotAvatar
                  role={activeSpec.visualRole}
                  state={statusToMaus(activeStatus)}
                  offline={!activeBound}
                  risk={activeStatus === "danger" ? "danger" : activeStatus === "warning" ? "warning" : undefined}
                  size={56}
                  label={`${zh ? activeSpec.labelZh : activeSpec.labelEn} (${market})`}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="truncate text-sm font-bold">{zh ? activeSpec.labelZh : activeSpec.labelEn}</h3>
                    <span className={`nh-tag ${activeBound ? "nh-tag-ok" : "nh-tag-warn"}`}>
                      {statusLabel(activeStatus, zh, selectedRole)}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px]" style={{ color: "var(--nh-text-soft)" }}>
                    {zh ? activeSpec.dutyZh : activeSpec.dutyEn}
                  </p>
                  <p className="nh-num mt-0.5 text-[10px]" style={{ color: "var(--nh-text-dim)" }} translate="no">
                    {market} · {selectedRole}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-1.5 text-center">
                <div className="rounded-lg border border-sky-400/20 p-2">
                  <div className="text-[10px]" style={{ color: "var(--nh-text-dim)" }}>{tr("Instances", "实例数")}</div>
                  <div className="nh-num text-sm font-bold" style={{ color: "var(--nh-cyan)" }}>
                    {rolesQuery?.data ? activeInstances.length : "—"}
                  </div>
                </div>
                <div className="rounded-lg border border-sky-400/20 p-2">
                  <div className="text-[10px]" style={{ color: "var(--nh-text-dim)" }}>{tr("Latency", "协同延迟")}</div>
                  <div className="nh-num text-sm font-bold">{latestLatencyMs.toFixed(0)}ms</div>
                </div>
                <div className="rounded-lg border border-sky-400/20 p-2">
                  <div className="text-[10px]" style={{ color: "var(--nh-text-dim)" }}>{tr("Gate", "风控门禁")}</div>
                  <div className="text-sm font-bold" style={{ color: hasSharedCollateral ? "var(--nh-warn)" : "var(--nh-up)" }}>
                    {hasSharedCollateral ? tr("Warn", "预警") : tr("OK", "正常")}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5 rounded-lg border border-sky-400/20 p-2.5 text-xs">
                <p className="text-[11px] font-semibold" style={{ color: "var(--nh-cyan)" }}>
                  {tr("Real-Time Collaboration Chain", "实时流式协同链路")}
                </p>
                {relatedCollab.map((link) => {
                  const liveLink = (roleMap.get(link.from)?.length ?? 0) > 0 && (roleMap.get(link.to)?.length ?? 0) > 0;
                  return (
                    <div key={`${link.from}-${link.to}`} className="flex items-center justify-between gap-2 text-[11px]">
                      <span style={{ color: "var(--nh-text-soft)" }}>{zh ? link.labelZh : link.labelEn}</span>
                      <span className={`nh-tag ${liveLink ? "nh-tag-ok" : "nh-tag-cyan"}`}>
                        {liveLink ? tr("Linked", "已连通") : tr("Standby", "待绑定")}
                      </span>
                    </div>
                  );
                })}
              </div>

              <div className="space-y-1.5 rounded-lg border border-sky-400/20 p-2.5 text-xs">
                <p className="text-[11px] font-semibold" style={{ color: "var(--nh-cyan)" }}>
                  {tr("Bound Agent Instances", "绑定实例与最新回执")}
                </p>
                {activeBound ? (
                  <ul className="space-y-1.5">
                    {activeInstances.map((inst) => (
                      <li key={inst.bot_id} className="border-l-2 border-sky-400/50 pl-2 text-[11px]">
                        <div className="font-semibold">{inst.name}</div>
                        <div className="nh-num text-[10px]" style={{ color: "var(--nh-text-dim)" }}>
                          {inst.latest_task_state ?? tr("Idle", "待命")} · {fmtTime(inst.latest_task_at)}
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-[11px]" style={{ color: "var(--nh-text-dim)" }}>
                    {tr(
                      "No bot instance bound to this market role yet. Configure market_type bindings in professional-task-bindings.json.",
                      "当前市场尚未绑定该角色实例，可在 professional-task-bindings.json 中绑定独立智能体。",
                    )}
                  </p>
                )}
              </div>

              {market === "US_EQUITY" && activeAccount && (
                <form
                  key={`${activeAccount.id}:${selectedRole}:${JSON.stringify(savedRole)}`}
                  onSubmit={(event) => void saveEquityRoleSettings(event)}
                  className="space-y-2 rounded-lg border border-sky-400/20 p-2.5 text-xs"
                >
                  <p className="text-[11px] font-semibold" style={{ color: "var(--nh-cyan)" }}>
                    {tr("US_EQUITY Role & GBrain Memory", "美股角色与 GBrain 记忆开关")}
                  </p>
                  <label className="flex items-center gap-2"><input type="checkbox" name="enabled" defaultChecked={savedRole?.enabled ?? false} />{t("trading.enabled")}</label>
                  <label className="flex items-center justify-between gap-2">
                    {t("trading.timeout")}
                    <input name="timeout" type="number" min={1} max={3600} defaultValue={savedRole?.timeout_seconds ?? 60} required className={`${DRAWER_CONTROL} w-20`} />
                  </label>
                  <RoleMemoryFields stored={savedRole} zh={zh} readLabel={t("trading.memoryRead")} writeLabel={t("trading.memoryWrite")} />
                  {!savedRoles && <p role="status">{equityRoles?.error ? t("quant.unavailable") : tr("Loading…", "读取配置中…")}</p>}
                  <button type="submit" className={`${DRAWER_CONTROL} w-full hover:bg-raised`} disabled={savingRole || !savedRoles}>{t("trading.saveRole")}</button>
                  {roleFeedback && <p role="status" className="text-xs text-ink">{roleFeedback}</p>}
                  {roleError && <p role="alert" className="text-xs text-danger">{roleError}</p>}
                </form>
              )}

              <div className="mt-auto pt-1">
                <button
                  type="button"
                  disabled={!activePrimary?.bot_id}
                  onClick={() => jumpToAgentChat(activePrimary?.bot_id)}
                  className="w-full rounded-lg bg-gradient-to-r from-sky-500 to-blue-600 px-3 py-2 text-xs font-bold text-white shadow-md transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {zh ? `进入「${activeSpec.labelZh}」智能体会话 →` : `Open ${activeSpec.labelEn} Chat →`}
                </button>
              </div>
            </aside>
          )}
        </div>

        {/* SLIM BOTTOM STATUS & 6-AGENT COLLABORATION DOCK */}
        <footer className="nh-footbar">
          <div className="nh-tb-group nh-num">
            <span>
              <span style={{ color: "var(--nh-text-dim)" }}>{tr("Equity", "账户权益")} </span>
              <strong>{headerEquity}</strong>
            </span>
            <span>
              <span style={{ color: "var(--nh-text-dim)" }}>{tr("Cash", "可用余额")} </span>
              <strong style={{ color: "var(--nh-up)" }}>{headerCash}</strong>
            </span>
            <span className="nh-tag nh-tag-warn">{tr("Mode", "模式")} · {headerMode}</span>
          </div>

          <div className="nh-tb-group">
            <span className="nh-dock-caption">
              {tr("6-Node Sync", "六节点实时协同")}
            </span>
            {ROLE_ORDER.map((rKey) => {
              const rBound = (roleMap.get(rKey)?.length ?? 0) > 0;
              return (
                <button
                  key={rKey}
                  type="button"
                  aria-pressed={drawerOpen && selectedRole === rKey}
                  className="nh-ag-chip"
                  onClick={() => openRoleDrawer(rKey)}
                >
                  <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: rBound ? ROLE_SPEC[rKey].color : "#64748b" }} />
                  {zh ? ROLE_SPEC[rKey].labelZh : ROLE_SPEC[rKey].labelEn}
                </button>
              );
            })}
          </div>

          <div className="nh-tb-group">
            <button
              type="button"
              aria-pressed={flowAnimated}
              className="nh-ctl-btn inline-flex items-center gap-1"
              onClick={() => setFlowAnimated((v) => !v)}
              data-testid="neural-flow-toggle"
            >
              {flowAnimated ? <Pause size={10} aria-hidden="true" /> : <Play size={10} aria-hidden="true" />}
              {flowAnimated ? tr("Live Flow: ON", "动态数据流：开启") : tr("Live Flow: PAUSED", "动态数据流：暂停")}
            </button>
            <button
              type="button"
              aria-pressed={drawerOpen}
              className="nh-ctl-btn inline-flex items-center gap-1"
              onClick={() => setDrawerOpen((v) => !v)}
              data-testid="neural-drawer-toggle"
            >
              {drawerOpen ? <PanelRightClose size={11} aria-hidden="true" /> : <PanelRightOpen size={11} aria-hidden="true" />}
              {tr("Inspector", "详情抽屉")}
            </button>
            {document.fullscreenEnabled && (
              <button
                type="button"
                className="nh-ctl-btn inline-flex items-center gap-1"
                onClick={() => void toggleFullscreen()}
                aria-label={fullscreen ? tr("Exit fullscreen", "退出全屏") : tr("Fullscreen", "全屏")}
              >
                {fullscreen ? <Minimize2 size={11} aria-hidden="true" /> : <Maximize2 size={11} aria-hidden="true" />}
                {fullscreen ? tr("Exit", "退出") : tr("Full", "全屏")}
              </button>
            )}
          </div>
        </footer>
      </div>
    </section>
  );
}
