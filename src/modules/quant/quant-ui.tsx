import { useRef, type ReactNode } from "react";
import { Palette, Moon, Sun, Sparkles } from "lucide-react";
import { QUANT_MARKET_TYPES, type QuantMarketType } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { QUANT_THEMES, useQuantMarketControl, useQuantTheme, type QuantTheme } from "./location";

const MARKET_LABELS: Record<QuantMarketType, "quant.marketType.CRYPTO" | "quant.marketType.US_EQUITY"> = {
  CRYPTO: "quant.marketType.CRYPTO",
  US_EQUITY: "quant.marketType.US_EQUITY",
};

export function QuantMarketToggle({
  compact = false,
  market: marketProp,
  onChange,
}: {
  compact?: boolean;
  market?: QuantMarketType;
  onChange?: (next: QuantMarketType) => void;
}) {
  const ctx = useQuantMarketControl();
  const active = marketProp ?? ctx.market;
  const select = onChange ?? ctx.setMarket;
  return (
    <div
      role="group"
      aria-label={t("quant.marketScope")}
      data-testid="quant-inmenu-market-switch"
      className="qx-market-switch inline-flex shrink-0 items-center rounded-full p-0.5"
    >
      {QUANT_MARKET_TYPES.map((item) => (
        <button
          key={item}
          type="button"
          aria-pressed={active === item}
          onClick={() => select(item)}
          className={`${compact ? "min-h-7 px-2.5 text-[11px]" : "min-h-8 px-3 text-xs"} rounded-full font-medium text-ink-secondary transition hover:text-ink focus-visible:outline-2 focus-visible:outline-focus`}
        >
          {t(MARKET_LABELS[item])}
        </button>
      ))}
    </div>
  );
}

export function qtr(en: string, zhHans: string, zhHant?: string): string {
  const locale = intlLocale().toLowerCase();
  if (locale.startsWith("zh-tw") || locale.startsWith("zh-hk") || locale.startsWith("zh-mo") || locale.includes("hant")) {
    return zhHant ?? zhHans;
  }
  if (locale.startsWith("zh")) return zhHans;
  return en;
}

const THEME_META: Record<QuantTheme, { en: string; zh: string; zhHant: string; swatch: string; descEn: string; descZh: string }> = {
  obsidian: {
    en: "Obsidian Dark",
    zh: "深海暗色",
    zhHant: "深海暗色",
    swatch: "#040d18",
    descEn: "OpenMausBot Quant deep obsidian-navy command palette",
    descZh: "量化命令台深海曜石蓝主题背景",
  },
  daylight: {
    en: "Daylight Light",
    zh: "清透浅色",
    zhHant: "清透淺色",
    swatch: "#f3f7fc",
    descEn: "Clean high-contrast daylight workspace",
    descZh: "高对比度清透浅白工作台背景",
  },
  slate: {
    en: "Midnight Slate",
    zh: "极夜石墨",
    zhHant: "極夜石墨",
    swatch: "#11161f",
    descEn: "Neutral dark slate trading surface",
    descZh: "中性柔和极夜石墨暗色背景",
  },
};

export function quantThemeLabel(theme: QuantTheme): string {
  const meta = THEME_META[theme];
  return qtr(meta.en, meta.zh, meta.zhHant);
}

export function QuantThemeQuickButton({ compact = false }: { compact?: boolean }) {
  const { theme, cycleTheme } = useQuantTheme();
  const next = QUANT_THEMES[(QUANT_THEMES.indexOf(theme) + 1) % QUANT_THEMES.length];
  return (
    <button
      type="button"
      data-testid="quant-theme-toggle"
      onClick={cycleTheme}
      className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-accent-border/60 bg-raised px-3.5 py-2 text-sm font-medium text-ink shadow-sm transition hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-focus"
      title={qtr(
        `Switch quant module background to ${THEME_META[next].en}`,
        `点击一键切换量化模块背景为「${THEME_META[next].zh}」`,
        `點擊一鍵切換量化模組背景為「${THEME_META[next].zhHant}」`,
      )}
    >
      {theme === "daylight" ? <Sun size={15} className="text-warning" aria-hidden="true" /> : theme === "slate" ? <Sparkles size={15} className="text-accent-text" aria-hidden="true" /> : <Moon size={15} className="text-accent-text" aria-hidden="true" />}
      <span>{compact ? qtr("Switch Background", "一键换背景", "一鍵換背景") : qtr("One-Click Background Color", "一键切换量化模块背景色", "一鍵切換量化模組背景色")}</span>
      <span className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-0.5 text-xs text-ink-secondary">
        <span className="inline-block size-2.5 rounded-full border border-hairline" style={{ background: THEME_META[theme].swatch }} />
        {quantThemeLabel(theme)}
      </span>
    </button>
  );
}

export function QuantThemeAppearanceCard() {
  const { theme, setTheme, cycleTheme } = useQuantTheme();
  return (
    <section className="qx-card qx-card-glow flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5" aria-label={qtr("Module Background Theme", "量化模块背景主题", "量化模組背景主題")}>
      <div className="flex items-center gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/50 bg-raised text-accent-text">
          <Palette size={15} aria-hidden="true" />
        </span>
        <div>
          <h3 className="text-xs font-semibold text-ink sm:text-sm">{qtr("Quant Module Background Color", "量化交易模块背景色", "量化交易模組背景色")}</h3>
          <p className="text-[11px] text-ink-secondary">
            {qtr("Applies across all 10 quant pages without affecting chat.", "一键切换全部 10 个量化页面配色，实时生效且不影响聊天窗口。")}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {QUANT_THEMES.map((item) => {
          const meta = THEME_META[item];
          const active = theme === item;
          return (
            <button
              key={item}
              type="button"
              aria-pressed={active}
              data-testid={`quant-theme-preset-${item}`}
              onClick={() => setTheme(item)}
              className={`inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition focus-visible:outline-2 focus-visible:outline-focus ${
                active ? "border-accent bg-raised font-medium text-ink shadow-sm" : "border-hairline bg-card/70 text-ink-secondary hover:bg-raised/70 hover:text-ink"
              }`}
            >
              <span className="size-4 shrink-0 rounded border border-hairline" style={{ background: meta.swatch }} aria-hidden="true" />
              <span>{qtr(meta.en, meta.zh, meta.zhHant)}</span>
            </button>
          );
        })}
        <button
          type="button"
          data-testid="quant-theme-cycle-card-btn"
          onClick={cycleTheme}
          className="qx-pill-active inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-focus"
        >
          <Palette size={13} aria-hidden="true" />
          <span>{qtr("One-Click Switch", "一键切换背景色", "一鍵切換背景色")}</span>
        </button>
      </div>
    </section>
  );
}

export function QuantKpiTile({
  label,
  value,
  sub,
  tone = "cyan",
  bars,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: "cyan" | "mint" | "violet" | "amber" | "coral";
  bars?: number[];
}) {
  const toneColor: Record<string, string> = {
    cyan: "var(--qx-cyan)",
    mint: "var(--qx-mint)",
    violet: "var(--qx-violet)",
    amber: "var(--qx-amber)",
    coral: "var(--qx-coral)",
  };
  return (
    <div className="qx-kpi relative overflow-hidden" data-tone={tone}>
      <span className="block truncate text-[11px] text-ink-secondary">{label}</span>
      <strong className="mt-0.5 block truncate text-lg font-semibold tracking-tight text-ink tabular-nums">{value}</strong>
      {sub && <span className="mt-0.5 block truncate text-[11px] text-ink-tertiary">{sub}</span>}
      {bars && bars.length > 0 && (
        <div className="pointer-events-none absolute right-2.5 bottom-2 flex h-6 items-end gap-0.5 opacity-60" aria-hidden="true">
          {bars.map((h, i) => (
            <span key={i} className="w-1 rounded-xs" style={{ height: `${Math.max(18, Math.min(100, h))}%`, background: toneColor[tone] }} />
          ))}
        </div>
      )}
    </div>
  );
}

export function QuantPageBanner({
  icon,
  title,
  badge,
  subtitle,
  actions,
}: {
  icon?: ReactNode;
  title: string;
  badge?: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        {icon && (
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/45 bg-raised text-accent-text">
            {icon}
          </span>
        )}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-ink">{title}</h2>
            {badge && <span className="rounded-md border border-accent-border/40 bg-raised px-2 py-0.5 text-[11px] font-medium text-accent-text">{badge}</span>}
          </div>
          {subtitle && <p className="truncate text-[11px] text-ink-secondary">{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function formatQuantState(value: string | null | undefined): string {
  if (!value) return "—";
  const upper = value.toUpperCase();
  if (intlLocale().toLowerCase().startsWith("zh")) {
    const states: Record<string, string> = {
      REQUESTED: "待执行", RUNNING: "进行中", QUEUED: "排队中", COMPLETED: "已完成", CANCELLED: "已停止", FAILED: "执行失败",
      DRAFT: "草稿", BACKTESTED: "已回测", APPROVED: "审批通过", SUPPORTED: "证据支持", REJECTED: "未通过", PENDING: "待处理",
      SUSPENDED: "已暂停", REVISION_REQUIRED: "待修订", ACTIVE: "生效中", READY: "已就绪", PAUSED: "已暂停", DUE: "已到期",
      NO_SELECTION: "未选择策略", NO_READY_OPPORTUNITY: "暂无合格机会", CANDIDATES_READY: "已产生候选", NO_SUPPORTED_CANDIDATES: "无合格候选",
      FACTOR_CONDITION_FAILED:"必需因子的数值未达到条件", MISSING_REQUIRED_FACTOR:"缺少必需因子", REGIME_NOT_ALLOWED:"市场状态不适用",
      FACTOR_NOT_AVAILABLE:"当时尚不可用", INCOMPLETE_FACTOR_WINDOW:"对应的行情窗口不完整", FACTOR_DEFINITION_NOT_ACTIVE:"因子定义未生效",
      NEWS_FACTOR_STALE_OR_UNAVAILABLE:"新闻因子已过期或缺失", ENTRY_SIGNAL_ALREADY_RESERVED:"该信号已被占用", OBSERVATION_ONLY:"只供观察",
      CONFIGURATION_NOT_EFFECTIVE_FOR_BUCKET:"配置尚未对该时段生效", MATCHING_TIMEFRAME_INCOMPATIBLE:"匹配周期不兼容",
      BELOW_MATCH_THRESHOLD:"低于账户匹配阈值", NO_VALID_STRATEGY_EVALUATION:"当前版本缺少有效评价",
      NATIVE_MATCHING_DISPATCH_DISABLED:"本机尚未接管匹配，可查看预览", STRATEGY_NOT_APPROVED:"策略未获审批", NO_VALID_OOS_PROOF:"缺少有效的样本外验证", RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED:"风险参数有变，需重新验证",
      RESEARCH_TOKEN_BUDGET_EXCEEDED:"本次研究已超出 Token 预算", RESEARCH_BUDGET_EXHAUSTED:"研究预算已用完",
      RESEARCH_NO_PROGRESS:"没有产生新的可用结果", RESEARCH_MODEL_FAILED:"研究模型执行失败",
      QUANT_PROFESSIONAL_FAILED:"研究智能体调用失败", PROFESSIONAL_NATIVE_EXECUTION_FAILED:"模型执行工具运行失败",
      PROFESSIONAL_RESEARCH_SOURCE_MISSING:"未收到研究源码", RESEARCH_CAPABILITY_INPUT_MISMATCH:"研究能力与输入不匹配",
      RESEARCH_CANCELLED:"研究已取消", RESEARCH_MODEL_TIMEOUT:"研究模型响应超时",
      QUANT_PROFESSIONAL_HTTP_413:"模型请求内容过大", PROFESSIONAL_USAGE_LIMIT:"模型额度已用完",
      DATA_FREEZE:"冻结数据", HYPOTHESIS:"提出假设", INTERPRET:"解读结果", DISTILL:"提炼结论", SCREEN:"筛选候选",
      MEMORY:"核对记忆", PYTHON_RESEARCH:"Python 研究", PYTHON:"执行 Python", REPLAY:"历史回放",
      MODEL_DISPATCH:"派发模型任务", MODEL_RECEIPT:"收到模型回执", MODEL_TERMINAL_FAILURE:"记录模型失败",
      SCRIPT_SELECTION:"选择脚本", SCRIPT_SOURCE_READY:"脚本已就绪", CAPABILITY_REUSE:"复用已有能力",
      EXPERIMENT_DISPATCH:"派发实验", EXPERIMENT_RECEIPT:"收到实验回执", ACTION_REJECTED:"操作未获接受",
      COMPARE_COMBINATION:"对比组合", COMPARE_BATCH_COMPLETE:"批量对比结束", RESEARCH_FINISHED:"研究结束",
      RESEARCH_FINISH_REQUESTED:"请求结束研究", PYTHON_INVALID_RESULT:"Python 结果格式不符", PYTHON_PROCESS_FAILED:"Python 进程执行失败",
      TRAINING_REVISION_EVIDENCE_REQUIRED:"修订前需提供训练依据", TRAINING_REVISION_EVIDENCE_INVALID:"训练修订依据无效",
      COMBINATION_BASELINE_REQUIRED:"缺少组合对照基准", TRAIN_COMBINATION_LIMIT_REACHED:"已达到训练组合上限",
      RESEARCH_EVALUATION_CLAIMS_REQUIRED:"缺少待验证的研究结论", QUANT_PROFESSIONAL_NEEDS_APPROVAL:"原模型任务待确认",
      RESEARCH_TOOL_INVALID_INPUT:"研究工具输入不符", RESEARCH_MODEL_INVALID_OUTPUT:"模型输出格式不符",
      RESEARCH_DIRECTION_UNKNOWN:"研究方向不明确", COMBINATION_ID_CONFLICT:"组合编号冲突",
      AI_DSL: "策略规则研究", AI_PYTHON: "Python 研究", VALIDATED: "已验证", INVALID: "已失效", EXPIRED: "已过期",
      WAIT: "等待", BLOCKED: "已拦截", MATCHED: "已匹配", KEPT: "维持原策略", NO_ELIGIBLE_STRATEGY: "暂无符合条件的策略",
      READY_FOR_LIVE_REVIEW: "可评审实盘准入", LIVE_ELIGIBLE: "符合实盘准入条件", REPLAYED: "已完成回放",
      WAITING_FOR_DATA: "等待数据补齐", WAITING_FOR_NEW_DATA: "等待新数据", SCHEDULED: "已安排", QUEUED_NEXT_TOPIC: "等待下一课题",
    };
    if (states[upper]) return states[upper];
  }
  if (upper === "SHADOW_VALIDATED" || upper === "SHADOW_GATE_PASSED") return qtr("Validated", "验证通过", "驗證通過");
  if (upper === "MATURED") return qtr("Observation complete", "观察已结束", "觀察已結束");
  if (upper === "SHADOW_PROBATION") return qtr("Validating", "验证观察中", "驗證觀察中");
  if (upper === "SHADOW_CYCLE_COMPLETED") return qtr("Cycle Completed", "周期评估完成", "週期評估完成");
  if (upper === "SHADOW" || upper === "SHADOW_ONLY" || upper === "NATIVE_SHADOW") return qtr("Observation", "内部观察", "內部觀察");
  if (upper.includes("SHADOW")) return value.replace(/SHADOW_?/gi, "").replace(/_/g, " ").trim() || qtr("Observation", "内部观察");
  return value;
}

export function QuantPagination({
  page,
  pageSize,
  total,
  hasMore,
  onPageChange,
  onPageSizeChange,
  pageSizes = [10, 20, 50],
  count,
  note,
}: {
  page: number;
  pageSize: number;
  total?: number;
  hasMore?: boolean;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextSize: number) => void;
  pageSizes?: readonly number[];
  count?: number;
  note?: string;
}) {
  const knownTotal = typeof total === "number";
  const pageField = useRef<HTMLInputElement>(null);
  const go = () => {
    const input = pageField.current;
    if (input && input.reportValidity() && Number.isInteger(input.valueAsNumber)) {
      onPageChange(input.valueAsNumber - 1);
    }
  };
  const totalPages = knownTotal ? Math.max(1, Math.ceil(total / pageSize)) : undefined;
  const start = knownTotal ? (total === 0 ? 0 : page * pageSize + 1) : (page * pageSize + 1);
  const end = knownTotal ? Math.min((page + 1) * pageSize, total) : page * pageSize + (count ?? pageSize);
  const canPrev = page > 0;
  const canNext = knownTotal ? (page + 1) * pageSize < total : Boolean(hasMore);

  return (
    <div className="qx-pagination shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-hairline bg-panel/40 px-3 py-2 text-xs text-ink-secondary tabular-nums">
      <div className="flex flex-wrap items-center gap-2">
        <span>
          {knownTotal
            ? qtr(`Showing ${start}–${end} of ${total}`, `第 ${start}–${end} 条 / 共 ${total} 条`)
            : count == null || count === 0 ? qtr(`Page ${page + 1}`, `第 ${page + 1} 页`)
            : qtr(`Showing ${start}–${end}`, `第 ${start}–${end} 条`)}
        </span>
        {note && <span className="hidden text-ink-tertiary sm:inline">· {note}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {onPageSizeChange && (
          <select
            aria-label={qtr("Rows per page", "每页条数")}
            value={pageSize}
            onChange={(e) => onPageSizeChange(Number(e.target.value))}
            className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus"
          >
            {pageSizes.map((size) => (
              <option key={size} value={size}>{size} {qtr("/ page", "条/页")}</option>
            ))}
          </select>
        )}
        <button
          type="button"
          disabled={!canPrev}
          onClick={() => onPageChange(Math.max(0, page - 1))}
          className="min-h-7 rounded-md border border-hairline bg-control px-2.5 text-xs text-ink hover:bg-raised disabled:opacity-45"
        >
          {qtr("Prev", "上一页", "上一頁")}
        </button>
        {totalPages && totalPages > 1 ? <div className="flex items-center gap-1" key={page + ":" + totalPages}>
          <input ref={pageField} className="w-12 min-h-7 rounded-md border border-hairline bg-control text-center text-ink"
            type="number" inputMode="numeric" aria-label={qtr("Page number","页码")}
            min={1} max={totalPages} defaultValue={page+1}
            onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); go(); } }} />
          <span>/ {totalPages}</span>
          <button type="button" onClick={go} className="min-h-7 px-1.5 text-accent-text">{qtr("Go","跳转")}</button>
        </div> : <span className="px-1.5 font-mono text-ink">{page + 1}</span>}
        <button
          type="button"
          disabled={!canNext}
          onClick={() => onPageChange(page + 1)}
          className="min-h-7 rounded-md border border-hairline bg-control px-2.5 text-xs text-ink hover:bg-raised disabled:opacity-45"
        >
          {qtr("Next", "下一页", "下一頁")}
        </button>
      </div>
    </div>
  );
}
