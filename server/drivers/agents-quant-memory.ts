import { QUANT_SOURCES } from "../../shared/quant-market.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const QUANT_MEMORY_TOOL = "quant_memory";

export const QUANT_MEMORY_TOOL_DEFINITION = {
  name: QUANT_MEMORY_TOOL,
  description: "Use the bound trader account's memory. Use history with account_id, optional limit (1-8, default 5), offset (default 0), and next_offset for compact paged memory inventory. Use history with account_id and memory_id for one original record. For relevant knowledge use recall, not history; do not scan every page. Original evidence stays stored. Historical SUPPORTED labels alone do not establish LONG_TERM. DISTANT_TERM is a derived synthesis of actual independent evidence, not new validation. Short-term context remains the original task. Recall accepts the complete optional question and reads proof-bearing research evidence by Unix-second cutoffs. Use budget_tokens (1000-9000, default 7000) for bounded evidence; omitted items remain in storage. Combined durable memory target across shared and private recall is 7000 tokens, 9000 for complex research; do not fill each call independently. Use equity_recall with account_id and instrument_id when assigned to US_EQUITY. GBrain handles query chunking; do not shorten to embedding length. Candidate stages a completed research job finding. Outcome_candidate stages a mature shadow outcome lesson. Reflection_candidate stages a lesson from a completed reflection episode. Each uses the corresponding account memory permissions.",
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
      limit: { type: "integer", minimum: 1, maximum: 8, description: "history page size or recall result count, default 5" },
      offset: { type: "integer", minimum: 0, maximum: 2147483647, description: "history only; use returned next_offset" },
      budget_tokens: { type: "integer", minimum: 1000, maximum: 9000, description: "recall/equity_recall only; conservative serialized evidence budget" },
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
