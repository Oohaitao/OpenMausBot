import { useRef, useState } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import type { QuantStrategyResearchDetail, QuantStrategyResearchJob, QuantStrategyVersion } from "../../../shared/quant-strategy";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { quantAccountId } from "./location";
import { PythonLaboratory } from "./PythonLaboratory";
import { QuantCampaignPanel } from "./QuantCampaignPanel";
import { ClassicBacktestPanel } from "./ClassicBacktestPanel";

const ACCOUNTS = ["accounts"] as const;
const ITEMS = ["items"] as const;
const DETAILS = ["steps", "experiments", "candidates"] as const;
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

type ResearchSchedule = {
  enabled: boolean;
  revision: number;
  next_run_at: number | null;
  last_job_id: string | null;
  values: {
    status?: string;
    increment_seconds?: number;
    research_topic_count?: number;
    selected_topic_keys?: string[];
    topic_queue?: string[];
    last_completed_job?: { id: string; state: string; conclusion: string | null; error_code: string | null };
  };
};

export function StrategyResearchHistory({ revision }: { revision: number }) {
  const [accountId, setAccountId] = useState(quantAccountId);
  const [jobId, setJobId] = useState("");
  const [localRevision, refresh] = useState(0);
  const [jobAction, setJobAction] = useState("");
  const [sendingJobAction, setSendingJobAction] = useState(false);
  const [showPython, setShowPython] = useState(false);
  const [showCampaigns, setShowCampaigns] = useState(false);
  const [showClassic, setShowClassic] = useState(false);
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts", revision, ACCOUNTS);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const scope = account ? { account_id: String(account.id) } : null;
  const jobs = useQuantQuery<{ items: QuantStrategyResearchJob[] }>(
    scope ? "/api/quant/strategy/research-jobs?" + new URLSearchParams(scope) : null, revision + localRevision, ITEMS, 5_000);
  const scheduleQuery = useQuantQuery<{ items: ResearchSchedule[] }>(
    scope ? "/api/quant/strategy/research-schedule?" + new URLSearchParams(scope) : null, revision + localRevision, ITEMS, 15_000);
  const schedule = scheduleQuery?.data?.items[0];
  const selected = jobs?.data?.items.find((item) => item.id === jobId) ?? jobs?.data?.items[0];
  const detail = useQuantQuery<QuantStrategyResearchDetail>(
    scope && selected ? "/api/quant/strategy/research-job?" + new URLSearchParams({ ...scope, job_id: selected.id }) : null,
    revision + localRevision, DETAILS, 5_000);
  const data = detail?.data;
  const error = accounts?.error ?? jobs?.error ?? detail?.error;
  const format = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "short" });
  const numbers = new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 4 });
  const percent = new Intl.NumberFormat(intlLocale(), { style: "percent", maximumFractionDigits: 3 });
  const date = (value: string) => Number.isFinite(Date.parse(value)) ? format.format(Date.parse(value)) : "—";
  async function updateJob(operation: "cancel" | "resume") {
    if (!account || !selected) return;
    setSendingJobAction(true);
    setJobAction("");
    try {
      const reply = await api<ResearchJobReply>("/api/quant/strategy/research-" + operation, {
        method: "POST", body: JSON.stringify({ account_id: account.id, job_id: selected.id }),
      });
      setJobAction("reason" in reply ? reply.reason : t(operation === "resume" ? "strategy.resumeSent" : "strategy.cancelSent"));
      refresh((value) => value + 1);
    } catch (failure) {
      setJobAction(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSendingJobAction(false);
    }
  }

  return <div className="space-y-3 text-sm">
    <div className="flex flex-wrap gap-3">
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.account")}
        <select className={CONTROL} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => { setAccountId(event.target.value); setJobId(""); }}>
          {!account && <option value="">—</option>}
          {accounts?.data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("strategy.researchJob")}
        <select className={CONTROL + " max-w-full"} value={selected?.id ?? ""} disabled={!selected}
          onChange={(event) => setJobId(event.target.value)}>
          {!selected && <option value="">—</option>}
          {jobs?.data?.items.map((item) => <option key={item.id} value={item.id}>
            {date(item.created_at)} · {item.symbol ?? item.kind} · {item.state}
          </option>)}
        </select>
      </label>
    </div>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {scheduleQuery?.error && <p role="alert" className="text-danger">{scheduleQuery.error}</p>}
    {schedule && <div className="rounded-lg border border-hairline p-3">
      <h4 className="font-medium">{t("strategy.schedule")}</h4>
      <p>{t(schedule.enabled ? "strategy.scheduleEnabled" : "strategy.schedulePaused")}
        {schedule.next_run_at ? " · " + format.format(schedule.next_run_at * 1000) : ""}</p>
      {schedule.values.status && <p translate="no">{schedule.values.status}</p>}
      {!!schedule.values.selected_topic_keys?.length &&
        <p className="break-words text-ink-secondary" translate="no">{schedule.values.selected_topic_keys.join(" · ")}</p>}
      {!!schedule.values.topic_queue?.length &&
        <p className="break-words text-xs text-ink-secondary" translate="no">{t("strategy.scheduleQueue")} · {schedule.values.topic_queue.join(" · ")}</p>}
      {schedule.last_job_id && <button type="button" className="min-h-11 break-all text-start text-ink-secondary underline" translate="no"
        onClick={() => setJobId(schedule.last_job_id!)}>{schedule.last_job_id}</button>}
      {schedule.values.last_completed_job && <p className="break-all text-xs text-ink-secondary" translate="no">
        {t("strategy.scheduleLastCompleted")} · {[schedule.values.last_completed_job.state,
          schedule.values.last_completed_job.conclusion, schedule.values.last_completed_job.error_code].filter(Boolean).join(" · ")}
      </p>}
    </div>}
    {account && scheduleQuery?.data && <ResearchScheduleEditor
      key={account.id + ":" + (schedule?.revision ?? 0)} accountId={account.id} schedule={schedule}
      saved={() => refresh((value) => value + 1)} />}
    {account && <details className="rounded-lg border border-hairline p-3" onToggle={(event) => setShowPython(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("strategy.pythonLab")}</summary>
      {showPython && <PythonLaboratory key={account.id} accountId={account.id} revision={revision + localRevision} />}
    </details>}
    {account && <details className="rounded-lg border border-hairline p-3" onToggle={(event) => setShowCampaigns(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("campaign.title")}</summary>
      {showCampaigns && <QuantCampaignPanel key={account.id} accountId={account.id} onSelectJob={setJobId} />}
    </details>}
    {account && <details className="rounded-lg border border-hairline p-3" onToggle={(event) => setShowClassic(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("classic.title")}</summary>
      {showClassic && <ClassicBacktestPanel key={account.id} accountId={account.id} onSelectJob={setJobId} />}
    </details>}
    {!error && (!accounts || (account && !jobs) || (selected && !detail)) &&
      <p role="status" className="text-ink-secondary">{t("factor.loading")}</p>}
    {!error && accounts?.data?.accounts.length === 0 && <p className="text-ink-secondary">{t("quant.noAccounts")}</p>}
    {!error && jobs?.data?.items.length === 0 && <p className="text-ink-secondary">{t("strategy.noResearchJobs")}</p>}
    {account && <ResearchWindowPreview key={account.id} accountId={account.id} submitted={(id) => {
      setJobId(id);
      refresh((value) => value + 1);
    }} />}
    {selected?.native && (selected.state === "REQUESTED" || selected.state === "RUNNING") &&
      <button type="button" className={CONTROL + " hover:bg-raised"} disabled={sendingJobAction}
        onClick={() => void updateJob("cancel")}>{t("strategy.cancelJob")}</button>}
    {data?.resume?.available && <button type="button" className={CONTROL + " hover:bg-raised"} disabled={sendingJobAction}
      onClick={() => void updateJob("resume")}>{t("strategy.resumeJob")}</button>}
    {jobAction && <p role="status">{jobAction}</p>}
    {data && <>
      <p className="break-words" translate="no">
        {[data.symbol, data.market_source, data.research_mode, data.state, data.phase, data.conclusion, data.error_code].filter(Boolean).join(" · ")}
      </p>
      {data.bot_origin&&<p className="break-all text-xs text-ink-secondary">{t("quant.taskOrigin")} · {data.bot_origin.bot_id} / {data.bot_origin.thread_id}</p>}
      {data.usage && <p className="tabular-nums">
        {t("strategy.chargedTokens")} · {numbers.format(data.usage.budget_tokens_charged)}
        {data.usage.unconfirmed ? " · " + t("quant.unavailable") : ""}
      </p>}
      {data.research_efficiency && <dl className="grid grid-cols-2 gap-2 rounded-lg border border-hairline p-3 tabular-nums sm:grid-cols-3">
        {[
          [intlLocale().startsWith("zh") ? "任务预算" : "Task budget", data.token_budget],
          [intlLocale().startsWith("zh") ? "完成实验" : "Completed experiments", data.research_efficiency.completed_experiments],
          [intlLocale().startsWith("zh") ? "已执行能力" : "Executed capabilities", data.research_efficiency.executed_capabilities],
          [intlLocale().startsWith("zh") ? "每个完成实验 Token" : "Tokens per completed experiment", data.research_efficiency.tokens_per_completed_experiment],
          [intlLocale().startsWith("zh") ? "每个已执行能力 Token" : "Tokens per executed capability", data.research_efficiency.tokens_per_executed_capability],
        ].map(([label,value]) => <div key={String(label)}><dt className="text-xs text-ink-secondary">{label}</dt><dd>{typeof value === "number" ? numbers.format(value) : "—"}</dd></div>)}
        {!data.research_efficiency.usage_confirmed && <p className="col-span-full text-xs text-ink-secondary">{intlLocale().startsWith("zh") ? "用量未完整确认，单位成本暂不可计算。" : "Usage not fully accounted for; unit costs are unavailable."}</p>}
      </dl>}
      {data.dataset_hash && <p className="break-all text-xs text-ink-secondary">
        {t("strategy.frozenDataset")} · {data.dataset_hash}
      </p>}
      {data.classic_backtest && <p className="break-words text-xs text-ink-secondary" translate="no">
        {data.classic_backtest.evidence_kind} · #{data.classic_backtest.run_id} · pnl={numbers.format(data.classic_backtest.total_pnl)} ({numbers.format(data.classic_backtest.total_pnl_percent)}%) · trades={data.classic_backtest.total_trades}
      </p>}
      {data.resume?.reason && <p className="break-all text-xs text-ink-secondary" translate="no">{data.resume.reason}</p>}
      {data.metrics && <dl className="grid grid-cols-2 gap-2 rounded-lg border border-hairline p-3 tabular-nums sm:grid-cols-3">
        {([
          ["strategy.netReturn", percent.format(data.metrics.net_return)],
          ["strategy.netPnL", numbers.format(data.metrics.net_pnl)],
          ["strategy.drawdown", percent.format(data.metrics.max_drawdown)],
          ["strategy.replayTrades", numbers.format(data.metrics.trade_count)],
          ["strategy.replayFees", numbers.format(data.metrics.fees)],
          ["strategy.replayFunding", numbers.format(data.metrics.funding)],
        ] as const).map(([label, value]) => <div key={label}>
          <dt className="text-xs text-ink-secondary">{t(label)}</dt><dd>{value}</dd>
        </div>)}
        {data.funding_status && <div className="col-span-full break-all" translate="no">{data.funding_status}</div>}
        {!!data.gate_reasons?.length && <div className="col-span-full break-all text-danger" translate="no">{data.gate_reasons.join(", ")}</div>}
      </dl>}
      {data.math_evidence && <ResearchEvidence evidence={data.math_evidence} independent={data.out_of_sample === true && data.validation_independence?.independent === true} />}
      {data.research_quality && <details className="rounded-lg border border-hairline p-3">
        <summary className="cursor-pointer">{intlLocale().startsWith("zh") ? "历史实验质量与对照证据" : "Historical comparison evidence"}</summary>
        <p className="text-xs text-ink-secondary tabular-nums">{intlLocale().startsWith("zh") ? "实际实验 / 完成 / 失败" : "Attempted / completed / failed"} · {data.research_quality.attempted} / {data.research_quality.completed} / {data.research_quality.failed}</p>
        <p className="text-xs text-ink-secondary">{intlLocale().startsWith("zh") ? "仅分析已归档实验，未实施多重比较校正，不构成独立样本验证。" : "Archived observations only; no multiple-testing adjustment or independent validation."}</p>
        {data.research_quality.comparable_pairs.length ? <ul className="divide-y divide-hairline text-xs">{data.research_quality.comparable_pairs.map(pair=><li key={pair.left+":"+pair.right} className="py-2 break-words" translate="no">{pair.kind} · {pair.left} / {pair.right} · {pair.change.factor} · {pair.change.period} · n={pair.left_events??"—"}/{pair.right_events??"—"}{pair.observed_net_return_delta!=null && <span className="block text-ink-secondary">{intlLocale().startsWith("zh") ? "历史净收益率差异（后者减前者）" : "Observed net-return difference (right minus left)"} · {percent.format(pair.observed_net_return_delta)}</span>}</li>)}</ul> : <p className="text-xs text-ink-secondary">{intlLocale().startsWith("zh") ? "未发现满足单变量对照条件的归档实验。" : "No comparable single-variable pairs in the archive."}</p>}
      </details>}
      {data.validation_independence && <details className="rounded-lg border border-hairline p-3">
        <summary className="cursor-pointer">{t("strategy.validationExposure")}</summary>
        {data.validation_independence.independent === false && <p className="text-xs text-ink-secondary">{t("strategy.replayNotOos")}</p>}
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(data.validation_independence, null, 2)}</pre>
      </details>}
      {data.steps.length > 0 && <details className="rounded-lg border border-hairline p-3">
        <summary className="cursor-pointer">{t("strategy.researchSteps")}</summary>
        <ol className="divide-y divide-hairline">
          {data.steps.map((item) => <li key={item.id} className="break-all py-2" translate="no">
            {[item.seq, item.step_type, item.status, item.error_code, item.task_id, item.selected_model,
              item.experiment_id, item.charged_tokens].filter((part) => part != null).join(" · ")}
          </li>)}
        </ol>
      </details>}
      {data.experiments.length > 0 && <details className="rounded-lg border border-hairline p-3">
        <summary className="cursor-pointer">{t("strategy.researchExperiments")}</summary>
        <ul className="divide-y divide-hairline">
          {data.experiments.map((item) => <li key={item.id} className="break-all py-2" translate="no">
            {[item.id, item.state, item.strategy_version_id, item.error_code].filter(Boolean).join(" · ")}
            <p className="text-xs text-ink-secondary">{[item.execution_level,item.source_mode,item.capability_version,item.source_execution?.engine,
              item.source_execution?.difficulty,item.source_execution?.actual_model ?? item.source_execution?.selected_model,item.source_execution?.effort,
              item.source_execution?.charged_tokens != null ? item.source_execution.charged_tokens + " tokens" : null,
              item.source_execution?.usage_accounting].filter(Boolean).join(" · ")}</p>
            {(item.source_experiment_id || item.parent_experiment_id) && <p className="text-xs text-ink-secondary">{t("execution.sourceVersion")} · {item.source_experiment_id ?? item.parent_experiment_id}</p>}

          </li>)}
        </ul>
      </details>}
      {data.review_research && <details className="rounded-lg border border-hairline p-3" open>
        <summary className="cursor-pointer">{t("strategy.reviewFollowup")} · {data.review_research.state}</summary>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(data.review_research,null,2)}</pre>
      </details>}
      {data.revision_parent_job_id && <p className="break-all text-xs text-ink-secondary">{t("strategy.reviewParentJob")} · {data.revision_parent_job_id}</p>}
      {data.candidates.length > 0 && <details className="rounded-lg border border-hairline p-3">
        <summary className="cursor-pointer">{t("strategy.researchCandidates")}</summary>
        <ul className="divide-y divide-hairline">
          {data.candidates.map((item, index) => <li key={index} className="break-all py-2" translate="no">
            {[item.strategy_version_id, item.evaluation_id, item.status ?? item.state].filter(Boolean).join(" · ") || "—"}
            {item.math_evidence && <ResearchEvidence evidence={item.math_evidence} independent={false} />}
          </li>)}
        </ul>
      </details>}
    </>}
  </div>;
}

function ResearchScheduleEditor({ accountId, schedule, saved }: {
  accountId: number; schedule?: ResearchSchedule; saved: () => void;
}) {
  const [enabled, setEnabled] = useState(schedule?.enabled ?? false);
  const [interval, setInterval] = useState((schedule?.values.increment_seconds ?? 86400) / 3600);
  const [topics, setTopics] = useState(schedule?.values.research_topic_count ?? 1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setBusy(true);
    setError("");
    try {
      await api<{ items: ResearchSchedule[] }>("/api/quant/strategy/research-schedule", {
        method: "POST", body: JSON.stringify({ account_id: accountId, expected_revision: schedule?.revision ?? 0,
          enabled, interval_hours: interval, research_topic_count: topics }),
      });
      saved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }
  return <form className="space-y-3 rounded-lg border border-hairline p-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <h4 className="font-medium">{t("strategy.scheduleEdit")}</h4>
    <p className="text-xs text-ink-secondary">{t("strategy.schedulePreset")}</p>
    <div className="flex flex-wrap items-end gap-3">
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.scheduleInterval")}
        <input className={CONTROL + " w-28"} type="number" min={1} max={168} required value={interval}
          disabled={busy} onChange={(event) => setInterval(Number(event.target.value))} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.scheduleTopics")}
        <input className={CONTROL + " w-24"} type="number" min={1} max={8} required value={topics}
          disabled={busy} onChange={(event) => setTopics(Number(event.target.value))} />
      </label>
      <label className="flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={enabled} disabled={busy} onChange={(event) => setEnabled(event.target.checked)} />
        {t("strategy.scheduleEnabled")}
      </label>
      <button className={CONTROL + " hover:bg-raised disabled:opacity-60"} type="submit" disabled={busy}>
        {t(busy ? "strategy.saving" : "strategy.save")}
      </button>
    </div>
    {error && <p role="alert" className="text-danger">{error}</p>}
  </form>;
}

type WindowReply = { state: "UNAVAILABLE"; reason: string } | { state: "AVAILABLE"; window: {
  market_source: string;
  symbol: string;
  resolved_start: number;
  resolved_end_exclusive: number;
  data_lag_seconds: number;
  missing_ranges: Array<[number, number]>;
} };

type ResearchJobReply = { job_id: string; state: string } | { state: "UNAVAILABLE"; reason: string };

function ResearchWindowPreview({ accountId, submitted }: { accountId: number; submitted: (id: string) => void }) {
  const [intent, setIntent] = useState("");
  const [busy, setBusy] = useState(false);
  const [window, setWindow] = useState<Extract<WindowReply, { state: "AVAILABLE" }>["window"]>();
  const [error, setError] = useState("");
  const [version, setVersion] = useState("");
  const [jobState, setJobState] = useState("");
  const request = useRef<{ signature: string; id: string } | undefined>(undefined);
  const versions = useQuantQuery<{ items: QuantStrategyVersion[] }>("/api/quant/strategy/versions?limit=100", 0, ITEMS);
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "medium" });
  const time = (value: number) => dates.format(value * 1000);
  const chosenVersion = versions?.data?.items.find((item) => item.id === version);
  async function preview(operation: "preview" | "replay" | "validate" | "research") {
    setError("");
    setWindow(undefined);
    setJobState("");
    let values: unknown;
    try { values = JSON.parse(intent); } catch { setError(t("strategy.invalidJson")); return; }
    if (!values || Array.isArray(values) || typeof values !== "object") {
      setError(t("strategy.invalidJson"));
      return;
    }
    setBusy(true);
    try {
      const input = { ...values, account_id: accountId };
      if (operation !== "preview") {
        const replay = operation === "replay" || operation === "validate";
        const signature = JSON.stringify({ operation, version: replay ? version : undefined, input });
        const previous = request.current;
        const attempt = previous?.signature === signature ? previous : { signature, id: crypto.randomUUID() };
        request.current = attempt;
        const reply = await api<ResearchJobReply>(replay ? "/api/quant/strategy/backtest" : "/api/quant/strategy/research-submit", {
          method: "POST", body: JSON.stringify({ request: input,
            ...(replay ? { strategy_version_id: version, validate: operation === "validate" } : {}),
            request_id: attempt.id }),
          timeoutMs: 40_000,
        });
        if ("reason" in reply) setError(reply.reason);
        else {
          setJobState(reply.state);
          submitted(reply.job_id);
        }
        return;
      }
      const reply = await api<WindowReply>("/api/quant/strategy/research-window-preview", {
        method: "POST", body: JSON.stringify(input),
      });
      if (reply.state === "UNAVAILABLE") {
        setError(reply.reason);
      } else {
        setWindow(reply.window);
      }
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }
  return <details className="space-y-2 rounded-lg border border-hairline p-3">
    <summary className="cursor-pointer font-medium">{t("strategy.researchWindow")}</summary>
    <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void preview("preview"); }}>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.researchIntent")}
        <textarea name="intent" rows={6} spellCheck={false} autoComplete="off" value={intent} disabled={busy}
          onChange={(event) => { setIntent(event.target.value); setWindow(undefined); }}
          className="rounded-lg border border-hairline bg-card p-3 font-mono text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus" />
      </label>
      <button type="submit" className={CONTROL + " hover:bg-raised disabled:opacity-60"} disabled={busy || !intent.trim()}>
        {t(busy ? "strategy.previewing" : "strategy.previewWindow")}
      </button>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.replayVersion")}
        <select className={CONTROL} value={version} disabled={busy} onChange={(event) => setVersion(event.target.value)}>
          <option value="">—</option>
          {versions?.data?.items.map((item) => <option key={item.id} value={item.id}>{item.definition.name} · {item.version}</option>)}
        </select>
      </label>
      <button type="button" className={CONTROL + " hover:bg-raised disabled:opacity-60"} disabled={busy || !version || !intent.trim()}
        onClick={() => void preview("replay")}>{t("strategy.submitReplay")}</button>
      {chosenVersion && ["DRAFT", "BACKTESTED"].includes(chosenVersion.state) &&
        <button type="button" className={CONTROL + " hover:bg-raised disabled:opacity-60"} disabled={busy || !intent.trim()}
          onClick={() => void preview("validate")}>{t("strategy.submitValidation")}</button>}
      <button type="button" className={CONTROL + " hover:bg-raised disabled:opacity-60"} disabled={busy || !intent.trim()}
        onClick={() => void preview("research")}>{t("strategy.submitResearch")}</button>
      {jobState && <p role="status" translate="no">{jobState}</p>}
      {error && <p role="alert" className="break-words text-danger">{error}</p>}
      {window && <div className="space-y-2" role="status">
        <p><span translate="no">{window.market_source} · {window.symbol}</span>{" · "}
          {time(window.resolved_start)} – {time(window.resolved_end_exclusive)}</p>
        <p>{t("strategy.windowCoverage", { count: window.missing_ranges.length, lag: window.data_lag_seconds })}</p>
        {window.missing_ranges.length > 0 && <ul className="max-h-40 overflow-auto">
          {window.missing_ranges.slice(0, 20).map(([start, end]) => <li key={start}>{time(start)} – {time(end)}</li>)}
        </ul>}
      </div>}
    </form>
  </details>;
}

function ResearchEvidence({ evidence: e, independent }: {
  evidence: NonNullable<QuantStrategyResearchDetail["math_evidence"]>; independent: boolean;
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
      {zh ? "研究证据" : "Research evidence"} · {status}{reason && ` · ${reasons[reason] ?? reason}`}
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
