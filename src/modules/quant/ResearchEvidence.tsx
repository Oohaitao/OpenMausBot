import type { QuantStrategyResearchDetail } from "../../../shared/quant-strategy";
import { intlLocale } from "@/lib/i18n";

export function ResearchEvidence({ evidence: e, independent = e.independent_oos === true, label }: {
  evidence: NonNullable<QuantStrategyResearchDetail["math_evidence"]>; independent?: boolean; label?: string;
}) {
  const zh = intlLocale().startsWith("zh");
  const percent = new Intl.NumberFormat(intlLocale(), { style: "percent", maximumFractionDigits: 2 });
  const probability = (p?: number | null) => p == null ? null : p > 0 && p < 0.0001 ? "<0.01%" : percent.format(p);
  const reasons: Record<string, string> = {
    LEGACY_REPORT: zh ? "旧报告未保存完整统计证据" : "Legacy report without full statistical evidence",
    SHORT_SAMPLE: zh ? "不足 10 个收益样本，继续观察" : "Fewer than 10 returns. More data needed.",
    CONSTANT_RETURNS: zh ? "收益无变化" : "Constant returns",
    INCOMPLETE_FAMILY: zh ? "同组试验数据不全" : "Incomplete trial history",
    TRIAL_HISTORY_UNKNOWN: zh ? "缺少同组试验记录" : "Trial history unavailable",
    NO_INDEPENDENT_SPREAD: zh ? "独立试验或离散度不足" : "Insufficient independent variation",
    TOO_FEW_TRIALS: zh ? "仅有单次试验" : "Too few trials",
    MISSING_DAY: zh ? "日收益不连续" : "Missing days",
    UNSTABLE_MOMENTS: zh ? "高阶矩不稳定" : "Unstable return moments",
    INVALID_EQUITY: zh ? "净值不适用" : "Invalid equity",
  };
  const reason = e.reason ?? e.dsr_reason;
  const status = independent ? (zh ? "独立样本外" : "Independent holdout") : (zh ? "未确认独立样本外" : "Independent holdout unconfirmed");
  return <details className="rounded-lg border border-hairline p-3 text-sm tabular-nums">
    <summary className="cursor-pointer py-1 font-medium focus-visible:outline-2 focus-visible:outline-focus">
      {label ?? (zh ? "研究证据" : "Research evidence")} · {status}{reason && ` · ${reasons[reason] ?? reason}`}
    </summary>
    <dl className="mt-2 grid grid-cols-2 gap-2 border-t border-hairline pt-2 sm:grid-cols-4">
      {[
        [zh ? "收益样本" : "Returns", e.observations],
        ["PSR", probability(e.psr)],
        ["DSR", probability(e.dsr)],
        ["MinTRL (95%)", e.mintrl ?? (e.psr != null && e.psr <= .5 ? (zh ? "未超过基准" : "Below benchmark") : null)],
        [zh ? "候选 / 有效试验" : "Trials / effective", `${e.trials ?? "—"} / ${e.effective_trials ?? "—"}`],
        [zh ? "资金费结算次数" : "Settlements", e.funding_checks.SETTLED ?? (e.funding_checks.NO_POSITION ? 0 : null)],
        [zh ? "结算时无仓位" : "No position", e.funding_checks.NO_POSITION],
        [zh ? "资金费计入" : "Funding applied", e.costs && (e.costs.funding_applied ? (zh ? "是" : "Yes") : e.costs.funding_available ? (zh ? "未应用" : "Not applied") : (zh ? "缺数据" : "Unavailable"))],
      ].map(([label, value]) => <div key={String(label)}><dt className="text-xs text-ink-secondary">{label}</dt><dd>{value ?? "—"}</dd></div>)}
    </dl>
    <p className="mt-2 break-words text-xs text-ink-secondary">{[e.source, e.symbol, e.period, e.window?.map(s => new Date(s * 1000).toISOString().slice(0, 16)).join(" – "), "UTC"].filter(Boolean).join(" · ")}</p>
    <p className="mt-1 text-xs text-ink-secondary">{zh ? "PSR 以零夏普为基准，DSR 只修正本计划内的筛选偏差。指标依赖样本假设，不能代替独立验证。" : "PSR uses a zero benchmark. DSR covers this plan only. Neither establishes independent performance."}</p>
    <p className="mt-1 break-all text-xs text-ink-secondary">{[e.library?.split("@")[0], e.dataset_hash && `${zh ? "数据" : "Data"} ${e.dataset_hash.slice(0, 12)}`, e.strategy_hash && `${zh ? "策略" : "Strategy"} ${e.strategy_hash.slice(0, 12)}`].filter(Boolean).join(" · ")}</p>
  </details>;
}
