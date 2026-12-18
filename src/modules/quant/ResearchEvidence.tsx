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
  const funding: Record<string,string> = {
    NO_SETTLEMENT_DUE: "官方记录确认，本窗口无应结算事件",
    NO_POSITION: "结算时无持仓",
    SETTLED: "有逐次结算记录",
    CHECKS_NOT_RECORDED: "缺逐次记录，仅能核对账本汇总",
    COVERAGE_UNCONFIRMED: "结算覆盖未确认",
  };
  const ledger = e.cash_flow;
  const amount = (value?: number | null) => value == null ? "—" : Number(value).toLocaleString(intlLocale(), {maximumSignificantDigits: 7});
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
    {e.funding_evidence && <p className="mt-2 text-xs">{zh ? funding[e.funding_evidence] : e.funding_evidence}
      {e.funding_basis === "CONFIGURED_RATE_APPLIED" && (zh ? " · 配置费率估算，非交易所实付" : " · Configured rate estimate")}</p>}
    {ledger && <div className="mt-3 space-y-1 text-xs">
      <p>{zh ? "回放账本" : "Replay ledger"} · {ledger.currency ?? (zh ? "币种未记录" : "Currency unknown")} · {e.cost_basis}
        {" · "}{zh ? "成交" : "Trades"} {e.metrics?.trade_count ?? "—"}</p>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[[zh?"期初权益":"Opening",ledger.initial_equity],[zh?"毛损益":"Gross P&L",ledger.gross_pnl],
          [zh?"手续费":"Fees",ledger.fees],[zh?"滑点成本":"Slippage",ledger.slippage_cost],
          [zh?"资金费":"Funding",ledger.funding],[zh?"净损益":"Net P&L",ledger.net_pnl],
          [zh?"期末权益":"Closing",ledger.ending_equity],[zh?"最大回撤":"Drawdown",probability(e.metrics?.max_drawdown)]]
          .map(([key,value])=><div key={key}><dt className="text-ink-secondary">{key}</dt><dd>{typeof value==="string"?value:amount(value)}</dd></div>)}
      </dl>
      <p className="break-all text-ink-secondary">{zh?"成本版本":"Cost version"} · {e.cost_model_hash ?? "—"}</p>
    </div>}
    <p className="mt-2 break-words text-xs text-ink-secondary">{[e.source, e.symbol, e.period, e.window?.map(s => new Date(s * 1000).toISOString().slice(0, 16)).join(" – "), "UTC"].filter(Boolean).join(" · ")}</p>
    <p className="mt-1 text-xs text-ink-secondary">{zh ? "PSR 以零夏普为基准，DSR 只修正本计划内的筛选偏差。指标依赖样本假设，不能代替独立验证。" : "PSR uses a zero benchmark. DSR covers this plan only. Neither establishes independent performance."}</p>
    <p className="mt-1 break-all text-xs text-ink-secondary">{[e.library?.split("@")[0], e.dataset_hash && `${zh ? "数据" : "Data"} ${e.dataset_hash.slice(0, 12)}`, e.strategy_hash && `${zh ? "策略" : "Strategy"} ${e.strategy_hash.slice(0, 12)}`].filter(Boolean).join(" · ")}</p>
  </details>;
}
