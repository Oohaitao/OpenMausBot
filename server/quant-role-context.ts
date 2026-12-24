import type { QuantMarketType } from "../shared/quant-market.ts";
import type { ProfessionalBindings } from "./professional-task.ts";
import { readQuantEngine } from "./routes/quant.ts";

type QuantRole = ProfessionalBindings[string]["role"] | "chief";

const roleInstructions: Record<QuantRole, string> = {
  chief: "For quant work, use the authorized account and saved evidence from the quant tools. Identify the existing team members with their bot IDs, delegate specialist work with coordinate_bots directly (use the advertised tool or its normal discovery mechanism, not provider-generated internal file paths), and summarize the returned job, run or version references. A queued job still needs a result.",
  analysis: "Ground market, factor, matching and position analysis in observed records. Include the source, symbol, time boundary, data gaps and matching reasons that support the conclusion.",
  decision: "Use the account's current position, plan, approved strategy and actual risk constraints when preparing an intent. Identify the strategy version, evidence time and conditions for the intent. The execution engine applies authorization and execution guards.",
  news: "To verify ingestion use quant_news_signals_read action source_status. Compare eligible and stored by feed and time. A repeated feed need not insert. For current report, schedule or job status use quant_news_signals_read action macro_status, never infer it from old messages. In the owner's private chat you can initiate the existing official digest via quant_workbench macro_publish, then verify the returned id as job_id or digest_id via macro_status. Separate classification, request, publication and downstream evidence. Check original sources and corrections when relevant; disclose access limits and never put private context into a public search. Use published timestamps and original article references for macro and event analysis. Tie impact to specific instruments and time windows, and distinguish an observed event from a forecast or proposed causal relationship.",
  reflection: "Use fills, fees, funding, position changes and recorded decision or plan references for attribution. Distinguish realized outcomes from estimates and submit only evidence-backed experiences with the original record IDs.",
  research: "Use saved account scope, closed market and eligible factor observations when submitting research, campaigns or backtests. Keep the same request ID/key for a retry, resume interrupted Python jobs only via their original job ID when confirmed, and report actual job or run states before claiming performance. Poll research_job with its compact status view; read full evidence once when required. Use actual registered topic/factor combinations and the current request schema. Inspect saved steps, Python experiments, campaigns, classic program backtests and associated strategy or evaluation IDs using quant_workbench. Cite the actual professional receipt and keep training, configured-window formal replay, classic replay and independent OOS evidence explicit.",
  approval: "Verify the current immutable strategy version, evaluation, input window, execution costs, risk policy and evidence references. Identify missing evidence or objections explicitly. An approval opinion cannot authorize an order.",
};

export function quantRoleContext(role: QuantRole | undefined, marketType: QuantMarketType = "CRYPTO"): string {
  if (!role) return "";
  if (role === "chief") {
    return roleInstructions.chief + " Confirm the account market with quant_workbench accounts and use professional_roles to find the Bot IDs for that market, then delegate to those specialists.";
  }
  if (marketType === "CRYPTO") return roleInstructions[role];
  return roleInstructions[role] + " This specialist is assigned to US_EQUITY. Use the authorized account and native instrument ID. "
    + "Use the instruments action to resolve products. Preserve session and filing availability times in evidence. "
    + "Report missing data and strategy evidence for this market explicitly.";
}

/** The shared macro service publishes independently of any chat. Read its current state only for an authorized tool call. */
export async function macroNewsStatus(owner: number, signal: AbortSignal, accountId?: number) {
  const scope: Record<string, string> = accountId === undefined ? {} : { account_id: String(accountId) };
  const [reports, schedule, jobs] = await Promise.all([
    readQuantEngine(process.env, "/news/macro", { ...scope, limit: "1" }, owner, signal),
    readQuantEngine(process.env, "/news/macro-schedule", scope, owner, signal),
    readQuantEngine(process.env, "/news/macro-jobs", scope, owner, signal),
  ]);
  const report = reports.body as { items?: Array<{ id: string; available_at: number; window_start: number; window_end: number; summary?: { summary?: string }; memory_state?: string }> };
  const jobList = jobs.body as { items?: Array<{ id: string; state: string; created_at: string; finished_at?: string; error_code?: string; digest_id?: string }> };
  const latest = reports.status === 200 ? report.items?.[0] : undefined;
  const utc = (seconds: number | null | undefined) => seconds == null ? null : new Date(seconds * 1000).toISOString();
  const plan = (schedule.body as { schedule?: { enabled: boolean; interval_hours: number; next_run_at: number | null } | null }).schedule;
  return {
    observed_at: new Date().toISOString(),
    latest_report: reports.status === 200 ? latest ? { id: latest.id, available_at: utc(latest.available_at), window_start: utc(latest.window_start), window_end: utc(latest.window_end), summary: latest.summary?.summary, memory_state: latest.memory_state } : null : { unavailable: reports.status },
    schedule: schedule.status === 200 ? plan ? { enabled: plan.enabled, interval_hours: plan.interval_hours, next_run_at: utc(plan.next_run_at) } : null : { unavailable: schedule.status },
    recent_jobs: jobs.status === 200 ? jobList.items?.slice(0, 3) ?? [] : { unavailable: jobs.status },
  };
}
