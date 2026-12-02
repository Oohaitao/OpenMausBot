import { QUANT_SOURCES } from "../../shared/quant-market.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const QUANT_WORKBENCH_TOOL = "quant_workbench";
export const QUANT_WORKBENCH_ACTIONS = ["status", "accounts", "trader", "portfolio", "positions", "risk", "attribution",
  "strategy_versions", "strategy_evidence", "match_preview", "entry_pool", "plan_evidence", "order_review", "research_jobs", "research_job", "research_links", "research_submit", "research_cancel",
  "backtest_submit", "factor_freeze", "factor_materialize", "factor_recompute"] as const;

export const QUANT_WORKBENCH_TOOL_DEFINITION = {
  name: QUANT_WORKBENCH_TOOL,
  description: "Read the authorized quant workspace and its saved records. Start with accounts to resolve the trader ID. "
    + "Strategy evidence includes formal seats, active versions, matching reasons, approvals and admission. Match preview scores the formal pool for the supplied market source and symbol. "
    + "Entry pool reads formal ready opportunities for the specified SHADOW/LIVE account mode. Plan evidence reads durable plans and execution journals; order_review reads actual venue evidence for a journal id. These actions do not submit orders. "
    + "Research job reads progress and results, including backtest costs and the recorded validation window. Research links lists jobs filed from this task. "
    + "The research role can submit and cancel jobs. For submissions use one request_id per intent and reuse it on retry. "
    + "Set account_id inside request for submissions. Pass strategy_version_id for backtest_submit. "
    + "The research role can use factor_freeze with account_id, source, symbol, period, bar_end, requirements and request_id to preserve a closed-bar factor snapshot. "
    + "The research role can use factor_materialize with source, symbol, period, names, start and end to materialize closed historical factors; factor_recompute with source, symbol, period and name refreshes factor effectiveness.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: [...QUANT_WORKBENCH_ACTIONS] },
      account_id: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
      symbol: { type: "string", maxLength: 48 },
      source: { type: "string", enum: [...QUANT_SOURCES] },
      id: { type: "string", format: "uuid", description: "Execution journal ID for order_review." },
      execution_mode: { type: "string", enum: ["SHADOW","LIVE"] },
      job_id: { type: "string", format: "uuid" },
      request_id: { type: "string", format: "uuid" },
      strategy_version_id: { type: "string", format: "uuid" },
      validate: { type: "boolean", description: "Set only on backtest_submit to persist a formal validation for a draft." },
      period: { type: "string", enum: ["3m", "5m", "15m", "1h", "4h", "1d"] },
      names: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: 100 } },
      name: { type: "string", minLength: 1, maxLength: 80 },
      start: { type: "integer", minimum: 1, description: "Historical window start in Unix seconds." },
      end: { type: "integer", minimum: 1, description: "Historical window end in Unix seconds." },
      bar_end: { type: "integer", minimum: 1, maximum: 2_147_483_647, description: "Closed matching bar end in Unix seconds." },
      requirements: { type: "array", minItems: 1, maxItems: 64, items: {
        type: "object", additionalProperties: false, required: ["name", "period"], properties: {
          name: { type: "string", minLength: 1, maxLength: 80 },
          period: { type: "string", enum: ["1m", "3m", "5m", "15m", "1h", "4h", "1d"] },
        },
      } },
      request: { type: "object", additionalProperties: true, description: "Existing Alpha-X ResearchSubmission fields." },
    },
    required: ["action"],
  },
};

export async function callQuantWorkbenchTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/quant/workbench", {
    method: "POST", body: JSON.stringify(args),
  });
  return ok ? { text: JSON.stringify(body) }
    : { text: String(body.error ?? "Quant workbench is unavailable."), isError: true };
}
