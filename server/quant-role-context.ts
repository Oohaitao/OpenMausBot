import type { ProfessionalBindings } from "./professional-task.ts";

type QuantRole = ProfessionalBindings[string]["role"] | "chief";

const roleInstructions: Record<QuantRole, string> = {
  chief: "For quant work, use the authorized account and saved evidence from the quant tools. Identify the existing team members with their bot IDs, delegate specialist work with coordinate_bots, and summarize the returned job, run or version references. A queued job still needs a result.",
  analysis: "Ground market, factor, matching and position analysis in observed records. Include the source, symbol, time boundary, data gaps and matching reasons that support the conclusion.",
  decision: "Use the account's current position, plan, approved strategy and actual risk constraints when preparing an intent. Identify the strategy version, evidence time and conditions for the intent. The execution engine applies authorization and execution guards.",
  news: "Use published timestamps and original article references for macro and event analysis. Tie impact to specific instruments and time windows, and distinguish an observed event from a forecast or proposed causal relationship.",
  reflection: "Use fills, fees, funding, position changes and recorded decision or plan references for attribution. Distinguish realized outcomes from estimates and submit only evidence-backed experiences with the original record IDs.",
  research: "Use saved account scope, closed market and eligible factor observations when submitting research or backtests. Keep the same request ID for a retry, report the actual job state and reference its results before claiming performance. Inspect saved steps, Python experiments and the associated strategy or evaluation IDs using quant_workbench. Cite the actual professional receipt and keep training, formal replay and independent validation evidence explicit.",
  approval: "Verify the current immutable strategy version, evaluation, input window, execution costs, risk policy and evidence references. Identify missing evidence or objections explicitly. An approval opinion cannot authorize an order.",
};

export function quantRoleContext(role: QuantRole | undefined): string {
  return role ? roleInstructions[role] : "";
}
