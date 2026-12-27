import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const NAUTILUS_SIM_TOOL = "nautilus_sim";

export const NAUTILUS_SIM_TOOL_DEFINITION = {
  name: NAUTILUS_SIM_TOOL,
  description:
    "Investment Department paper-trading simulator and historical backtester (NautilusTrader v2 sandbox, 5x-10x leverage, zero live capital). Read/research actions (health, state, fills, catalog_sync, backtest) are available to Investment Department members. Write actions (order, cancel) are restricted to the Investment Department Chief and require explicit stop_price on open/increase orders. Use reduce_only for exits. Verify fills and protection. Never count simulation as live.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: ["health", "state", "fills", "order", "cancel", "catalog_sync", "backtest"],
      },
      symbol: { type: "string", maxLength: 64, description: "Default BTCUSDT-PERP.BINANCE" },
      limit: { type: "integer", minimum: 1, maximum: 500 },
      client_order_id: { type: "string", minLength: 3, maxLength: 64 },
      side: { type: "string", enum: ["BUY", "SELL"] },
      order_type: { type: "string", enum: ["MARKET", "LIMIT"] },
      quantity: { type: "string", maxLength: 32, description: "Decimal string quantity" },
      price: { type: "string", maxLength: 32, description: "Limit order price as decimal string" },
      stop_price: { type: "string", maxLength: 32, description: "Required stop-loss price on open/increase" },
      take_profit_price: { type: "string", maxLength: 32 },
      leverage: { type: "number", minimum: 5, maximum: 10, description: "Sandbox requires 5.0-10.0 (default 5.0)" },
      reduce_only: { type: "boolean" },
      thesis_ref: { type: "string", maxLength: 256 },
      thesis_fact_id: { type: "string", maxLength: 128 },
      start_utc: { type: "string", maxLength: 64 },
      end_utc: { type: "string", maxLength: 64 },
      days: { type: "integer", minimum: 1, maximum: 90 },
      initial_usdt: { type: "number", exclusiveMinimum: 0 },
      strategy_name: {
        type: "string",
        description: "Engine templates include ema_cross_atr_stop, breakout_volume_stop and mean_reversion_band. Use program for custom historical studies.",
      },
      params: { type: "object" },
      research_window: { type: "string" },
      holdout_window: { type: "string" },
      window_label: { type: "string", enum: ["research_window", "holdout_window"] },
    },
    required: ["action"],
  },
};

export async function callNautilusSimTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/nautilus-sim", {
    method: "POST",
    body: JSON.stringify(args),
  });
  return ok
    ? { text: JSON.stringify(body) }
    : { text: String(body.error ?? body.message ?? "Nautilus simulator is unavailable."), isError: true };
}
