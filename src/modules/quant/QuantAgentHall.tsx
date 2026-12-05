import { useState, type FormEvent } from "react";
import { RotateCw } from "lucide-react";
import type { QuantAccount, QuantInstrumentCatalog, QuantMarketCatalog, QuantMarketType } from "../../../shared/quant-market";
import type { QuantMarketRisk } from "../../../shared/quant-trading";
import type { RobotVisualRole } from "../../../packages/phone-protocol/src/robot-visual";
import { AgentRobotAvatar } from "@/components/AgentRobotAvatar";
import type { MausState } from "@/lib/mascot";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";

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

const ROLE_LISTS = ["roles"] as const;
const RISK_LISTS = ["accounts", "shared_collateral"] as const;
const INSTRUMENT_LISTS = ["instruments"] as const;
const CRYPTO_CATALOG_LISTS = ["sources", "symbols"] as const;
const ACCOUNT_LISTS = ["accounts"] as const;
const CONTROL = "min-h-10 rounded-lg border border-hairline bg-card px-3 py-1.5 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

const ROLE_SPEC: Record<ProfessionalRoleKey, {
  visualRole: RobotVisualRole;
  color: string;
  labelEn: string;
  labelZh: string;
  dutyEn: string;
  dutyZh: string;
  logoPath: string;
  x: number;
  y: number;
}> = {
  analysis: {
    visualRole: "market", color: "#60C9FF", labelEn: "Analysis", labelZh: "行情分析",
    dutyEn: "Market & signal analysis", dutyZh: "行情与信号分析",
    logoPath: "M-10 6 -3-2 2 2 10-7 M4-7H10V-1", x: 240, y: 215,
  },
  news: {
    visualRole: "news", color: "#60C9FF", labelEn: "News & Macro", labelZh: "新闻与宏观",
    dutyEn: "Filings, events & macro", dutyZh: "公告、财报与宏观事件",
    logoPath: "M-9-8H9V8H-9Z M-5-4H5 M-5 0H5 M-5 4H1", x: 720, y: 215,
  },
  research: {
    visualRole: "research", color: "#B69AF7", labelEn: "Research", labelZh: "策略研究",
    dutyEn: "Factors, AI DSL & Python lab", dutyZh: "因子与策略实验研究",
    logoPath: "M-3-9H3 M-2-9V-1L-8 8H8L2-1V-9 M-5 4H5", x: 155, y: 345,
  },
  decision: {
    visualRole: "decision", color: "#EAC65B", labelEn: "Decision", labelZh: "交易决策",
    dutyEn: "Approved strategy intentions", dutyZh: "批准策略意图决策",
    logoPath: "M0-10V-2 M0-2-8 6 M0-2 8 6 M-8 6V10 M8 6V10 M0-10-3-7 M0-10 3-7", x: 805, y: 345,
  },
  approval: {
    visualRole: "approval", color: "#FF9364", labelEn: "Approval", labelZh: "风控审批",
    dutyEn: "Gate review & risk compliance", dutyZh: "准入审批与风险合规",
    logoPath: "M0-10 8-6V1Q6 7 0 10Q-6 7-8 1V-6Z M-4 0-1 3 5-3", x: 270, y: 468,
  },
  reflection: {
    visualRole: "reflection", color: "#94B9C9", labelEn: "Reflection", labelZh: "复盘反思",
    dutyEn: "Post-trade review & GBrain memory", dutyZh: "交易复盘与 GBrain 记忆",
    logoPath: "M-7-5A9 9 0 1 1-8 5 M-7-5V-10 M-7-5H-2 M0-4V1L4 3", x: 690, y: 468,
  },
};

const ROLE_ORDER: readonly ProfessionalRoleKey[] = ["analysis", "news", "research", "decision", "approval", "reflection"];

function taskToMausState(state: string | null | undefined, bound: boolean): MausState {
  if (!bound) return "sleeping";
  const normalized = (state ?? "").toLowerCase();
  if (normalized.includes("fail") || normalized.includes("error") || normalized.includes("reject")) return "alerting";
  if (normalized.includes("run") || normalized.includes("progress") || normalized.includes("pending") || normalized.includes("queue")) return "working";
  if (normalized.includes("think") || normalized.includes("review")) return "thinking";
  return "idle";
}

function taskRisk(state: string | null | undefined): "danger" | undefined {
  const normalized = (state ?? "").toLowerCase();
  return normalized.includes("fail") || normalized.includes("error") ? "danger" : undefined;
}

export function QuantAgentHall({ market }: { market: QuantMarketType }) {
  const locale = intlLocale();
  const zh = locale.toLowerCase().startsWith("zh");
  const tr = (en: string, cn: string) => (zh ? cn : en);
  const [selectedRole, setSelectedRole] = useState<ProfessionalRoleKey>("analysis");
  const [revision, refresh] = useState(0);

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
    market === "US_EQUITY" ? "/api/quant/accounts?market_type=US_EQUITY" : null, revision, ACCOUNT_LISTS,
  );
  const equityAccounts = accountsQuery?.data?.accounts ?? [];
  const [roleAccountId, setRoleAccountId] = useState("");
  const roleAccount = equityAccounts.find((item) => String(item.id) === roleAccountId) ?? equityAccounts[0];
  const [savingRole, setSavingRole] = useState(false);
  const [roleFeedback, setRoleFeedback] = useState("");
  const [roleError, setRoleError] = useState("");

  async function saveEquityRoleSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!roleAccount) return;
    const fields = new FormData(event.currentTarget);
    setSavingRole(true); setRoleError(""); setRoleFeedback("");
    try {
      await api("/api/quant/trading/role-settings", {
        method: "POST",
        body: JSON.stringify({
          account_id: roleAccount.id,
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

  const fmtTime = (ms: number | null | undefined) => {
    if (ms == null) return "—";
    const date = new Date(ms > 1e12 ? ms : ms * 1_000);
    return Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(date)
      : "—";
  };

  const roleMap = new Map((rolesQuery?.data?.roles ?? []).map((entry) => [entry.role, entry.instances]));
  const boundCount = ROLE_ORDER.filter((role) => (roleMap.get(role)?.length ?? 0) > 0).length;
  const activeInstances = roleMap.get(selectedRole) ?? [];
  const activeSpec = ROLE_SPEC[selectedRole];
  const activePrimary = activeInstances[0];
  const activeBound = activeInstances.length > 0;
  const risk = riskQuery?.data;
  const equityInstruments = catalogQuery?.data?.instruments ?? [];
  const lockedBaselines = new Set(equityInstruments.flatMap((item) => item.baseline ? [item.baseline.instrument_id] : [])).size;
  const cryptoSymbols = cryptoCatalogQuery?.data?.symbols.length ?? 0;
  const catalogHeadline = market === "US_EQUITY"
    ? (catalogQuery?.data ? `${lockedBaselines} / ${equityInstruments.length}` : "—")
    : (cryptoCatalogQuery?.data ? `${cryptoSymbols} ${tr("symbols", "标的")}` : "—");
  const catalogSubtext = market === "US_EQUITY"
    ? `${tr("Baselines / instruments", "单基准 / 品种")}: ${catalogQuery?.data?.status ?? tr("unavailable", "待接入")}`
    : `${tr("Sources", "数据源")}: ${cryptoCatalogQuery?.data?.sources.join(", ") || tr("unavailable", "待接入")}`;

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{tr("Agent Team & 3D Virtual Hall", "智能体团队与 3D 虚拟交易大厅")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">{market}</span>
        <span className="text-xs text-ink-secondary">{boundCount}/6 {tr("specialist roles bound", "类专业角色已绑定")} · Chief (ALPHA) {tr("shared", "统一协调")}</span>
      </div>
      <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
        <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
      </button>
    </div>

    {rolesQuery?.error && <p role="alert" className="rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">{rolesQuery.error}</p>}

    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
      <div className="overflow-hidden rounded-2xl border border-hairline bg-[#060912] p-3 text-slate-100">
        <svg viewBox="0 0 960 560" className="aspect-[16/10] w-full" role="img"
          aria-label={tr(`3D virtual trading hall for ${market}`, `${market} 3D 虚拟交易大厅`)}>
          <defs>
            <radialGradient id="hall-floor" cx="50%" cy="64%" r="54%">
              <stop offset="0%" stopColor="#1e293b" stopOpacity="0.65" />
              <stop offset="62%" stopColor="#0b1220" stopOpacity="0.92" />
              <stop offset="100%" stopColor="#05070e" stopOpacity="1" />
            </radialGradient>
            <linearGradient id="wall-glass" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#0f172a" stopOpacity="0.45" />
              <stop offset="50%" stopColor="#1e293b" stopOpacity="0.32" />
              <stop offset="100%" stopColor="#0f172a" stopOpacity="0.45" />
            </linearGradient>
            <radialGradient id="db-core" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#60C9FF" stopOpacity="0.52" />
              <stop offset="55%" stopColor="#B69AF7" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#060912" stopOpacity="0" />
            </radialGradient>
          </defs>

          <rect width="960" height="560" fill="url(#hall-floor)" />

          {/* Continuous wrap-around transparent curved giant wall screen */}
          <path d="M 24 22 Q 480 -6 936 22 L 948 168 Q 480 144 12 168 Z" fill="url(#wall-glass)" stroke="#60C9FF" strokeOpacity="0.28" strokeWidth="1.2" />
          <line x1="255" y1="18" x2="250" y2="158" stroke="#94a3b8" strokeOpacity="0.22" />
          <line x1="505" y1="14" x2="505" y2="154" stroke="#94a3b8" strokeOpacity="0.22" />
          <line x1="725" y1="18" x2="730" y2="158" stroke="#94a3b8" strokeOpacity="0.22" />

          <g fontFamily="ui-sans-serif, system-ui, sans-serif">
            <text x="42" y="48" fill="#60C9FF" fontSize="11" fontWeight="600" letterSpacing="1.2">MARKET SCOPE</text>
            <text x="42" y="76" fill="#f8fafc" fontSize="20" fontWeight="700">{market}</text>
            <text x="42" y="100" fill="#94a3b8" fontSize="11">
              {tr("Bound roles", "已绑定角色")}: {boundCount} / 6
            </text>
            <text x="42" y="122" fill="#94a3b8" fontSize="11">
              {tr("Chief", "总控")}: ALPHA ({tr("shared", "共享协调")})
            </text>

            <text x="274" y="48" fill="#B69AF7" fontSize="11" fontWeight="600" letterSpacing="1.2">
              {market === "US_EQUITY" ? "CANONICAL CATALOG" : "CRYPTO CATALOG"}
            </text>
            <text x="274" y="76" fill="#f8fafc" fontSize="20" fontWeight="700">{catalogHeadline}</text>
            <text x="274" y="100" fill="#94a3b8" fontSize="11">{catalogSubtext}</text>
            <text x="274" y="122" fill="#94a3b8" fontSize="11">
              {market === "US_EQUITY" ? tr("Single baseline per underlying", "每标的唯一基准 K 线/流向") : tr("Read-only bound", "只读真实源")}
            </text>

            <text x="524" y="48" fill="#A3E635" fontSize="11" fontWeight="600" letterSpacing="1.2">ACCOUNT &amp; RISK</text>
            <text x="524" y="76" fill="#f8fafc" fontSize="18" fontWeight="700">
              {risk ? `${risk.accounts.length} ${tr("accounts", "账户")}` : tr("Awaiting", "待接入")}
            </text>
            <text x="524" y="100" fill="#94a3b8" fontSize="11">
              {tr("Risk status", "风控状态")}: {risk?.status ?? tr("unavailable", "待接入")}
            </text>
            <text x="524" y="122" fill="#fbbf24" fontSize="11">
              {market === "US_EQUITY" ? "orders_authorized: false · SHADOW" : `MARKET: CRYPTO · ${risk?.status ?? "observe"}`}
            </text>

            <text x="748" y="48" fill="#FF9364" fontSize="11" fontWeight="600" letterSpacing="1.2">GBRAIN &amp; HALL</text>
            <text x="748" y="76" fill="#f8fafc" fontSize="16" fontWeight="600">
              {boundCount > 0 ? tr("Live Roster", "真实名册") : tr("Pending Bind", "待接入")}
            </text>
            <text x="748" y="100" fill="#94a3b8" fontSize="11">{tr("Shared macro only", "仅共享宏观记忆")}</text>
            <text x="748" y="122" fill="#94a3b8" fontSize="11">{tr("No mock tasks", "无模拟假任务")}</text>
          </g>

          {/* Bottom live status ribbon along the giant wall */}
          <path d="M 18 144 Q 480 124 942 144" fill="none" stroke="#60C9FF" strokeOpacity="0.35" strokeWidth="1" />
          <circle cx="42" cy="153" r="3.5" fill={boundCount > 0 ? "#A3E635" : "#71717A"} />
          <text x="54" y="157" fill="#cbd5e1" fontSize="10.5" fontFamily="ui-monospace, monospace">
            {`HALL TELEMETRY · ${market} · ${boundCount}/6 ROLES · SHARED COLLATERAL GROUPS: ${risk?.shared_collateral.length ?? 0} · READ-ONLY OBSERVATION`}
          </text>

          {/* Coaxial floor rings & central GBrain / Shared Quant DB core */}
          <ellipse cx="480" cy="348" rx="355" ry="155" fill="none" stroke="#334155" strokeOpacity="0.45" strokeDasharray="4 6" />
          <ellipse cx="480" cy="348" rx="130" ry="64" fill="url(#db-core)" />
          <ellipse cx="480" cy="348" rx="76" ry="34" fill="none" stroke="#60C9FF" strokeOpacity="0.5" strokeWidth="1.2" />
          <ellipse cx="480" cy="332" rx="64" ry="26" fill="none" stroke="#B69AF7" strokeOpacity="0.55" strokeWidth="1.2" />
          <ellipse cx="480" cy="316" rx="50" ry="19" fill="none" stroke="#EAC65B" strokeOpacity="0.5" strokeWidth="1.1" />
          <text x="480" y="352" textAnchor="middle" fill="#e2e8f0" fontSize="11" fontWeight="600" letterSpacing="1">GBRAIN / QUANT DB</text>
          <text x="480" y="367" textAnchor="middle" fill="#94a3b8" fontSize="9.5">{market}</text>

          {/* Six coaxial agent stations: each robot stands behind ONE floating curved transparent screen */}
          {ROLE_ORDER.map((role) => {
            const spec = ROLE_SPEC[role];
            const instances = roleMap.get(role) ?? [];
            const primary = instances[0];
            const bound = instances.length > 0;
            const selected = selectedRole === role;
            const roleDanger = taskRisk(primary?.latest_task_state) === "danger";
            const ringColor = !bound ? "#71717A" : roleDanger ? "#EF4444" : (role === "approval" && (risk?.shared_collateral.length ?? 0) > 0) ? "#FBBF24" : spec.color;
            const stateText = bound ? (primary?.latest_task_state ?? tr("Idle", "待机")) : tr("Pending", "待接入");
            const dx = 480 - spec.x;
            const dy = 342 - spec.y;
            const dist = Math.hypot(dx, dy) || 1;
            const sx = spec.x + (dx / dist) * 62;
            const sy = spec.y + (dy / dist) * 44;

            return <g key={role} className="cursor-pointer" onClick={() => setSelectedRole(role)}>
              {/* Data link from floating screen to central DB */}
              <line x1={sx} y1={sy} x2="480" y2="342" stroke={spec.color} strokeOpacity={bound ? 0.36 : 0.14}
                strokeWidth={selected ? 2 : 1.1} strokeDasharray={bound ? "3 4" : "2 6"} />

              {/* Single floating curved transparent glass screen per robot */}
              <g transform={`translate(${sx} ${sy})`}>
                <path d="M -46 -22 Q 0 -30 46 -22 L 42 18 Q 0 11 -42 18 Z"
                  fill="#0f172a" fillOpacity={bound ? "0.62" : "0.42"}
                  stroke={spec.color} strokeOpacity={selected ? "0.95" : bound ? "0.55" : "0.26"} strokeWidth={selected ? 1.8 : 1.1} />
                <text x="0" y="-7" textAnchor="middle" fill={spec.color} fontSize="8.5" fontWeight="700">
                  {zh ? spec.labelZh : spec.labelEn}
                </text>
                <text x="0" y="6" textAnchor="middle" fill={bound ? "#f8fafc" : "#94a3b8"} fontSize="8.5">
                  {bound ? (primary?.name ?? role).slice(0, 12) : tr("Pending bind", "待接入")}
                </text>
                <text x="0" y="15" textAnchor="middle" fill="#94a3b8" fontSize="7.2">{stateText.slice(0, 14)}</text>
              </g>

              {/* Matte sphere robot with short arms/legs, thin top status ring, centered fixed role logo */}
              <g transform={`translate(${spec.x} ${spec.y})`} opacity={bound ? 1 : 0.62}>
                <ellipse cx="0" cy="35" rx="22" ry="7" fill="#000" fillOpacity="0.48" />
                {selected && <circle cx="0" cy="4" r="38" fill="none" stroke={spec.color} strokeOpacity="0.55" strokeWidth="1.6" strokeDasharray="4 4" />}
                {/* Short legs */}
                <ellipse cx="-9" cy="29" rx="6" ry="4" fill={spec.color} fillOpacity="0.72" />
                <ellipse cx="9" cy="29" rx="6" ry="4" fill={spec.color} fillOpacity="0.72" />
                {/* Short arms */}
                <ellipse cx="-24" cy="11" rx="4.5" ry="7.5" transform="rotate(20 -24 11)" fill={spec.color} fillOpacity="0.82" />
                <ellipse cx="24" cy="11" rx="4.5" ry="7.5" transform="rotate(-20 24 11)" fill={spec.color} fillOpacity="0.82" />
                {/* Matte spherical body */}
                <circle cx="0" cy="9" r="22" fill={spec.color} />
                <circle cx="-6" cy="2" r="14" fill="#ffffff" fillOpacity="0.14" />
                {/* Minimal face */}
                <circle cx="-7" cy="9" r="2.7" fill="#fff" /><circle cx="7" cy="9" r="2.7" fill="#fff" />
                <circle cx="-6.6" cy="9.2" r="1.2" fill="#0f172a" /><circle cx="7.4" cy="9.2" r="1.2" fill="#0f172a" />
                <path d="M -5 16 Q 0 20 5 16" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" fill="none" />
                {/* Thin status ring + centered fixed non-rotating role logo */}
                <circle cx="0" cy="-24" r="15" fill="#050506" fillOpacity="0.82" stroke={ringColor} strokeOpacity="0.28" strokeWidth="1.8" />
                <circle cx="0" cy="-24" r="15" fill="none" stroke={ringColor} strokeWidth="2.2"
                  strokeDasharray={bound ? "36 60" : "12 84"} strokeLinecap="round" />
                <g transform="translate(0 -24) scale(0.72)" fill="none" stroke={spec.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d={spec.logoPath} />
                </g>
              </g>
            </g>;
          })}
        </svg>
      </div>

      {/* Right detail inspector reusing shared AgentRobotAvatar */}
      <aside className="flex flex-col justify-between space-y-4 rounded-2xl border border-hairline bg-card p-4">
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <AgentRobotAvatar
              role={activeSpec.visualRole}
              state={taskToMausState(activePrimary?.latest_task_state, activeBound)}
              offline={!activeBound}
              risk={taskRisk(activePrimary?.latest_task_state)}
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
              <span className="text-ink-secondary">{tr("Instances", "实例数量")}</span>
              <span className="tabular-nums text-ink">{activeInstances.length}</span>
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
          {market === "US_EQUITY" && roleAccount && <form key={`${roleAccount.id}:${selectedRole}`} onSubmit={(event) => void saveEquityRoleSettings(event)}
            className="space-y-2 rounded-xl border border-hairline p-3 text-xs">
            <p className="font-medium text-ink">{tr("US_EQUITY Role & Memory Settings", "美股角色与 GBrain 记忆开关")}</p>
            <select aria-label={t("quant.account")} className={`${CONTROL} w-full`} value={roleAccount.id} onChange={(event) => setRoleAccountId(event.target.value)}>
              {equityAccounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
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
        return <button key={role} type="button" onClick={() => setSelectedRole(role)} aria-pressed={selectedRole === role}
          className="flex items-center gap-3 rounded-xl border border-hairline bg-card p-3 text-start hover:bg-raised aria-pressed:border-focus focus-visible:outline-2 focus-visible:outline-focus">
          <AgentRobotAvatar
            role={spec.visualRole}
            state={taskToMausState(primary?.latest_task_state, bound)}
            offline={!bound}
            risk={taskRisk(primary?.latest_task_state)}
            size={44}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-ink">{zh ? spec.labelZh : spec.labelEn}</span>
              <span className="rounded bg-raised px-1.5 py-0.5 text-[11px] text-ink-secondary" translate="no">
                {bound ? (primary?.latest_task_state ?? "online") : tr("Pending", "待接入")}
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
