import type { QuantStrategyResearchDetail } from "../../../shared/quant-strategy";
import { intlLocale } from "@/lib/i18n";

export function ResearchEvidence({ evidence: e, independent = e.independent_oos === true, label }: {
  evidence: NonNullable<QuantStrategyResearchDetail["math_evidence"]>; independent?: boolean; label?: string;
}) {
  const zh = intlLocale().startsWith("zh");
  const percent = new Intl.NumberFormat(intlLocale(), { style: "percent", maximumFractionDigits: 2 });
  const probability = (p?: number | null) => p == null ? null : p > 0 && p < 0.0001 ? "<0.01%" : percent.format(p);
  const reasons: Record<string, string> = {
    EQUITY_HOLDOUT_CAUSAL_COVERAGE_INCOMPLETE: zh ? "决策时行情或因子未及时到达" : "Market or factor data arrived late",
    EQUITY_HOLDOUT_SPREAD_COVERAGE_INCOMPLETE: zh ? "缺少成交边界的价差" : "Incomplete spreads at fill boundaries",
    EQUITY_HOLDOUT_RISK_INPUT_COVERAGE_INCOMPLETE: zh ? "缺少风控所需的波动数据" : "Incomplete risk inputs",
    OFFICIAL_SETTLEMENT_COVERAGE_UNAVAILABLE: zh ? "缺少官方资金费结算记录" : "Official settlement records unavailable",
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
  const status = independent ? (zh ? "独立留出" : "Independent holdout") : (zh ? "未确认独立样本外" : "Independent holdout unconfirmed");
  const coverage = e.causal_coverage;
  const qualification = e.qualified === false ? (zh ? "证据不足" : "Insufficient evidence")
    : e.qualified === true ? (zh ? "数据覆盖达标" : "Data coverage met") : null;
  const noTrades = e.metrics?.trade_count === 0;
  const headline = [label ?? (zh ? "研究证据" : "Research evidence"), status, qualification,
    noTrades && (zh ? "回放无成交" : "No simulated fills")].filter(Boolean).join(" · ");
  const versions = [
    [zh ? "评估器" : "Evaluator", e.evaluator_version], [zh ? "计算库" : "Library", e.library],
    [zh ? "统计周期" : "Period", e.period], [zh ? "计费依据" : "Cost basis", e.cost_basis], [zh ? "成本版本" : "Cost version", e.cost_model_hash],
    [zh ? "冻结计划" : "Frozen plan", e.validation_plan_hash], [zh ? "数据" : "Dataset", e.dataset_hash],
    [zh ? "策略" : "Strategy", e.strategy_hash],
  ].filter(([,value]) => value);
  const window = e.window?.map(s => new Date(s * 1000).toISOString().slice(0, 16).replace("T", " "));
  return <details className="rounded-lg border border-hairline p-3 text-sm tabular-nums">
    <summary className="cursor-pointer py-1 font-medium focus-visible:outline-2 focus-visible:outline-focus">
      {headline}
    </summary>
    {e.qualification_blockers?.map(code => <p className="mt-2 break-words text-xs text-warning" key={code}>
      {reasons[code] ?? code}
    </p>)}
    {coverage && <div className="mt-2 space-y-1 text-xs">
      <p>{zh ? "决策时点" : "Decision points"} {coverage.decision_count} · {zh ? "收盘数据晚到" : "Late closes"} {coverage.late_closes}</p>
      {coverage.required_factors.map(f => <p key={f.name + f.period}>{f.name} · {f.period} · {zh ? "未按时可用" : "Unavailable on time"} {f.missing_decisions} / {coverage.decision_count}</p>)}
    </div>}
    {(noTrades || qualification) && <p className="mt-2 text-xs text-ink-secondary">{noTrades
      ? (zh ? "没有成交样本，无法判断扣费后是否有优势。" : "No fills to assess performance after costs.")
      : (zh ? "数据覆盖、扣费表现和交易准入分别判断。" : "Data coverage, net performance and trading eligibility are evaluated separately.")}</p>}
    {reason && <p className="mt-2 text-xs text-ink-secondary">{reasons[reason] ?? reason}</p>}
    <dl className="mt-2 grid grid-cols-2 gap-2 border-t border-hairline pt-2 sm:grid-cols-4">
      {[
        [zh ? "收益样本" : "Returns", e.observations],
        ["PSR", probability(e.psr)],
        ["DSR", probability(e.dsr)],
        ["MinTRL (95%)", e.mintrl ?? (e.psr != null && e.psr <= .5 ? (zh ? "未超过基准" : "Below benchmark") : null)],
        [zh ? "候选 / 有效试验" : "Trials / effective", `${e.trials ?? "—"} / ${e.effective_trials ?? "—"}`],
        [zh ? "资金费结算次数" : "Settlements", e.funding_checks.SETTLED ?? (e.funding_checks.NO_POSITION || e.funding_evidence === "NO_SETTLEMENT_DUE" ? 0 : null)],
        [zh ? "结算时无仓位" : "No position", e.funding_checks.NO_POSITION],
        [zh ? "资金费计入" : "Funding applied", e.costs && (e.costs.funding_applied ? (zh ? "是" : "Yes") : e.costs.funding_available ? (zh ? "未应用" : "Not applied") : (zh ? "缺数据" : "Unavailable"))],
      ].map(([label, value]) => <div key={String(label)}><dt className="text-xs text-ink-secondary">{label}</dt><dd>{value ?? "—"}</dd></div>)}
    </dl>
    {e.funding_evidence && <p className="mt-2 text-xs">{zh ? funding[e.funding_evidence] : e.funding_evidence}
      {e.funding_basis === "CONFIGURED_RATE_APPLIED" && (zh ? " · 配置费率估算，非交易所实付" : " · Configured rate estimate")}</p>}
    {ledger && <div className="mt-3 space-y-1 text-xs">
      <p>{zh ? "回放账本" : "Replay ledger"} · {ledger.currency ?? (zh ? "币种未记录" : "Currency unknown")}
        {" · "}{zh ? "成交" : "Trades"} {e.metrics?.trade_count ?? "—"}</p>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[[zh?"期初权益":"Opening",ledger.initial_equity],[zh?"毛损益":"Gross P&L",ledger.gross_pnl],
          [zh?"手续费":"Fees",ledger.fees],[zh?"滑点成本":"Slippage",ledger.slippage_cost],
          [zh?"资金费":"Funding",ledger.funding],[zh?"净损益":"Net P&L",ledger.net_pnl],
          [zh?"期末权益":"Closing",ledger.ending_equity],[zh?"最大回撤":"Drawdown",probability(e.metrics?.max_drawdown)]]
          .map(([key,value])=><div key={key}><dt className="text-ink-secondary">{key}</dt><dd>{typeof value==="string"?value:amount(value)}</dd></div>)}
      </dl>
    </div>}
    <p className="mt-2 break-words text-xs text-ink-secondary">{[e.source, e.symbol].filter(Boolean).join(" · ")}</p>
    {window?.length === 2 && <p className="mt-1 text-xs text-ink-secondary">
      <span className="whitespace-nowrap">{window[0]}</span> – <span className="whitespace-nowrap">{window[1]} UTC</span>
    </p>}
    <p className="mt-1 text-xs text-ink-secondary">{zh ? "PSR 以零夏普为基准，DSR 只修正本计划内的筛选偏差。指标依赖样本假设，不能代替独立验证。" : "PSR uses a zero benchmark. DSR covers this plan only. Neither establishes independent performance."}</p>
    {versions.length > 0 && <details className="mt-2 border-t border-hairline text-xs">
      <summary className="cursor-pointer py-2 font-medium focus-visible:outline-2 focus-visible:outline-focus">{zh ? "费用与版本依据" : "Costs and versions"}</summary>
      <dl className="space-y-2">
        {versions.map(([key,value]) => <div key={key}><dt className="text-ink-secondary">{key}</dt>
          <dd className="break-all" translate="no">{value}</dd></div>)}
      </dl>
    </details>}
  </details>;
}
