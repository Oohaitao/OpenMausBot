import { useState } from "react";
import { ArrowRight, ChevronRight, Clock3, ListFilter } from "lucide-react";
import type { QuantAccount, QuantMarketType } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { useQuantQuery } from "./query";
import { formatQuantState, qtr } from "./quant-ui";
import { quantHref } from "./location";

export type LabTab = "overview" | "autonomous" | "python" | "candidates" | "backtest" | "approval" | "pool" | "history" | "config";
type OpenTab = (section: LabTab, job?: string, memory?: boolean) => void;
type Job = {
  id: string; symbol?: string; instrument_id?: string; state: string; phase?: string; created_at: string;
  topic?: string; kind: string; research_mode?: string; conclusion?: string; qualified_count?: number;
  error_code?: string; resumable?: boolean; question?: string; training_costs?: string;
  out_of_sample?: boolean; independence?: { independent?: boolean; selection_consumed?: boolean };
};
type Cycle = {
  assessment?: { kind: string; judgment: boolean };
  id: string; symbol: string; status: string; reason?: string; source?: string; available_at: number;
  counts?: Record<string, number>; missing: string[]; pool_hash?: string;
  refresh?: { available_at: number; counts: Record<string, number>; total: number; arrived: string[] };
  memory_usage?: { memory_id: string; role: string; use: string; content_hash?: string; reason?: string; affected?: string }[];
};
type Overview = {
  items: Job[];
  lab: {
    cycle?: Cycle;
    missing_receipts?: number[];
    execution?: { state: string; symbol?: string; source?: string; updated_at: string; settlement?: string;
      realized_net_pnl?: string; unit?: string; fees?: string; slippage?: string; funding?: string; receipt_status?: string };
    schedule?: { enabled: boolean; status: string; next_run_at?: number };
    observation?: { lesson: string; symbol: string; question?: string; windows?: number; available_at: number;
      job_state?: string; job_id?: string; next_step?: string };
  };
};

const ITEMS = ["items"] as const;
const action = "inline-flex min-h-10 items-center justify-center gap-1 rounded-lg px-2 text-sm font-medium text-accent-text hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus";
const panel = "qx-card min-w-0 p-4 sm:p-5";
const meta = "text-xs leading-5 text-ink-secondary";
const isActive = (job: Job) => ["REQUESTED", "RUNNING", "CANCELLING"].includes(job.state);
const isIndependent = (job: Job) => job.out_of_sample === true && job.independence?.independent === true && job.independence.selection_consumed === false;

function jobName(job: Job) {
  const topics: Record<string, string> = {
    TREND_FOLLOWING: qtr("Trend", "趋势跟踪"), MEAN_REVERSION: qtr("Mean reversion", "均值回归"),
    BREAKOUT: qtr("Breakout", "突破"), MOMENTUM: qtr("Momentum", "动量"), VOLATILITY: qtr("Volatility", "波动率"),
    MULTI_FACTOR: qtr("Multi-factor", "多因子"), FLOW_CONFIRMATION: qtr("Flow", "资金流确认"), DEFENSIVE: qtr("Defensive", "防御"),
    RESEARCH: qtr("Study", "策略研究"), BACKTEST: qtr("Replay", "回测"), VALIDATION: qtr("Validation", "验证"),
  };
  const topic = job.topic || job.kind;
  return [job.symbol || job.instrument_id, topics[topic] ?? topic].filter(Boolean).join(" · ");
}

function jobStatus(job: Job) {
  if (job.state === "FAILED") return job.resumable ? qtr("Can resume", "可继续") : qtr("Failed", "执行失败");
  if (job.state === "CANCELLED") return qtr("Stopped", "已停止");
  if (job.state === "REQUESTED") return qtr("Queued", "已排队");
  if (isActive(job)) return qtr("Running", "研究中");
  if (job.conclusion === "NO_SUPPORTED_CANDIDATES" || job.qualified_count === 0) return qtr("No qualifying results", "没有合格候选");
  if (job.qualified_count) return qtr(job.qualified_count + " candidates", job.qualified_count + " 个候选");
  return formatQuantState(job.conclusion || job.state);
}

function timing(value: number | string) {
  const time = typeof value === "string" ? Date.parse(value) : value * 1000;
  return Number.isFinite(time) ? new Intl.DateTimeFormat(intlLocale(), {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(time) : "—";
}

function CycleEvidence({ cycle, market, account }: { cycle: Cycle; market: QuantMarketType; account: number }) {
  const labels: Record<string, string> = {
    READY: qtr("Ready", "满足条件"), DATA_GAP: qtr("Missing data", "缺少数据"),
    CONDITION_WAIT: qtr("Waiting on conditions", "条件未满足"), SIGNAL_WAIT: qtr("Waiting on a new signal", "等待新信号"),
    ADMISSION_OR_RISK: qtr("Admission or risk checks", "准入或风控限制"),
  };
  const reasons: Record<string, string> = {
    NO_SELECTION: qtr("No strategy selected", "本轮未选中策略"),
    NO_READY_OPPORTUNITY: qtr("No qualifying entry", "暂无入场机会"),
    ANALYSIS_WAIT: qtr("Analyst chose to wait", "分析建议等待"), DECISION_WAIT: qtr("Decision to wait", "决策选择等待"),
  };
  const usage: Record<string, string> = { adopted: qtr("Adopted", "采用"), rejected: qtr("Rejected", "拒绝"),
    cited: qtr("Cited", "引用"), seen: qtr("Seen", "已读") };
  const refresh = cycle.refresh;
  const kind = cycle.assessment?.kind ?? "";
  const states: Record<string, [string, string]> = {
    USAGE_LIMIT: [qtr("Model usage limit reached", "模型额度已用尽"), qtr("Wait for quota to reset. Expired decisions will not run.", "等待额度恢复，只处理新窗口，不补发过期决策。")],
    AGENT_FAILURE: [qtr("No decision returned", "未完成判断"), qtr("Check the model service. This cycle is excluded from learning.", "检查模型服务。本轮已排除在判断质量评价之外。")],
    MODEL_TIMEOUT: [qtr("Model timed out", "模型调用超时"), qtr("Wait for fresh data. Late replies will not be used.", "等下一轮新数据，过期回执不参与决策。")],
    RECEIPT_UNKNOWN: [qtr("Awaiting confirmation", "模型回执待核对"), qtr("Check the original task before retrying.", "先核对原任务，避免重复派发。")],
    INTERRUPTED: [qtr("Cycle interrupted", "本轮中断"), qtr("Check the execution log.", "请查看执行日志，核对未完成的步骤。")],
    RISK_REJECTED: [qtr("Risk limit reached", "风控已拦截"), cycle.reason === "stop_loss_boundary"
      ? qtr("The stop price is outside the permitted range.", "止损价超出允许范围，保留现有风控限制。") : qtr("Review risk conditions.", "查看本轮风控依据。")],
    UNSUPPORTED: [qtr("Unsupported entry", "暂不支持该入场方式"), qtr("No substitute order was submitted.", "本轮未改用其他方式提交订单。")],
    DATA_GAP: [qtr("Incomplete data", "数据未齐"), refresh
      ? qtr("Review the later refresh below.", "下方可查看随后到达的数据。") : qtr("Recheck after the next refresh.", "等候选池刷新后重新判断。")],
    NO_CANDIDATE: [reasons.NO_READY_OPPORTUNITY!, qtr("Wait for a qualifying signal.", "等待新的合格信号。")],
    NO_SELECTION: [reasons.NO_SELECTION!, qtr("Check the next candidate pool.", "下轮继续比较候选策略。")],
    CAPITAL_GAP: [qtr("Missing balance snapshot", "缺少决策时的资金快照"), qtr("Check the balance inputs for the next cycle. This wait is excluded from performance reviews.", "下轮需提供当时的余额和保证金。本轮不计入观望表现。")],
    NO_FREE_CAPITAL: [qtr("No available balance", "本轮无可用资金"), qtr("Recheck after the balance changes. This wait is excluded from performance reviews.", "可用资金变化后再判断。本轮不计入观望表现。")],
    POSITION_HELD: [qtr("Keeping the position", "继续持仓"), cycle.reason || qtr("Review the position next cycle.", "下轮继续检查持仓。")],
    DECISION_WAIT: [reasons.DECISION_WAIT!, cycle.reason && !reasons[cycle.reason] ? cycle.reason : qtr("Wait for the next signal.", "等待下一轮信号。")],
    UNKNOWN: [qtr("Insufficient evidence", "判断依据不完整"), qtr("The original record is available below.", "可在下方核对原始记录。")],
  };
  const state = states[kind];
  const counts = Object.entries(cycle.counts ?? {}).filter(([, count]) => count > 0);
  const max = Math.max(1, ...counts.map(([, count]) => count));
  return <>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <p className="text-base font-semibold [overflow-wrap:anywhere]">{state?.[0] ?? reasons[cycle.reason ?? ""] ?? formatQuantState(cycle.status)}</p>
      <p className={meta + " tabular-nums"}>{[cycle.symbol, cycle.source, timing(cycle.available_at)].filter(Boolean).join(" · ")}</p>
    </div>
    {state && <p className="mt-1 text-sm leading-6 text-ink-secondary [overflow-wrap:anywhere]">{state[1]}</p>}
    <details className="mt-3 border-t border-hairline text-xs leading-5">
      <summary className="cursor-pointer py-3 font-medium text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus">
        {qtr("Candidates, evidence and memory", "候选、依据与记忆")}
      </summary>
    {counts.length > 0 && <div className="my-3 space-y-2">
      {counts.map(([key, count]) => <div key={key} className="grid grid-cols-[minmax(6rem,auto)_1fr_2rem] items-center gap-3 text-xs">
        <span>{labels[key] ?? key}</span>
        <div aria-hidden="true" className="h-1.5 rounded bg-inset">
          <div className={"h-full rounded " + (key === "READY" ? "bg-success" : "bg-accent")} style={{ width: count * 100 / max + "%" }} />
        </div><span className="text-end font-medium tabular-nums">{count}</span>
      </div>)}
      <p className={meta}>{qtr("A candidate can have more than one reason.", "按候选计数，同一个候选可能有多个原因。")}</p>
    </div>}
    {refresh && <div className="my-2 rounded-lg bg-inset px-3 py-2 text-sm">
      <p className={meta}>{qtr("Later pool refresh", "后续候选池刷新")} · {timing(refresh.available_at)}</p>
      <p className="mt-1 font-medium tabular-nums">{refresh.counts.READY ?? 0} / {refresh.total} {qtr("meet entry conditions", "个候选满足条件")}
        {refresh.counts.DATA_GAP ? qtr(`, ${refresh.counts.DATA_GAP} missing data`, `，${refresh.counts.DATA_GAP} 个仍缺数据`) : qtr(", data complete", "，数据已齐")}</p>
      {refresh.arrived.length > 0 && <p className={meta}>{qtr(`${refresh.arrived.length} factors arrived after the decision.`, `${refresh.arrived.length} 项因子在本轮判断后到达。`)}</p>}
    </div>}
      <div className="space-y-2 [overflow-wrap:anywhere]">
        {cycle.reason && !reasons[cycle.reason] && cycle.reason !== state?.[1] && <p>{cycle.reason}</p>}
        {cycle.missing.map((item) => <p key={item}>{item.replace("MISSING_REQUIRED_FACTOR", qtr("Missing at decision time", "判断时缺失"))}</p>)}
        {!!refresh?.arrived.length && <p>{qtr("Arrived later", "后续补齐")} · {refresh.arrived.join(", ")}</p>}
        {cycle.memory_usage?.map((entry) => <div key={entry.role + entry.memory_id}>
          <strong>{usage[entry.use] ?? entry.use} · {entry.role === "analysis" ? qtr("Analysis", "分析") : qtr("Decision", "决策")}</strong>
          <p>{entry.affected} {entry.reason}</p><p className={meta}>{entry.memory_id} · {entry.content_hash?.slice(0, 12) ?? "—"}</p>
        </div>)}
        {!cycle.memory_usage?.length && <p>{qtr("No memory use recorded.", "本轮没有可追溯的记忆引用。")}</p>}
        {cycle.pool_hash && <p className={meta}>{qtr("Pool", "候选池")} · {cycle.pool_hash}</p>}
      </div>
    </details>
    {!!(refresh ? refresh.counts.DATA_GAP : cycle.counts?.DATA_GAP) && <a className={action} href={quantHref("collection", account, market)}>{qtr("Check data", "检查行情数据")} <ArrowRight size={14} aria-hidden /></a>}
  </>;
}

export function ResearchOverview({ account, revision, open, market }: {
  account: QuantAccount; revision: number; open: OpenTab; market: QuantMarketType;
}) {
  const [filter, setFilter] = useState("all");
  const query = useQuantQuery<Overview>("/api/quant/strategy/research-jobs?account_id=" + account.id
    + "&limit=20&summary=true&overview=true", revision, ITEMS, 30_000);
  if (!query?.data) return <p role={query?.error ? "alert" : "status"} className={meta}>{query?.error ?? t("factor.loading")}</p>;
  const { items, lab } = query.data;
  const { cycle, observation, schedule, execution } = lab;
  const active = items.find(isActive);
  const top = active ?? items[0];
  const filtered = items.filter((job) => filter === "all" || (filter === "active" ? isActive(job) : job.state === filter));
  const hint = !top ? qtr("Choose a topic and confirm the data window to begin.", "先选研究方向，确认数据窗口和成本，再开始第一轮研究。")
    : active ? qtr("This run is in progress. Follow its latest steps here.", "当前任务正在处理，可查看最新进度，无需重复发起。")
    : top.state === "FAILED" ? top.resumable
      ? qtr("Resume from saved work with the remaining budget.", "可从保存的进度继续，沿用剩余预算。")
      : qtr("Review the failed step and the original inputs.", "先查看失败步骤和原始输入，本次失败不代表策略无效。")
    : top.state === "CANCELLED" ? qtr("This task stopped. Its records are still available.", "任务已停止，仍可查看已完成的步骤。")
    : isIndependent(top) ? qtr("Review independent results and execution costs.", "已有独立样本外证据，可查看结论和成本。")
    : top.qualified_count === 0 ? qtr("Keep the negative result and revise the hypothesis.", "本次没有合格候选，保留结果，调整假设后再研究。")
    : qtr("Review costs, sample boundaries and independent evidence.", "查看成本和样本范围，确认是否还需独立验证。");
  return <div className="min-h-0 flex-1 overflow-auto pb-4 text-ink">
    {query.error && <p role="alert" className="mb-3 text-sm text-danger">{qtr("Last known data", "以下为上次读取的数据")} · {query.error}</p>}
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.8fr)_minmax(18rem,1fr)]">
      <div className="grid min-w-0 gap-4">
        <section className={panel}>
          <h2 className={meta + " mb-2"}>{qtr("Latest decision", "最近一次判断")}</h2>
          {cycle ? <CycleEvidence cycle={cycle} market={market} account={account.id} /> : <p className={meta}>{qtr("No decisions recorded in this account.", "此账户暂无判断记录。")}</p>}
          {!!lab.missing_receipts?.length && <details className="mt-3 text-sm text-ink-secondary">
            <summary className="cursor-pointer text-ink">
              {qtr("Entry proposals missing a cycle receipt in 24 hours", "近 24 小时缺少周期回执的入场提议")} · {lab.missing_receipts.length}
            </summary>
            <p className="mt-2">{qtr("Check the execution log. These proposals are excluded from decision scoring.", "请核对执行记录。这些提议的结果尚未确认，已排除在判断质量评价之外。")}</p>
            <p className={meta}>{lab.missing_receipts.map(timing).join(" · ")}</p>
          </details>}
        </section>
        <section className={panel}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={meta}>{active ? qtr("In progress", "当前研究") : qtr("Latest result", "最近一次研究")}</span>
            {top && <span className="text-xs font-medium text-accent-text">{jobStatus(top)}</span>}
          </div>
          <h2 className="mt-2 text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">{top ? jobName(top) : qtr("Start a study", "开始第一轮研究")}</h2>
          <p className="mt-2 text-sm leading-6 text-ink-secondary">{hint}</p>
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1">
            <button type="button" className="qx-pill-active inline-flex min-h-10 items-center gap-2 rounded-lg border px-4 text-sm font-medium" onClick={() => open(top ? "history" : "autonomous", top?.id)}>
              {!top ? qtr("Get started", "选择研究任务") : active ? qtr("Track progress", "查看进度") : qtr("View result", "查看研究结果")} <ArrowRight size={15} aria-hidden />
            </button>
            {schedule && <button className={action} type="button" onClick={() => open("history")}>
              <Clock3 size={14} aria-hidden />
              {schedule.enabled ? schedule.next_run_at ? qtr("Next", "下次计划") + " " + timing(schedule.next_run_at) : qtr("Schedule on", "计划已开启") : qtr("Schedule paused", "计划已暂停")}
            </button>}
          </div>
        </section>
        <section className={panel}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">{qtr("Recent studies", "近期研究")} <span className={meta}>{items.length}</span></h2>
            <label className="flex items-center gap-1 text-xs text-ink-secondary">
              <ListFilter size={16} aria-hidden />
              <select className="min-h-9 rounded-lg border border-hairline bg-card px-2 text-sm text-ink" aria-label={qtr("Filter by state", "按任务状态筛选")} value={filter} onChange={(event) => setFilter(event.currentTarget.value)}>
                <option value="all">{qtr("All", "全部状态")}</option><option value="active">{qtr("In progress", "进行中")}</option>
                <option value="COMPLETED">{qtr("Completed", "已完成")}</option><option value="FAILED">{qtr("Failed", "执行失败")}</option>
                <option value="CANCELLED">{qtr("Stopped", "已停止")}</option>
              </select>
            </label>
          </div>
          <ul className="mt-2 divide-y divide-hairline">
            {filtered.slice(0, 8).map((job) => <li key={job.id}>
              <button type="button" className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-lg px-1 py-3 text-start hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus" onClick={() => open("history", job.id)}>
                <span className="min-w-0">
                  <strong className="block truncate text-sm font-medium">{jobName(job)}</strong>
                  <span className={meta}>{[timing(job.created_at), job.research_mode === "AI_PYTHON" ? "Python" : null,
                    isIndependent(job) ? qtr("Independent test", "独立样本外验证") : job.independence?.selection_consumed ? qtr("Used in selection", "已用于筛选") : null,
                    job.training_costs === "EXCLUDED" ? qtr("Costs excluded", "未计成本") : null,
                    job.question ? qtr("From reflection", "来自复盘") : null].filter(Boolean).join(" · ")}</span>
                </span>
                <span className={"flex max-w-36 items-center gap-1 text-end text-xs [overflow-wrap:anywhere] " + (job.state === "FAILED" ? "text-danger" : isActive(job) ? "text-accent-text" : "text-ink-secondary")}>
                  {jobStatus(job)} <ChevronRight className="shrink-0" size={14} aria-hidden />
                </span>
              </button>
            </li>)}
          </ul>
          {!filtered.length && <p className="py-6 text-sm text-ink-secondary">{qtr("No recent runs for this filter.", "近期没有符合条件的任务。")}</p>}
          <button type="button" className={action} onClick={() => open("history")}>{qtr("Research history", "全部研究记录")} <ArrowRight size={14} aria-hidden /></button>
        </section>
      </div>
      <div className="grid min-w-0 gap-4">
        {execution && <section className={panel}>
          <details className="text-sm">
            <summary className="cursor-pointer py-1">{qtr("Latest execution receipt", "最近的执行回执")} · {formatQuantState(execution.state)}</summary>
            <p className={meta}>{[execution.source, execution.symbol, timing(execution.updated_at), execution.receipt_status].filter(Boolean).join(" · ")}</p>
            <p className="my-1">{execution.realized_net_pnl != null && execution.unit
              ? qtr("Settled net result", "已结算净额") + " · " + execution.realized_net_pnl + " " + execution.unit
              : qtr("Net result not confirmed", "净额待核对")}</p>
            <p className={meta}>{qtr("Fees", "费用")} · {execution.fees ?? "—"}　{qtr("Slippage", "滑点")} · {execution.slippage ?? "—"}　{qtr("Funding", "资金费")} · {execution.funding ?? "—"}</p>
          </details>
        </section>}
        <section className={panel}>
          <h2 className="mb-3 text-base font-semibold">{qtr("Latest reflection", "最近一次复盘")}</h2>
          {observation ? <div className="space-y-2 text-sm leading-6 [overflow-wrap:anywhere]">
            <p className={meta}>{observation.symbol} · {timing(observation.available_at)}
              {(observation.windows ?? 0) > 1 && " · " + observation.windows + qtr(" related observations", " 次相似观察")}</p>
            <p className="line-clamp-4">{observation.lesson}</p>
            {observation.question && <details>
              <summary className="cursor-pointer py-1 text-sm font-medium">{qtr("Research question", "待验证的问题")}</summary>
              <p className="text-ink-secondary">{observation.question}</p>
              {observation.job_id ? <button type="button" className={action} onClick={() => open("history", observation.job_id)}>
                {qtr("Linked study", "关联研究")} · {formatQuantState(observation.job_state)} <ChevronRight size={14} aria-hidden />
              </button> : <p className={meta}>{schedule && !schedule.enabled ? qtr("Research schedule paused", "研究计划已暂停") : qtr("No linked study yet", "暂无匹配的研究任务")}</p>}
            </details>}
          </div> : <p className={meta}>{qtr("No completed reflections yet.", "暂无已完成的复盘。")}</p>}
          <button type="button" className={action} onClick={() => open("history", undefined, true)}>{qtr("Research memory", "查看研究记忆")} <ArrowRight size={14} aria-hidden /></button>
        </section>
        <nav aria-label={qtr("Research inputs", "研究资料")} className="flex flex-wrap gap-x-3">
          <a className={action} href={quantHref("factors", account.id, market)}>{qtr("Factors", "因子库")}</a>
          <a className={action} href={quantHref("macro", account.id, market)}>{qtr("Macro", "宏观情报")}</a>
          <button type="button" className={action} onClick={() => open("config")}>{qtr("Research settings", "研究配置")}</button>
        </nav>
      </div>
    </div>
  </div>;
}
