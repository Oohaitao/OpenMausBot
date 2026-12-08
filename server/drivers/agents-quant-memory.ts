import { QUANT_SOURCES } from "../../shared/quant-market.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const QUANT_MEMORY_TOOL = "quant_memory";

export const QUANT_MEMORY_TOOL_DEFINITION = {
  name: QUANT_MEMORY_TOOL,
  description: "Use the bound trader account's memory. History reads saved records, GBrain IDs, current evidence-derived memory layers, lifecycle status, reflection episodes and original delivery receipts, and mature shadow outcomes. Historical SUPPORTED labels alone do not establish LONG_TERM. DISTANT_TERM is a derived synthesis of actual independent evidence, not new validation. Short-term context remains the original task. Recall accepts the complete optional question and reads proof-bearing research evidence by Unix-second cutoffs. Use equity_recall with account_id and instrument_id when assigned to US_EQUITY. GBrain handles query chunking; do not shorten to embedding length. Candidate stages a completed research job finding. Outcome_candidate stages a mature shadow outcome lesson. Reflection_candidate stages a lesson from a completed reflection episode. Each uses the corresponding account memory permissions.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["history", "recall", "equity_recall", "candidate", "outcome_candidate", "reflection_candidate"] },
      account_id: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
      instrument_id: { type: "string", maxLength: 512 },
      memory_id: { type: "string", format: "uuid" },
      symbol: { type: "string", pattern: "^[A-Z0-9]{1,20}$" },
      source: { type: "string", enum: [...QUANT_SOURCES] },
      as_of: { type: "integer", minimum: 1 },
      training_cutoff: { type: "integer", minimum: 1 },
      limit: { type: "integer", minimum: 1, maximum: 8 },
      question: { type: "string", description: "Complete optional research question. GBrain handles tokenization and query splitting." },
      job_id: { type: "string", format: "uuid" },
      outcome_id: { type: "string", format: "uuid" },
      episode_id: { type: "string", format: "uuid" },
    },
    required: ["action", "account_id"],
  },
};

export async function callQuantMemoryTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/quant/memory", { method: "POST", body: JSON.stringify(args) });
  if (!ok) return { text: String(body.error ?? "Quant memory is unavailable."), isError: true };
  return { text: JSON.stringify(body) };
}
