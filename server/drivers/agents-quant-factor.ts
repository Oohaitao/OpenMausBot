import { FACTOR_FORWARD_PERIODS } from "../../shared/quant-factors.ts";
import { QUANT_PERIODS, QUANT_SOURCES } from "../../shared/quant-market.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const QUANT_FACTOR_TOOL = "quant_factor_read";

export const QUANT_FACTOR_TOOL_DEFINITION = {
  name: QUANT_FACTOR_TOOL,
  description: "Read stored quant factor definitions, observations, effectiveness, and immutable snapshots, or preview an expression against closed candles. Use catalog (optional name) for definitions and versions, history with source/symbol/period/name and optional start/end Unix seconds or end_time; range returns up to 120 observations with truncated flag (default 30 without range), use symbols from quant_market_read rather than exchange display tickers, effectiveness with the same inputs and forward_period, overview with source/symbol/period/forward_period, windows with source/symbol/period/name, status for real computation status, preview with source/symbol/period/expression, news with name, or snapshots with source/symbol/period/account_id. Account-scoped access uses the current person's existing account binding. Use equity_catalog for US_EQUITY definitions and equity_evidence with account_id, instrument_id, names, start and end for point-in-time evidence. Cutoffs are Unix seconds.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["equity_catalog", "equity_evidence", "catalog", "history", "effectiveness", "preview", "news", "snapshots","overview","windows","status"] },
      instrument_id: { type: "string", maxLength: 512 },
      reference_instrument_id: { type: "string", maxLength: 512 },
      benchmark_instrument_id: { type: "string", maxLength: 512 },
      roster_id: { type: "string", format: "uuid" },
      crypto_reference_source: { type: "string", enum: [...QUANT_SOURCES] },
      crypto_reference_symbol: { type: "string", maxLength: 20 },
      start: { type: "integer", minimum: 1, description: "history or equity_evidence start in Unix seconds; history requires an end." },
      end: { type: "integer", minimum: 1, description: "history or equity_evidence end in Unix seconds." },
      limit: { type: "integer", minimum: 1, maximum: 120, description: "history only; maximum returned observations." },
      names: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 50 },
      source: { type: "string", enum: [...QUANT_SOURCES] },
      symbol: { type: "string", maxLength: 48 },
      period: { type: "string", enum: [...QUANT_PERIODS] },
      name: { type: "string", maxLength: 100 },
      forward_period: { type: "string", enum: [...FACTOR_FORWARD_PERIODS] },
      expression: { type: "string", minLength: 1, maxLength: 500 },
      account_id: { type: "string", pattern: "^[1-9][0-9]{0,9}$" },
      end_time: { type: "string", pattern: "^[1-9][0-9]{0,11}$" },
    },
    required: ["action"],
  },
};

export async function callQuantFactorTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/quant/factor", { method: "POST", body: JSON.stringify(args) });
  if (!ok || body.success === false) {
    return { text: String(body.error ?? "Quant factor data is unavailable."), isError: true };
  }
  return { text: JSON.stringify(body) };
}
