import { QUANT_SOURCES } from "../../shared/quant-market.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const QUANT_MEMORY_TOOL = "quant_memory";

export const QUANT_MEMORY_TOOL_DEFINITION = {
  name: QUANT_MEMORY_TOOL,
  description: "Bound account memory. history: account_id, limit 1-8 (default 5), offset/next_offset or memory_id for one original record. recall: account_id,symbol,source,as_of,training_cutoff, optional question,limit,budget_tokens (1000-9000). equity_recall uses instrument_id instead of symbol/source. Shared/private semantic recall has one task-episode budget: default 7000, complex 9000; reuse hits. SHORT_TERM stays in task; historical SUPPORTED alone is not LONG_TERM; DISTANT_TERM requires independent evidence. candidate: job_id; outcome_candidate: outcome_id; reflection_candidate: episode_id. Each stages existing evidence using account permissions. Unix seconds; do not scan every page or shorten questions for embeddings.",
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
