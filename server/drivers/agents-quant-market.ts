import { QUANT_MARKET_TYPES, QUANT_PERIODS, QUANT_SOURCES } from "../../shared/quant-market.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const QUANT_MARKET_TOOL = "quant_market_read";

export const QUANT_MARKET_TOOL_DEFINITION = {
  name: QUANT_MARKET_TOOL,
  description: "Read mainnet market data. For US_EQUITY use instrument_data with registered instrument_id for actual closed minute bars, latest observation, session, book, derivatives metrics and basis; missing fields are unavailable, not zero. Use instruments for the registered products in the selected market, optionally filtered by venue or exact instrument_id. Use symbols for the configured source and stored symbols, candles with source, symbol and period for closed OHLCV, regime with source and symbol for the closed 15m market state, context with source and symbol for multiple periods and observed flow and open interest, intelligence with source/symbol/period and optional comma-separated symbols for the 4-hour flow comparison and stored news, or ticker with source and symbol for a current public exchange quote including 24-hour change, volume, funding and open interest. An optional end_time sets a historical cutoff in Unix seconds. Context cutoff_timestamp is ISO 8601.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["symbols", "candles", "regime", "context", "ticker","intelligence", "instruments", "instrument_data"] },
      market_type: { type: "string", enum: [...QUANT_MARKET_TYPES] },
      minutes: {type:"string",pattern:"^[1-9][0-9]{0,3}$",description:"US_EQUITY minute history window, maximum 1440."},
      instrument_id: { type: "string", maxLength: 512 },
      venue: { type: "string", maxLength: 64 },
      source: { type: "string", enum: [...QUANT_SOURCES] },
      symbol: { type: "string", maxLength: 48 },
      symbols: {type:"string",maxLength:490,description:"Optional comma-separated comparison symbols for intelligence."},
      period: { type: "string", enum: [...QUANT_PERIODS] },
      end_time: { type: "string", pattern: "^[1-9][0-9]{0,11}$", description: "Optional historical cutoff in Unix seconds." },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    required: ["action"],
  },
};

export async function callQuantMarketTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/quant/market", { method: "POST", body: JSON.stringify(args) });
  return ok ? { text: JSON.stringify(body) } : { text: String(body.error ?? "Quant market data is unavailable."), isError: true };
}
