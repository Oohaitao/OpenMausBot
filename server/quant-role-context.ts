import type { QuantMarketType } from "../shared/quant-market.ts";
import type { ProfessionalBindings } from "./professional-task.ts";

type QuantRole = ProfessionalBindings[string]["role"] | "chief";

const roleInstructions: Record<QuantRole, string> = {
  chief: "For quant work, use the authorized account and saved evidence from the quant tools. Identify the existing team members with their bot IDs, delegate specialist work with coordinate_bots directly (use the advertised tool or its normal discovery mechanism, not provider-generated internal file paths), and summarize the returned job, run or version references. A queued job still needs a result. For independent analysis or decision previews, cognition_submit queues a non-executing professional task; use cognition_previews to read the actual result.",
  analysis: "Ground market, factor, matching and position analysis in observed records. Include the source, symbol, time boundary, data gaps and matching reasons that support the conclusion.",
  decision: "Use the account's current position, plan, approved strategy and actual risk constraints when preparing an intent. Identify the strategy version, evidence time and conditions for the intent. The execution engine applies authorization and execution guards.",
  news: "Use published timestamps and original article references for macro and event analysis. Tie impact to specific instruments and time windows, and distinguish an observed event from a forecast or proposed causal relationship.",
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
