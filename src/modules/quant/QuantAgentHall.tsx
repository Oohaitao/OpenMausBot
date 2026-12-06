import { useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Maximize2, Minimize2, RotateCw } from "lucide-react";
import {
  QUANT_MARKET_TYPES,
  type QuantAccount,
  type QuantEquityInstrumentData,
  type QuantInstrumentCatalog,
  type QuantMarketCatalog,
  type QuantMarketChart,
  type QuantMarketType,
} from "../../../shared/quant-market";
import type { QuantEquityShadowPortfolio, QuantMarketRisk } from "../../../shared/quant-trading";
import type { RobotVisualRole } from "../../../packages/phone-protocol/src/robot-visual";
import { AgentRobotAvatar } from "@/components/AgentRobotAvatar";
import type { MausState } from "@/lib/mascot";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import "./agent-hall.css";

type ProfessionalRoleKey = "analysis" | "decision" | "reflection" | "news" | "research" | "approval";
type HallCamera = "overview" | "high" | "focus";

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

const ROLE_LISTS = ["roles"] as const;
const RISK_LISTS = ["accounts", "shared_collateral"] as const;
const INSTRUMENT_LISTS = ["instruments"] as const;
const CRYPTO_CATALOG_LISTS = ["sources", "symbols"] as const;
const CHART_LISTS = ["klines"] as const;
const EQUITY_DATA_LISTS = ["klines", "flows"] as const;
const PORTFOLIO_LISTS = ["positions", "reservations", "orders", "fills", "blockers"] as const;
const ACCOUNT_LISTS = ["accounts"] as const;
const CONTROL = "min-h-10 rounded-lg border border-hairline bg-card px-3 py-1.5 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

interface RoleSpec {
  visualRole: RobotVisualRole;
  color: string;
  labelEn: string;
  labelZh: string;
  dutyEn: string;
  dutyZh: string;
  logoPath: string;
  x: number;
  y: number;
  highX: number;
  highY: number;
}

const ROLE_SPEC: Record<ProfessionalRoleKey, RoleSpec> = {
  analysis: {
    visualRole: "market", color: "#60C9FF", labelEn: "Analysis", labelZh: "行情分析",
    dutyEn: "Market & signal analysis", dutyZh: "行情与信号分析",
    logoPath: "M-10 6 -3-2 2 2 10-7 M4-7H10V-1",
    x: 270, y: 274, highX: 330, highY: 236,
  },
  news: {
    visualRole: "news", color: "#60C9FF", labelEn: "News & Macro", labelZh: "新闻宏观",
    dutyEn: "Filings, events & macro", dutyZh: "公告、财报与宏观事件",
    logoPath: "M-9-8H9V8H-9Z M-5-4H5 M-5 0H5 M-5 4H1",
    x: 690, y: 274, highX: 630, highY: 236,
  },
  research: {
    visualRole: "research", color: "#B69AF7", labelEn: "Research", labelZh: "策略研究",
    dutyEn: "Factors, AI DSL & Python lab", dutyZh: "因子与策略实验研究",
    logoPath: "M-3-9H3 M-2-9V-1L-8 8H8L2-1V-9 M-5 4H5",
    x: 158, y: 382, highX: 215, highY: 368,
  },
  decision: {
    visualRole: "decision", color: "#EAC65B", labelEn: "Decision", labelZh: "交易决策",
    dutyEn: "Approved strategy intentions", dutyZh: "批准策略意图决策",
    logoPath: "M0-10V-2 M0-2-8 6 M0-2 8 6 M-8 6V10 M8 6V10 M0-10-3-7 M0-10 3-7",
    x: 802, y: 382, highX: 745, highY: 368,
  },
  approval: {
    visualRole: "approval", color: "#FF9364", labelEn: "Approval", labelZh: "风控审批",
    dutyEn: "Gate review & risk compliance", dutyZh: "准入审批与风险合规",
    logoPath: "M0-10 8-6V1Q6 7 0 10Q-6 7-8 1V-6Z M-4 0-1 3 5-3",
    x: 295, y: 492, highX: 330, highY: 498,
  },
  reflection: {
    visualRole: "reflection", color: "#94B9C9", labelEn: "Reflection", labelZh: "复盘记忆",
    dutyEn: "Post-trade review & GBrain memory", dutyZh: "交易复盘与 GBrain 记忆",
    logoPath: "M-7-5A9 9 0 1 1-8 5 M-7-5V-10 M-7-5H-2 M0-4V1L4 3",
    x: 665, y: 492, highX: 630, highY: 498,
  },
};

const ROLE_ORDER: readonly ProfessionalRoleKey[] = ["analysis", "news", "research", "decision", "approval", "reflection"];

const COLLABORATION_LINKS: ReadonlyArray<{ from: ProfessionalRoleKey; to: ProfessionalRoleKey; labelEn: string; labelZh: string }> = [
  { from: "news", to: "analysis", labelEn: "Macro/Filings → Analysis", labelZh: "宏观资讯 → 行情分析" },
  { from: "analysis", to: "research", labelEn: "Signals → Strategy Lab", labelZh: "行情信号 → 策略研究" },
  { from: "research", to: "approval", labelEn: "Candidates → Gate Review", labelZh: "候选策略 → 风控审批" },
  { from: "approval", to: "decision", labelEn: "Approved Pool → Decision", labelZh: "准入策略池 → 交易决策" },
  { from: "decision", to: "reflection", labelEn: "Settlement → Reflection", labelZh: "结算结果 → 复盘记忆" },
];

const DB_PARTICLES: ReadonlyArray<{ x: number; y: number; r: number; c: string; o: number }> = [
  { x: 432, y: 342, r: 1.7, c: "#60C9FF", o: 0.9 }, { x: 454, y: 326, r: 1.4, c: "#B69AF7", o: 0.85 },
  { x: 480, y: 318, r: 2.0, c: "#EAC65B", o: 0.92 }, { x: 506, y: 328, r: 1.5, c: "#60C9FF", o: 0.86 },
  { x: 526, y: 344, r: 1.6, c: "#A3E635", o: 0.84 }, { x: 444, y: 358, r: 1.5, c: "#94B9C9", o: 0.82 },
  { x: 468, y: 348, r: 1.9, c: "#60C9FF", o: 0.95 }, { x: 493, y: 352, r: 1.8, c: "#B69AF7", o: 0.88 },
  { x: 515, y: 364, r: 1.4, c: "#EAC65B", o: 0.8 }, { x: 456, y: 374, r: 1.6, c: "#60C9FF", o: 0.86 },
  { x: 482, y: 378, r: 1.9, c: "#94B9C9", o: 0.9 }, { x: 504, y: 372, r: 1.5, c: "#FF9364", o: 0.78 },
  { x: 438, y: 368, r: 1.3, c: "#B69AF7", o: 0.72 }, { x: 522, y: 356, r: 1.3, c: "#60C9FF", o: 0.78 },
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

function statusLabel(status: VisualStatus, zh: boolean): string {
  switch (status) {
    case "sleeping": return zh ? "待接入" : "Pending";
    case "danger": return zh ? "异常" : "Error";
    case "warning": return zh ? "风险预警" : "Warning";
    case "executing": return zh ? "执行中" : "Executing";
    case "syncing": return zh ? "同步中" : "Syncing";
    case "thinking": return zh ? "AI 思考" : "Thinking";
    case "watching": return zh ? "行情监控" : "Watching";
    default: return zh ? "正常运行" : "Online";
  }
}

function buildSparklinePoints(
  bars: Array<{ open: number; high: number; low: number; close: number }>,
  x0: number,
  y0: number,
  w: number,
  h: number,
) {
  const sample = bars.slice(-28);
  if (sample.length < 2) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const b of sample) {
    if (b.low < min) min = b.low;
    if (b.high > max) max = b.high;
  }
  const span = max - min || 1;
  const step = w / sample.length;
  const candles = sample.map((b, idx) => {
    const cx = x0 + idx * step + step * 0.5;
    const toY = (v: number) => y0 + h - ((v - min) / span) * h;
    const yHigh = toY(b.high);
    const yLow = toY(b.low);
    const yOpen = toY(b.open);
    const yClose = toY(b.close);
    return {
      cx,
      yHigh,
      yLow,
      bodyTop: Math.min(yOpen, yClose),
      bodyH: Math.max(1.5, Math.abs(yClose - yOpen)),
      up: b.close >= b.open,
    };
  });
  const line = candles.map((c) => `${c.cx.toFixed(1)},${(c.up ? c.bodyTop : c.bodyTop + c.bodyH).toFixed(1)}`).join(" ");
  return { candles, line, min, max, barW: Math.max(2, step * 0.56) };
}

export function QuantAgentHall({
  market,
  onSelectMarket,
}: {
  market: QuantMarketType;
  onSelectMarket?: (next: QuantMarketType) => void;
}) {
  const uid = useId();
  const locale = intlLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const tr = (en: string, cn: string) => (zh ? cn : en);
  const [selectedRole, setSelectedRole] = useState<ProfessionalRoleKey>("analysis");
  const [camera, setCamera] = useState<HallCamera>("overview");
  const [revision, refresh] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);

  const rolesQuery = useQuantQuery<ProfessionalRolesResponse>(
    `/api/quant/professional-roles?market_type=${market}`, revision, ROLE_LISTS, 15_000,
  );
  const riskQuery = useQuantQuery<QuantMarketRisk>(
    `/api/quant/trading/market-risk?market_type=${market}`, revision, RISK_LISTS, 30_000,
  );
  const catalogQuery = useQuantQuery<QuantInstrumentCatalog>(
    market === "US_EQUITY" ? "/api/quant/market/instruments?market_type=US_EQUITY" : null, revision, INSTRUMENT_LISTS, 60_000,
  );
  const cryptoCatalogQuery = useQuantQuery<QuantMarketCatalog>(
    market === "CRYPTO" ? "/api/quant/market/catalog" : null, revision, CRYPTO_CATALOG_LISTS, 60_000,
  );
  const accountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(
    market === "US_EQUITY" ? "/api/quant/accounts?market_type=US_EQUITY" : "/api/quant/accounts",
    revision, ACCOUNT_LISTS,
  );
  const accounts = accountsQuery?.data?.accounts ?? [];
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const activeAccount = accounts.find((item) => String(item.id) === selectedAccountId) ?? accounts[0];

  const equityInstruments = catalogQuery?.data?.instruments ?? [];
  const researchPool = catalogQuery?.data?.research_pool;
  const firstEquityBaseline = researchPool?.baselines[0]
    ?? equityInstruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && item.baseline)?.baseline
    ?? null;
  const equityDataQuery = useQuantQuery<QuantEquityInstrumentData>(
    market === "US_EQUITY" && firstEquityBaseline
      ? `/api/quant/market/instrument-data?${new URLSearchParams({ market_type: "US_EQUITY", instrument_id: firstEquityBaseline.instrument_id, minutes: "120" })}`
      : null,
    revision, EQUITY_DATA_LISTS, 30_000,
  );
  const equityPortfolioQuery = useQuantQuery<QuantEquityShadowPortfolio>(
    market === "US_EQUITY" && activeAccount
      ? `/api/quant/trading/equity-portfolio?market_type=US_EQUITY&account_id=${activeAccount.id}`
      : null,
    revision, PORTFOLIO_LISTS, 30_000,
  );

  const firstCryptoSource = cryptoCatalogQuery?.data?.source ?? cryptoCatalogQuery?.data?.sources[0];
  const firstCryptoSymbol = cryptoCatalogQuery?.data?.symbols[0];
  const cryptoChartQuery = useQuantQuery<QuantMarketChart>(
    market === "CRYPTO" && firstCryptoSource && firstCryptoSymbol
      ? `/api/quant/market/chart?${new URLSearchParams({ source: firstCryptoSource, symbol: firstCryptoSymbol, period: "15m" })}`
      : null,
    revision, CHART_LISTS, 30_000,
  );

  const [savingRole, setSavingRole] = useState(false);
  const [roleFeedback, setRoleFeedback] = useState("");
  const [roleError, setRoleError] = useState("");

  async function saveEquityRoleSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeAccount) return;
    const fields = new FormData(event.currentTarget);
    setSavingRole(true); setRoleError(""); setRoleFeedback("");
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

  const fmtTime = (ms: number | null | undefined) => {
    if (ms == null) return "—";
    const date = new Date(ms > 1e12 ? ms : ms * 1_000);
    return Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(date)
      : "—";
  };
  const fmtNum = (val: string | number | null | undefined, digits = 2) => {
    if (val == null || !Number.isFinite(Number(val))) return "—";
    return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(Number(val));
  };
  const fmtUsd = (val: string | number | null | undefined, currency?: string | null) => {
    if (val == null || !Number.isFinite(Number(val))) return "—";
    if (!currency || currency === "USD") {
      return new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(Number(val));
    }
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(Number(val))} ${currency}`;
  };

  const roleMap = useMemo(
    () => new Map((rolesQuery?.data?.roles ?? []).map((entry) => [entry.role, entry.instances])),
    [rolesQuery?.data?.roles],
  );
  const risk = riskQuery?.data;
  const hasSharedCollateral = (risk?.shared_collateral.length ?? 0) > 0;
  const boundCount = ROLE_ORDER.filter((role) => (roleMap.get(role)?.length ?? 0) > 0).length;
  const activeInstances = roleMap.get(selectedRole) ?? [];
  const activeSpec = ROLE_SPEC[selectedRole];
  const activePrimary = activeInstances[0];
  const activeBound = activeInstances.length > 0;
  const activeStatus = deriveVisualStatus(selectedRole, activePrimary?.latest_task_state, activeBound, hasSharedCollateral);

  const equityPortfolio = equityPortfolioQuery?.data;
  const riskAccount = risk?.accounts.find((a) => activeAccount && a.account_id === activeAccount.id) ?? risk?.accounts[0];
  const headerCurrency = market === "US_EQUITY" ? (equityPortfolio?.currency ?? riskAccount?.ledger_currency ?? "USD") : riskAccount?.ledger_currency;
  const headerEquity = market === "US_EQUITY"
    ? fmtUsd(equityPortfolio?.equity ?? riskAccount?.ledger_equity, headerCurrency)
    : fmtUsd(riskAccount?.ledger_equity, headerCurrency);
  const headerCash = market === "US_EQUITY"
    ? fmtUsd(equityPortfolio?.cash ?? riskAccount?.ledger_cash, headerCurrency)
    : fmtUsd(riskAccount?.ledger_cash, headerCurrency);
  const rawMode = market === "US_EQUITY"
    ? (equityPortfolio?.execution_mode ?? riskAccount?.execution_mode)
    : riskAccount?.execution_mode;
  const headerMode = !rawMode
    ? "—"
    : /SHADOW/i.test(rawMode)
      ? tr("Guarded", "风控保护")
      : rawMode;

  const lockedBaselines = new Set(equityInstruments.flatMap((item) => item.baseline ? [item.baseline.instrument_id] : [])).size;
  const eligibleInstruments = equityInstruments.filter((item) => item.research_eligible === true);
  const wallSymbolList = market === "US_EQUITY"
    ? equityInstruments.filter((item) => item.instrument_type !== "EQUITY_REFERENCE").slice(0, 5).map((item) => ({
      code: item.venue_symbol,
      meta: `${item.venue}${item.research_eligible ? " ★" : ""}`,
      status: item.data_status,
    }))
    : (cryptoCatalogQuery?.data?.symbols.slice(0, 5) ?? []).map((sym) => ({
      code: sym,
      meta: firstCryptoSource ?? "—",
      status: "live",
    }));

  const chartBars = market === "US_EQUITY"
    ? (equityDataQuery?.data?.klines ?? [])
    : (cryptoChartQuery?.data?.klines ?? []);
  const spark = useMemo(() => buildSparklinePoints(chartBars, 214, 52, 236, 76), [chartBars]);
  const chartHeadline = market === "US_EQUITY"
    ? (firstEquityBaseline ? `${firstEquityBaseline.venue_symbol} · 1m` : tr("No baseline", "待配置基准"))
    : (firstCryptoSymbol ? `${firstCryptoSymbol} · 15m` : tr("No symbol", "待加载标的"));
  const chartPrice = market === "US_EQUITY"
    ? fmtNum(equityDataQuery?.data?.baseline_price ?? equityDataQuery?.data?.price ?? chartBars.at(-1)?.close, 4)
    : fmtNum(cryptoChartQuery?.data?.market_metrics.markPrice ?? chartBars.at(-1)?.close, 4);
  const chartSessionOrFunding = market === "US_EQUITY"
    ? (equityDataQuery?.data?.baseline_session?.session_status ?? equityDataQuery?.data?.session?.session_status ?? "—")
    : (cryptoChartQuery?.data?.market_metrics.funding != null
      ? `FR ${(cryptoChartQuery.data.market_metrics.funding * 100).toFixed(4)}%`
      : "—");

  const wallPositions = market === "US_EQUITY"
    ? (equityPortfolio?.positions.slice(0, 4).map((p) => ({
      label: p.instrument_id.split("/").at(-1) ?? p.instrument_id,
      qty: fmtNum(p.quantity, 4),
      val: fmtUsd(p.unrealized_pnl_usd),
    })) ?? [])
    : (riskAccount?.ledger_positions.slice(0, 4).map((p) => ({
      label: p.symbol,
      qty: fmtNum(p.quantity, 4),
      val: fmtUsd(p.gross_notional_usd),
    })) ?? []);

  const stageViewBox = camera === "focus"
    ? `${Math.max(0, Math.min(340, activeSpec.x - 310))} ${Math.max(120, Math.min(240, activeSpec.y - 200))} 620 360`
    : "0 0 960 560";
  const dbY = camera === "high" ? 364 : 352;

  const relatedCollab = COLLABORATION_LINKS.filter((link) => link.from === selectedRole || link.to === selectedRole);

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{tr("Agent Team & 3D Virtual Trading Hall", "智能体团队与 3D 虚拟交易大厅")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">{market}</span>
        <span className="text-xs text-ink-secondary">{boundCount}/6 {tr("specialist roles bound", "类专业角色已绑定")} · Chief (ALPHA) {tr("shared", "统一协调")}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {onSelectMarket && <div role="group" aria-label={t("quant.marketScope")} className="inline-flex rounded-lg border border-hairline bg-card p-0.5">
          {QUANT_MARKET_TYPES.map((item) => <button key={item} type="button" aria-pressed={market === item}
            onClick={() => onSelectMarket(item)}
            className="min-h-8 rounded-md px-2.5 text-xs font-medium text-ink-secondary hover:text-ink aria-pressed:bg-raised aria-pressed:text-ink focus-visible:outline-2 focus-visible:outline-focus" translate="no">
            {item === "US_EQUITY" ? tr("US Equity", "美股") : "Crypto"}
          </button>)}
        </div>}
        {accounts.length > 0 && <select aria-label={t("quant.account")} className={CONTROL} value={activeAccount?.id ?? ""}
          onChange={(event) => setSelectedAccountId(event.target.value)}>
          {accounts.map((acc) => <option key={acc.id} value={acc.id}>{acc.name}</option>)}
        </select>}
        <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </div>

    {(rolesQuery?.error || riskQuery?.error) && (
      <p role="alert" className="rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">
        {rolesQuery?.error || riskQuery?.error}
      </p>
    )}

    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_316px]">
      <div ref={stageRef} className="flex flex-col overflow-hidden rounded-2xl border border-hairline bg-[#050811] text-slate-100 shadow-lg">
        {/* Compact Top HUD Overlay Strip (Live Read-Only — no demo badges) */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-[#070d1a]/90 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-400/30 bg-sky-950/50 px-2.5 py-0.5 text-[11px] font-medium text-sky-200">
              <span className={`h-2 w-2 rounded-full ${boundCount > 0 ? "bg-lime-400" : "bg-slate-400"}`} />
              {tr("LIVE READ-ONLY", "实时只读接入")} · {market}
            </span>
            <span className="text-[11px] text-slate-400 tabular-nums" translate="no">
              {market === "US_EQUITY"
                ? (catalogQuery?.data
                  ? `POOL ${researchPool?.baselines.length ?? "—"} · ELIGIBLE ${eligibleInstruments.length}/${equityInstruments.length}`
                  : "POOL — · ELIGIBLE —")
                : `VENUES ${cryptoCatalogQuery?.data?.sources.join("/") || "—"} · SYMBOLS ${cryptoCatalogQuery?.data?.symbols.length ?? "—"}`}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {(["overview", "high", "focus"] as const).map((mode) => (
              <button key={mode} type="button" aria-pressed={camera === mode}
                onClick={() => setCamera(mode)}
                className="rounded-md border border-slate-700/70 bg-slate-900/80 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 aria-pressed:border-sky-400/60 aria-pressed:bg-sky-950/70 aria-pressed:text-sky-100">
                {mode === "overview" ? tr("Overview", "全景") : mode === "high" ? tr("High Ring", "高空双环") : tr("Focus", "聚焦角色")}
              </button>
            ))}
            {document.fullscreenEnabled && <button type="button" onClick={() => void toggleFullscreen()}
              aria-label={fullscreen ? tr("Exit fullscreen", "退出全屏") : tr("Fullscreen", "全屏")}
              className="rounded-md border border-slate-700/70 bg-slate-900/80 p-1 text-slate-300 hover:bg-slate-800">
              {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>}
          </div>
        </div>

        {/* Full-bleed V3 Virtual Trading Hall Stage */}
        <svg viewBox={stageViewBox} className="aspect-[16/9.5] w-full select-none" role="img"
          aria-label={tr(`3D virtual trading hall for ${market}`, `${market} 3D 虚拟交易大厅`)}>
          <defs>
            <radialGradient id={`${uid}-floor`} cx="50%" cy="66%" r="58%">
              <stop offset="0%" stopColor="#1b2a47" stopOpacity="0.72" />
              <stop offset="56%" stopColor="#0a1222" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#04070e" stopOpacity="1" />
            </radialGradient>
            <linearGradient id={`${uid}-wall`} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#0b1529" stopOpacity="0.72" />
              <stop offset="50%" stopColor="#12213d" stopOpacity="0.48" />
              <stop offset="100%" stopColor="#0b1529" stopOpacity="0.72" />
            </linearGradient>
            <radialGradient id={`${uid}-db`} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#60C9FF" stopOpacity="0.58" />
              <stop offset="52%" stopColor="#B69AF7" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#050811" stopOpacity="0" />
            </radialGradient>
          </defs>

          <rect width="960" height="560" fill={`url(#${uid}-floor)`} />

          {/* Third Ring: Full-Bleed Continuous Wrap-Around Transparent Curved Giant Wall Screen */}
          <path d="M 4 6 Q 480 -10 956 6 L 956 178 Q 480 156 4 178 Z"
            fill={`url(#${uid}-wall)`} stroke="#60C9FF" strokeOpacity="0.34" strokeWidth="1.2" />
          {/* 4 hairline dividers creating 5 live business columns */}
          <line x1="198" y1="4" x2="194" y2="160" stroke="#94a3b8" strokeOpacity="0.2" />
          <line x1="466" y1="2" x2="466" y2="156" stroke="#94a3b8" strokeOpacity="0.2" />
          <line x1="636" y1="3" x2="638" y2="158" stroke="#94a3b8" strokeOpacity="0.2" />
          <line x1="796" y1="5" x2="800" y2="160" stroke="#94a3b8" strokeOpacity="0.2" />

          {/* Column 1: Market Watchlist / Catalog */}
          <g fontFamily="ui-sans-serif, system-ui, sans-serif">
            <text x="18" y="26" fill="#60C9FF" fontSize="10" fontWeight="700" letterSpacing="1">
              {market === "US_EQUITY" ? tr("EQUITY CATALOG", "美股品种目录") : tr("CRYPTO CATALOG", "加密品种目录")}
            </text>
            <text x="18" y="42" fill="#94a3b8" fontSize="9">
              {market === "US_EQUITY"
                ? `${tr("Baselines", "单基准")}: ${catalogQuery?.data ? lockedBaselines : "—"} · ${tr("Pool", "研究池")}: ${researchPool?.baselines.length ?? "—"}`
                : `${tr("Active Venue", "数据源")}: ${firstCryptoSource ?? "—"}`}
            </text>
            {wallSymbolList.length > 0 ? wallSymbolList.map((row, idx) => (
              <g key={`${row.code}-${idx}`} transform={`translate(18 ${58 + idx * 18})`}>
                <text x="0" y="0" fill="#f1f5f9" fontSize="10" fontWeight="600">{row.code.slice(0, 12)}</text>
                <text x="102" y="0" fill="#94a3b8" fontSize="8.5">{row.meta.slice(0, 11)}</text>
                <text x="166" y="0" textAnchor="end" fill={row.status === "available" || row.status === "live" ? "#A3E635" : "#fbbf24"} fontSize="8">
                  {row.status}
                </text>
              </g>
            )) : (
              <text x="18" y="86" fill="#64748b" fontSize="10">{tr("Awaiting live catalog...", "等待真实品种目录...")}</text>
            )}

            {/* Column 2: Main Benchmark Live Chart */}
            <text x="212" y="26" fill="#60C9FF" fontSize="10" fontWeight="700" letterSpacing="1">
              {chartHeadline}
            </text>
            <text x="344" y="26" fill="#f8fafc" fontSize="11.5" fontWeight="700" fontFamily="ui-monospace, monospace">
              {chartPrice}
            </text>
            <text x="454" y="26" textAnchor="end" fill="#A3E635" fontSize="8.5" fontFamily="ui-monospace, monospace">
              {chartSessionOrFunding}
            </text>
            {spark ? <>
              <line x1="214" y1="52" x2="450" y2="52" stroke="#334155" strokeOpacity="0.45" strokeDasharray="2 3" />
              <line x1="214" y1="90" x2="450" y2="90" stroke="#334155" strokeOpacity="0.45" strokeDasharray="2 3" />
              <line x1="214" y1="128" x2="450" y2="128" stroke="#334155" strokeOpacity="0.45" strokeDasharray="2 3" />
              {spark.candles.map((c, idx) => (
                <g key={idx}>
                  <line x1={c.cx} y1={c.yHigh} x2={c.cx} y2={c.yLow} stroke={c.up ? "#22c55e" : "#ef4444"} strokeWidth="1" />
                  <rect x={c.cx - spark.barW / 2} y={c.bodyTop} width={spark.barW} height={c.bodyH}
                    fill={c.up ? "#22c55e" : "#ef4444"} fillOpacity="0.88" rx="0.6" />
                </g>
              ))}
              <polyline points={spark.line} fill="none" stroke="#60C9FF" strokeOpacity="0.55" strokeWidth="1" />
              <text x="214" y="142" fill="#94a3b8" fontSize="8.5" fontFamily="ui-monospace, monospace">
                {`L ${fmtNum(spark.min, 2)} · H ${fmtNum(spark.max, 2)} · ${chartBars.length} bars`}
              </text>
            </> : (
              <text x="332" y="94" textAnchor="middle" fill="#64748b" fontSize="10">
                {tr("No stored candles yet", "暂无真实 K 线数据")}
              </text>
            )}

            {/* Column 3: Portfolio & Positions */}
            <text x="480" y="26" fill="#A3E635" fontSize="10" fontWeight="700" letterSpacing="1">
              {tr("POSITIONS & LEDGER", "持仓与账本")}
            </text>
            <text x="480" y="44" fill="#f8fafc" fontSize="12" fontWeight="700" fontFamily="ui-monospace, monospace">
              {headerEquity}
            </text>
            <text x="480" y="57" fill="#94a3b8" fontSize="8.5">
              {tr("Cash", "可用")}: {headerCash} · {headerMode}
            </text>
            {wallPositions.length > 0 ? wallPositions.map((pos, idx) => (
              <g key={`${pos.label}-${idx}`} transform={`translate(480 ${75 + idx * 17})`}>
                <text x="0" y="0" fill="#e2e8f0" fontSize="9.5" fontWeight="600">{pos.label.slice(0, 10)}</text>
                <text x="78" y="0" fill="#94a3b8" fontSize="8.5" fontFamily="ui-monospace, monospace">{pos.qty}</text>
                <text x="148" y="0" textAnchor="end" fill="#A3E635" fontSize="8.5" fontFamily="ui-monospace, monospace">{pos.val}</text>
              </g>
            )) : (
              <text x="480" y="92" fill="#64748b" fontSize="9.5">{tr("No open positions", "当前无持仓")}</text>
            )}

            {/* Column 4: Specialist Roles & Collaboration */}
            <text x="650" y="26" fill="#B69AF7" fontSize="10" fontWeight="700" letterSpacing="1">
              {tr("AGENT ROSTER", "协作节点状态")}
            </text>
            <text x="650" y="42" fill="#94a3b8" fontSize="9">
              {tr("Bound", "已绑定")}: {boundCount}/6 · Chief ALPHA
            </text>
            {ROLE_ORDER.slice(0, 5).map((rKey, idx) => {
              const rInst = roleMap.get(rKey)?.[0];
              const rBound = (roleMap.get(rKey)?.length ?? 0) > 0;
              const rStat = deriveVisualStatus(rKey, rInst?.latest_task_state, rBound, hasSharedCollateral);
              return (
                <g key={rKey} transform={`translate(650 ${60 + idx * 17})`}>
                  <circle cx="4" cy="-3" r="2.8" fill={rBound ? ROLE_SPEC[rKey].color : "#64748b"} />
                  <text x="12" y="0" fill="#e2e8f0" fontSize="9">{zh ? ROLE_SPEC[rKey].labelZh : ROLE_SPEC[rKey].labelEn}</text>
                  <text x="136" y="0" textAnchor="end" fill={rBound ? "#cbd5e1" : "#64748b"} fontSize="8.5">
                    {statusLabel(rStat, zh)}
                  </text>
                </g>
              );
            })}

            {/* Column 5: Risk, Funding & GBrain Sync */}
            <text x="810" y="26" fill="#FF9364" fontSize="10" fontWeight="700" letterSpacing="1">
              {tr("RISK & SYNC", "风控与同步")}
            </text>
            <text x="810" y="44" fill="#f8fafc" fontSize="11" fontWeight="700">
              {risk ? `${risk.accounts.length} ${tr("accounts", "账户")}` : tr("Awaiting", "待接入")}
            </text>
            <text x="810" y="62" fill="#94a3b8" fontSize="8.5">
              {tr("Risk Status", "风控状态")}: {risk?.status ?? "—"}
            </text>
            <text x="810" y="79" fill={hasSharedCollateral ? "#fbbf24" : "#94a3b8"} fontSize="8.5">
              {tr("Shared Collateral", "共享抵押组")}: {risk ? risk.shared_collateral.length : "—"}
            </text>
            <text x="810" y="96" fill="#94a3b8" fontSize="8.5">
              {market === "US_EQUITY"
                ? `${tr("Funding As Of", "资金费记账")}: ${fmtTime(equityPortfolio?.funding_accounting_as_of)}`
                : `${tr("Scope", "市场域")}: CRYPTO`}
            </text>
            <text x="810" y="114" fill="#fbbf24" fontSize="8.5" fontFamily="ui-monospace, monospace">
              {`MODE: ${headerMode} · POS: ${wallPositions.length}`}
            </text>
            <text x="810" y="132" fill="#64748b" fontSize="8">
              {tr("GBrain: shared macro only", "GBrain 仅共享宏观记忆")}
            </text>
          </g>

          {/* Bottom Full-Width LIVE STREAM Telemetry Ribbon */}
          <path d="M 10 154 Q 480 135 950 154" fill="none" stroke="#60C9FF" strokeOpacity="0.38" strokeWidth="1" />
          <circle cx="26" cy="164" r="3.4" fill={boundCount > 0 ? "#A3E635" : "#71717A"} />
          <text x="38" y="168" fill="#cbd5e1" fontSize="9.8" fontFamily="ui-monospace, monospace">
            {`LIVE STREAM · ${market} · ROLES ${boundCount}/6 · EQUITY ${headerEquity} · MODE ${headerMode} · SHARED_COLLATERAL ${risk ? risk.shared_collateral.length : "—"}`}
          </text>

          {/* Coaxial Two-Ring Floor Geometry */}
          <ellipse cx="480" cy={dbY + 12} rx="368" ry={camera === "high" ? 174 : 148} fill="none" stroke="#334155" strokeOpacity="0.5" strokeDasharray="4 6" />
          <ellipse cx="480" cy={dbY + 12} rx="242" ry={camera === "high" ? 112 : 92} fill="none" stroke="#1e293b" strokeOpacity="0.65" />

          {/* First Ring (Center): 3-Tier GBrain / Shared Quant DB Holographic Particle Core */}
          <g className="quant-hall-core-pulse">
            <ellipse cx="480" cy={dbY + 12} rx="126" ry="60" fill={`url(#${uid}-db)`} />
          </g>
          <ellipse cx="480" cy={dbY + 14} rx="68" ry="28" fill="#071326" fillOpacity="0.72" stroke="#60C9FF" strokeOpacity="0.58" strokeWidth="1.3" />
          <ellipse cx="480" cy={dbY - 4} rx="60" ry="23" fill="none" stroke="#B69AF7" strokeOpacity="0.62" strokeWidth="1.2" />
          <ellipse cx="480" cy={dbY - 22} rx="50" ry="18" fill="none" stroke="#EAC65B" strokeOpacity="0.58" strokeWidth="1.2" />
          <line x1="422" y1={dbY - 22} x2="412" y2={dbY + 14} stroke="#60C9FF" strokeOpacity="0.28" />
          <line x1="538" y1={dbY - 22} x2="548" y2={dbY + 14} stroke="#60C9FF" strokeOpacity="0.28" />
          {DB_PARTICLES.map((p, idx) => (
            <circle key={idx} cx={p.x} cy={p.y + (camera === "high" ? 10 : 0)} r={p.r} fill={p.c} fillOpacity={p.o} />
          ))}
          <text x="480" y={dbY + 18} textAnchor="middle" fill="#e2e8f0" fontSize="10.5" fontWeight="700" letterSpacing="1">GBRAIN / QUANT DB</text>
          <text x="480" y={dbY + 32} textAnchor="middle" fill="#94a3b8" fontSize="9">{market}</text>

          {/* Real Agent Collaboration Arcs (Luminous only when endpoints are bound / active) */}
          {COLLABORATION_LINKS.map((link) => {
            const fromSpec = ROLE_SPEC[link.from];
            const toSpec = ROLE_SPEC[link.to];
            const fx = camera === "high" ? fromSpec.highX : fromSpec.x;
            const fy = camera === "high" ? fromSpec.highY : fromSpec.y;
            const tx = camera === "high" ? toSpec.highX : toSpec.x;
            const ty = camera === "high" ? toSpec.highY : toSpec.y;
            const mx = (fx + tx) / 2 + (480 - (fx + tx) / 2) * 0.25;
            const my = (fy + ty) / 2 - 26;
            const fromBound = (roleMap.get(link.from)?.length ?? 0) > 0;
            const toBound = (roleMap.get(link.to)?.length ?? 0) > 0;
            const activeBeam = fromBound && toBound;
            const highlighted = link.from === selectedRole || link.to === selectedRole;
            return (
              <path key={`${link.from}-${link.to}`}
                d={`M ${fx} ${fy - 6} Q ${mx} ${my} ${tx} ${ty - 6}`}
                fill="none"
                stroke={activeBeam ? fromSpec.color : "#475569"}
                strokeOpacity={activeBeam ? (highlighted ? 0.85 : 0.45) : (highlighted ? 0.35 : 0.14)}
                strokeWidth={activeBeam ? (highlighted ? 2.2 : 1.4) : 1}
                strokeDasharray={activeBeam ? "8 6" : "3 7"}
                className={activeBeam ? "quant-hall-collab-active" : undefined}
              />
            );
          })}

          {/* Second Ring: Six Inward-Facing Matte Sphere Robots + Floating Curved Transparent Screens */}
          {ROLE_ORDER.map((role) => {
            const spec = ROLE_SPEC[role];
            const rx = camera === "high" ? spec.highX : spec.x;
            const ry = camera === "high" ? spec.highY : spec.y;
            const instances = roleMap.get(role) ?? [];
            const primary = instances[0];
            const bound = instances.length > 0;
            const selected = selectedRole === role;
            const vStatus = deriveVisualStatus(role, primary?.latest_task_state, bound, hasSharedCollateral);
            const isWorking = vStatus === "executing" || vStatus === "thinking" || vStatus === "syncing";
            const ringColor = !bound ? "#71717A" : vStatus === "danger" ? "#EF4444" : vStatus === "warning" ? "#FBBF24" : spec.color;

            const dx = 480 - rx;
            const dy = dbY - ry;
            const dist = Math.hypot(dx, dy) || 1;
            const sx = rx + (dx / dist) * 70;
            const sy = ry + (dy / dist) * 44 - 10;

            return <g key={role} className="cursor-pointer" onClick={() => setSelectedRole(role)}>
              {/* Bidirectional Data Link between Floating Screen & Central DB Particle Cloud */}
              <line x1={sx} y1={sy + 4} x2="480" y2={dbY}
                stroke={spec.color}
                strokeOpacity={bound ? (selected ? 0.8 : 0.48) : 0.14}
                strokeWidth={selected ? 2 : 1.2}
                strokeDasharray={bound ? "5 4" : "2 6"}
                className={bound ? "quant-hall-link-active" : undefined}
              />

              {/* Elevated Mid-Air Floating Curved Transparent Glass Screen */}
              <g transform={`translate(${sx} ${sy})`}>
                <g className={bound ? "quant-hall-screen-float" : undefined}>
                  <ellipse cx="0" cy="24" rx="28" ry="4" fill={spec.color} fillOpacity={bound ? 0.18 : 0.06} />
                  <path d="M -46 -22 Q 0 -30 46 -22 L 42 18 Q 0 11 -42 18 Z"
                    fill="#091326" fillOpacity={bound ? "0.68" : "0.42"}
                    stroke={spec.color} strokeOpacity={selected ? "0.98" : bound ? "0.62" : "0.24"}
                    strokeWidth={selected ? 1.8 : 1.1} />
                  <text x="0" y="-8" textAnchor="middle" fill={spec.color} fontSize="8.4" fontWeight="700">
                    {zh ? spec.labelZh : spec.labelEn}
                  </text>
                  <text x="0" y="4" textAnchor="middle" fill={bound ? "#f8fafc" : "#94a3b8"} fontSize="8">
                    {bound ? (primary?.name ?? role).slice(0, 12) : tr("Pending bind", "待接入")}
                  </text>
                  <text x="0" y="14" textAnchor="middle" fill={vStatus === "danger" ? "#fca5a5" : vStatus === "warning" ? "#fde68a" : "#94a3b8"} fontSize="7.1">
                    {(bound && primary?.latest_task_state ? primary.latest_task_state : statusLabel(vStatus, zh)).slice(0, 14)}
                  </text>
                </g>
              </g>

              {/* Matte Sphere Robot (Exact ALPHA-X / robot-master.svg Proportions) */}
              <g transform={`translate(${rx} ${ry})`} opacity={bound ? 1 : 0.62}>
                <ellipse cx="0" cy="35" rx="22" ry="6.5" fill="#000" fillOpacity="0.52" />
                {selected && <circle cx="0" cy="4" r="39" fill="none" stroke={spec.color} strokeOpacity="0.6" strokeWidth="1.6" strokeDasharray="4 4" />}
                <ellipse cx="-9" cy="29" rx="6" ry="3.8" fill={spec.color} fillOpacity="0.72" />
                <ellipse cx="9" cy="29" rx="6" ry="3.8" fill={spec.color} fillOpacity="0.72" />
                <ellipse cx="-24" cy={isWorking ? 7 : 11} rx="4.4" ry="7.2" transform={isWorking ? "rotate(38 -24 7)" : "rotate(20 -24 11)"} fill={spec.color} fillOpacity="0.84" />
                <ellipse cx="24" cy={isWorking ? 9 : 11} rx="4.4" ry="7.2" transform={isWorking ? "rotate(-32 24 9)" : "rotate(-20 24 11)"} fill={spec.color} fillOpacity="0.84" />
                <circle cx="0" cy="9" r="22" fill={spec.color} />
                <circle cx="-6" cy="2" r="13.5" fill="#ffffff" fillOpacity="0.14" />
                <ellipse cx="-12" cy="14" rx="2.6" ry="1.3" fill="#fff" fillOpacity="0.22" />
                <ellipse cx="12" cy="14" rx="2.6" ry="1.3" fill="#fff" fillOpacity="0.22" />
                {/* State-Driven Facial Expression */}
                {vStatus === "sleeping" ? (
                  <path d="M -10 9 Q -7 12 -4 9 M 4 9 Q 7 12 10 9" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" fill="none" />
                ) : vStatus === "executing" ? (
                  <path d="M -10 7 L -4 10 M 4 10 L 10 7" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" fill="none" />
                ) : (
                  <>
                    <circle cx="-7" cy="9" r={vStatus === "danger" || vStatus === "warning" ? 3.2 : 2.7} fill="#fff" />
                    <circle cx="7" cy="9" r={vStatus === "danger" || vStatus === "warning" ? 3.2 : 2.7} fill="#fff" />
                    <circle cx={vStatus === "thinking" ? -5.6 : -6.6} cy="9.2" r="1.2" fill="#0f172a" />
                    <circle cx={vStatus === "thinking" ? 8.4 : 7.4} cy="9.2" r="1.2" fill="#0f172a" />
                  </>
                )}
                {vStatus === "executing" || vStatus === "danger" || vStatus === "warning" ? (
                  <circle cx="0" cy="16.5" r="2.6" fill="#fff" />
                ) : vStatus === "thinking" ? (
                  <line x1="-4" y1="16.5" x2="4" y2="16.5" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
                ) : (
                  <path d="M -5 16 Q 0 20 5 16" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" fill="none" />
                )}
                {/* Thin Top Status Ring + Fixed Unrotated Centered Role Logo */}
                <circle cx="0" cy="-24" r="15" fill="#050506" fillOpacity="0.86" stroke={ringColor} strokeOpacity="0.26" strokeWidth="1.8" />
                <g className={isWorking ? "quant-hall-orbit-active" : undefined}>
                  <circle cx="0" cy="-24" r="15" fill="none" stroke={ringColor} strokeWidth="2.2"
                    strokeDasharray={bound ? "36 60" : "12 84"} strokeLinecap="round" />
                  {bound && <circle cx="0" cy="-39" r="2.4" fill={ringColor} />}
                </g>
                <g transform="translate(0 -24) scale(0.72)" fill="none" stroke={spec.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d={spec.logoPath} />
                </g>
              </g>
            </g>;
          })}
        </svg>

        {/* Bottom Single-Row Live Control & Telemetry Bar (No Demo Simulation Buttons) */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 bg-[#070d1a]/95 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-3 tabular-nums">
            <span>
              <span className="text-slate-400">{tr("Equity", "账户权益")} </span>
              <strong className="text-slate-100">{headerEquity}</strong>
            </span>
            <span>
              <span className="text-slate-400">{tr("Mode", "模式")} </span>
              <strong className="text-amber-300" translate="no">{headerMode}</strong>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {ROLE_ORDER.map((rKey) => {
              const rBound = (roleMap.get(rKey)?.length ?? 0) > 0;
              return (
                <button key={rKey} type="button" aria-pressed={selectedRole === rKey}
                  onClick={() => setSelectedRole(rKey)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-700/70 bg-slate-900/75 px-2.5 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800 aria-pressed:border-sky-400 aria-pressed:bg-sky-950/80">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: rBound ? ROLE_SPEC[rKey].color : "#64748b" }} />
                  {zh ? ROLE_SPEC[rKey].labelZh : ROLE_SPEC[rKey].labelEn}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Right Detail Inspector Reusing Shared AgentRobotAvatar */}
      <aside className="flex flex-col justify-between space-y-4 rounded-2xl border border-hairline bg-card p-4">
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <AgentRobotAvatar
              role={activeSpec.visualRole}
              state={statusToMaus(activeStatus)}
              offline={!activeBound}
              risk={activeStatus === "danger" ? "danger" : activeStatus === "warning" ? "warning" : undefined}
              size={64}
              label={`${zh ? activeSpec.labelZh : activeSpec.labelEn} (${market})`}
            />
            <div className="min-w-0">
              <p className="text-xs text-ink-secondary" translate="no">{market} · {selectedRole}</p>
              <h3 className="font-semibold text-ink">{zh ? activeSpec.labelZh : activeSpec.labelEn}</h3>
              <p className="text-xs text-ink-secondary">{zh ? activeSpec.dutyZh : activeSpec.dutyEn}</p>
            </div>
          </div>

          <div className="rounded-xl border border-hairline p-3 text-xs space-y-1.5">
            <div className="flex justify-between gap-2">
              <span className="text-ink-secondary">{tr("Binding status", "绑定状态")}</span>
              <strong className="text-ink">{activeBound ? tr("Bound", "已绑定") : tr("Pending integration", "待接入")}</strong>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-ink-secondary">{tr("Live state", "实时状态")}</span>
              <span className="text-ink">{statusLabel(activeStatus, zh)}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-ink-secondary">{tr("Instances", "实例数量")}</span>
              <span className="tabular-nums text-ink">{rolesQuery?.data ? activeInstances.length : "—"}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-ink-secondary">{tr("Latest task state", "最近任务状态")}</span>
              <span className="text-ink" translate="no">{activePrimary?.latest_task_state ?? "—"}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-ink-secondary">{tr("Latest task time", "最近任务时间")}</span>
              <span className="tabular-nums text-ink">{fmtTime(activePrimary?.latest_task_at)}</span>
            </div>
          </div>

          <div className="rounded-xl border border-hairline p-3 text-xs space-y-1">
            <p className="font-medium text-ink">{tr("Collaboration Links", "智能体协作链路")}</p>
            <ul className="space-y-1 text-ink-secondary">
              {relatedCollab.map((link) => {
                const liveLink = (roleMap.get(link.from)?.length ?? 0) > 0 && (roleMap.get(link.to)?.length ?? 0) > 0;
                return (
                  <li key={`${link.from}-${link.to}`} className="flex items-center justify-between gap-2">
                    <span>{zh ? link.labelZh : link.labelEn}</span>
                    <span className="rounded bg-raised px-1.5 py-0.5 text-[10px]" translate="no">
                      {liveLink ? tr("linked", "已连通") : tr("pending", "待绑定")}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>

          {activeBound ? <ul className="divide-y divide-hairline rounded-xl border border-hairline px-3 text-xs">
            {activeInstances.map((inst) => <li key={inst.bot_id} className="py-2">
              <p className="font-medium text-ink">{inst.name}</p>
              <p className="break-all text-ink-secondary" translate="no">{inst.bot_id}</p>
              <p className="text-ink-secondary">{inst.latest_task_state ?? tr("No tasks yet", "暂无任务")} · {fmtTime(inst.latest_task_at)}</p>
            </li>)}
          </ul> : <p className="rounded-xl border border-hairline p-3 text-xs text-ink-secondary">
            {tr("No bot instance is bound to this market role yet. Configure market_type bindings in professional-task-bindings.json.",
              "当前市场下尚未绑定该角色实例。请在 professional-task-bindings.json 中为该市场配置独立 Bot 绑定，未接入前不展示假任务。")}
          </p>}

          {market === "US_EQUITY" && activeAccount && <form key={`${activeAccount.id}:${selectedRole}`} onSubmit={(event) => void saveEquityRoleSettings(event)}
            className="space-y-2 rounded-xl border border-hairline p-3 text-xs">
            <p className="font-medium text-ink">{tr("US_EQUITY Role & Memory Settings", "美股角色与 GBrain 记忆开关")}</p>
            <label className="flex items-center gap-2"><input type="checkbox" name="enabled" defaultChecked />{t("trading.enabled")}</label>
            <label className="flex items-center justify-between gap-2">{t("trading.timeout")}
              <input name="timeout" type="number" min={1} max={3600} defaultValue={60} required className={`${CONTROL} w-24`} />
            </label>
            <label className="flex items-center gap-2"><input type="checkbox" name="read" defaultChecked={selectedRole !== "analysis"} />{t("trading.memoryRead")}</label>
            <label className="flex items-center gap-2"><input type="checkbox" name="write" defaultChecked={selectedRole === "reflection"} />{t("trading.memoryWrite")}</label>
            <button type="submit" className={`${CONTROL} w-full hover:bg-raised`} disabled={savingRole}>{t("trading.saveRole")}</button>
            {roleFeedback && <p role="status" className="text-ink">{roleFeedback}</p>}
            {roleError && <p role="alert" className="text-danger">{roleError}</p>}
          </form>}
        </div>

        <div className="flex items-center gap-2.5 border-t border-hairline pt-3 text-xs text-ink-secondary">
          <AgentRobotAvatar role="alpha" state="idle" size={36} animated={false} />
          <div className="min-w-0">
            <p className="font-medium text-ink">Chief · ALPHA</p>
            <p>{tr("Coordinates both CRYPTO and US_EQUITY without mixing strategies.", "统一协调加密与美股双市场，不交叉消费策略。")}</p>
          </div>
        </div>
      </aside>
    </div>

    {/* Compact 6-role team cards reusing shared AgentRobotAvatar */}
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {ROLE_ORDER.map((role) => {
        const spec = ROLE_SPEC[role];
        const instances = roleMap.get(role) ?? [];
        const primary = instances[0];
        const bound = instances.length > 0;
        const vStatus = deriveVisualStatus(role, primary?.latest_task_state, bound, hasSharedCollateral);
        return <button key={role} type="button" onClick={() => setSelectedRole(role)} aria-pressed={selectedRole === role}
          className="flex items-center gap-3 rounded-xl border border-hairline bg-card p-3 text-start hover:bg-raised aria-pressed:border-focus focus-visible:outline-2 focus-visible:outline-focus">
          <AgentRobotAvatar
            role={spec.visualRole}
            state={statusToMaus(vStatus)}
            offline={!bound}
            risk={vStatus === "danger" ? "danger" : vStatus === "warning" ? "warning" : undefined}
            size={44}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-ink">{zh ? spec.labelZh : spec.labelEn}</span>
              <span className="rounded bg-raised px-1.5 py-0.5 text-[11px] text-ink-secondary" translate="no">
                {bound ? (primary?.latest_task_state ?? statusLabel(vStatus, zh)) : tr("Pending", "待接入")}
              </span>
            </div>
            <p className="truncate text-xs text-ink-secondary">{bound ? primary?.name : (zh ? spec.dutyZh : spec.dutyEn)}</p>
            <p className="text-[11px] text-ink-secondary tabular-nums">{bound ? fmtTime(primary?.latest_task_at) : `${market} · 0 ${tr("bound", "已绑")}`}</p>
          </div>
        </button>;
      })}
    </div>
  </section>;
}
