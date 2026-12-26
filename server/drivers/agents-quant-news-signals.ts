import { QUANT_SOURCES } from "../../shared/quant-market.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const QUANT_NEWS_SIGNAL_TOOL = "quant_news_signals_read";

export const QUANT_NEWS_SIGNAL_TOOL_DEFINITION = {
  name: QUANT_NEWS_SIGNAL_TOOL,
  description: "Use official_releases with query to search public Fed, BLS and ECB releases locally. Keep sources, corrections and visibility times. Use source_status to compare per-feed fetch, unique eligible articles, stored originals and inserts. Zero new rows alone is not a failure. Use macro_status for the latest published report, next scheduled run and recent jobs (宏观报告、下次调度). Supply job_id or digest_id to check a specific publication independently of the latest report. Read published news, account-scoped macro evidence, hourly news and market activity, signal definitions, current conditions or persisted trigger history. Use equity_events with account_id, instrument_id, start and end for point-in-time US equity disclosures and shared macro facts. Cannot change rules or trigger trades.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["official_releases", "equity_events", "articles", "macro", "macro_status", "source_status", "market_context", "catalog", "states", "history"] },
      query: {type:"string",maxLength:250},
      offset: {type:"integer",minimum:0},
      job_id: { type: "string", format: "uuid" },
      digest_id: { type: "string", format: "uuid" },
      instrument_id: { type: "string", maxLength: 512 },
      start: { type: "integer", minimum: 1 },
      end: { type: "integer", minimum: 1 },
      as_of: { type: "integer", minimum: 1 },
      source: { type: "string", enum: [...QUANT_SOURCES], description: "Market venue for market_context, states and history." },
      symbol: { type: "string", maxLength: 20 },
      account_id: { type: "integer", minimum: 1, maximum: 2147483647, description: "Required for macro evidence." },
      hours: { type: "integer", minimum: 1, maximum: 168 },
      limit: { type: "integer", minimum: 1, maximum: 20 },
    },
    required: ["action"],
  },
};

export async function callQuantNewsSignalTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/quant/news-signals", {
    method: "POST", body: JSON.stringify(args),
  });
  return ok ? { text: JSON.stringify(body) } : { text: String(body.error ?? "Quant news and signals are unavailable."), isError: true };
}
