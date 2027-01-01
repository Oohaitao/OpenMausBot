import { z } from "zod";
import { completeAccountRisk } from "../agency/account-risk.ts";
import { ROLE_IDS } from "../agency/role-bindings.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const DEFAULT_SIM_HOST = "127.0.0.1";
const DEFAULT_SIM_PORT = "30090";
const DEFAULT_NAUTILUS_SIM_URL = `http://${DEFAULT_SIM_HOST}:${DEFAULT_SIM_PORT}`;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const decimalString = z.string().trim().regex(/^[0-9]+(?:\.[0-9]+)?$/).max(32).refine(value => Number(value) > 0, "Must be positive");
const symbolSchema = z.string().trim().min(1).max(64).optional();

export const simRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("health") }),
  z.strictObject({ action: z.literal("state"), symbol: symbolSchema }),
  z.strictObject({
    action: z.literal("fills"),
    limit: z.number().int().min(1).max(500).optional(),
    symbol: symbolSchema,
  }),
  z.strictObject({
    action: z.literal("order"),
    client_order_id: z.string().trim().min(3).max(64),
    symbol: symbolSchema,
    side: z.enum(["BUY", "SELL"]),
    order_type: z.enum(["MARKET", "LIMIT"]),
    quantity: decimalString,
    price: decimalString.optional(),
    stop_price: decimalString.optional(),
    take_profit_price: decimalString.optional(),
    leverage: z.number().positive().optional(),
    reduce_only: z.boolean().optional(),
    thesis_ref: z.string().trim().max(256).optional(),
    thesis_fact_id: z.string().trim().max(128).optional(),
  }),
  z.strictObject({
    action: z.literal("cancel"),
    client_order_id: z.string().trim().min(3).max(64),
  }),
  z.strictObject({
    action: z.literal("catalog_sync"),
    symbol: symbolSchema,
    start_utc: z.string().trim().max(64).optional(),
    end_utc: z.string().trim().max(64).optional(),
    days: z.number().int().min(1).max(90).optional(),
  }),
  z.strictObject({
    action: z.literal("backtest"),
    symbol: symbolSchema,
    start_utc: z.string().trim().min(1).max(64),
    end_utc: z.string().trim().min(1).max(64),
    initial_usdt: z.number().positive().optional(),
    leverage: z.number().positive().optional(),
    strategy_name: z.string().trim().min(1).max(128),
    params: z.record(z.string(), z.unknown()).optional(),
    research_window: z.string().optional(),
    holdout_window: z.string().optional(),
    window_label: z.enum(["research_window", "holdout_window"]).optional(),
  }),
]).superRefine((data, ctx) => {
  function invalid(field: string, message: string) {
    ctx.addIssue({ code: "custom", path: [field], message });
  }
  if (data.action === "order") {
    if (!data.reduce_only && !data.stop_price) invalid("stop_price", "Required to open or increase. Use reduce_only to exit.");
    if (data.order_type === "LIMIT" && !data.price) invalid("price", "Required for a limit order.");
    if (data.order_type === "MARKET" && data.price) invalid("price", "Market orders do not take a limit price.");
  }
});

export function resolveLoopbackSimUrl(raw?: string): string {
  const candidate = (raw?.trim() || DEFAULT_NAUTILUS_SIM_URL).replace(/\/+$/, "");
  const parsed = new URL(candidate);
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error("nautilus_sim_non_loopback_forbidden");
  }
  return parsed.origin;
}

export type SimulationRequest = z.infer<typeof simRequestSchema>;
type Trade = Extract<SimulationRequest, { action: "order" | "cancel" }>;
type Fields = Record<string, unknown>;
export type SimulationReply = { status: number; body: Fields; uncertain?: boolean };
export type SimulationPolicy = { limits: unknown; version: string };
type Simulator = {
  allowed: () => boolean;
  canWrite: () => boolean;
  callerId: () => string;
  active: () => void;
  signal: AbortSignal;
  accountRisk?: () => Promise<SimulationPolicy>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
};

export function simTrade(request: SimulationRequest): request is Trade {
  return request.action === "order" || request.action === "cancel";
}

function rows(data: unknown): Fields[] {
  return Array.isArray(data) ? data.filter(item => item && typeof item === "object") : [];
}

function protectedPosition(position: Fields, orders: Fields[]) {
  return orders.some(order => order.client_order_id === position.stop_order_id &&
    order.order_type === "STOP_MARKET" && order.reduce_only === true && order.symbol === position.symbol &&
    order.side === (position.side === "BUY" ? "SELL" : "BUY") && Number(order.stop_price) > 0 &&
    Number(order.stop_price) === Number(position.stop_price) && Number(order.quantity) === Number(position.quantity));
}

export function simTradeIssue(data: Trade, state: Fields): string | undefined {
  if (!Array.isArray(state.positions) || !Array.isArray(state.open_orders)) return "sim_state_unavailable";
  const positions = rows(state.positions), orders = rows(state.open_orders);
  if (data.action === "cancel") {
    if (positions.some(p => p.stop_order_id === data.client_order_id) ||
        orders.some(o => o.client_order_id === data.client_order_id && o.order_type === "STOP_MARKET"))
      return "cannot_cancel_position_stop";
    return;
  }
  const symbol = data.symbol ?? state.symbol;
  const position = positions.find(p => p.symbol === symbol);
  if (data.reduce_only) {
    if (!position || position.side === data.side || !(Number(data.quantity) <= Number(position.quantity)))
      return "no_matching_quantity_to_reduce";
    // The deployed sandbox does not recheck reduce_only when a resting order crosses after the position is gone.
    if (data.order_type === "LIMIT" && state.rechecks_reduce_only !== true) return "unsafe_resting_reduce_only_use_market";
    return;
  }
  if (position && position.side !== data.side) return "use_reduce_only_then_reassess_remaining_position";
  if (!positions.every(p => protectedPosition(p, orders))) return "verify_existing_position_protection";
  if (state.mark_price_fresh !== true || !(Number(state.mark_price) > 0)) return "stale_mark_price";
  const ref = Number(data.order_type === "LIMIT" ? data.price : state.mark_price);
  if (!(Number(data.stop_price) > 0) || !(data.side === "BUY" ? Number(data.stop_price) < ref : Number(data.stop_price) > ref))
    return "invalid_stop_direction";
}

// Only historical receipts can omit the leverage used by the old service.
const legacyReceiptLeverage = 5;
export function sameOrder(order: Fields, data: Trade, caller: string, receiptLeverage: unknown = legacyReceiptLeverage) {
  if (order.client_order_id !== data.client_order_id) return false;
  if (data.action === "cancel") return order.status === "CANCELED";
  const equal = (x: unknown, y: unknown) => x == null || y == null ? x == null && y == null : Number(x) === Number(y);
  return order.caller_id === caller && order.side === data.side && order.order_type === data.order_type &&
    (!data.symbol || order.symbol === data.symbol) && Boolean(order.reduce_only) === Boolean(data.reduce_only) &&
    equal(order.quantity, data.quantity) && equal(order.leverage, data.leverage ?? receiptLeverage) && equal(order.limit_price, data.price) &&
    equal(order.stop_price, data.stop_price) && equal(order.take_profit_price, data.take_profit_price) &&
    (order.thesis_ref ?? null) === (data.thesis_ref ?? null) && (order.thesis_fact_id ?? null) === (data.thesis_fact_id ?? null);
}

const failure = (status: number, error: string, uncertain = false): SimulationReply =>
  ({ status, body: { error }, ...(uncertain ? { uncertain } : {}) });

let pendingWrites = Promise.resolve();

export async function requestNautilusSim(deps: Simulator, request: unknown, reconcileOnly = false): Promise<SimulationReply> {
  deps.active();
  if (!deps.allowed()) return failure(403, "nautilus_sim_department_denied");
  const parsed = simRequestSchema.safeParse(request);
  if (!parsed.success) return { status: 400, body: {
    error: "invalid_nautilus_sim_request",
    details: parsed.error.issues.slice(0, 4).map(i => i.path.join(".") + ": " + i.message),
  }};
  const data = parsed.data;
  const caller = deps.callerId();
  // Only internal recovery sets reconcileOnly. No write capability is needed
  // to match the chief's own receipt while read access is still valid.
  const canWrite = () => !reconcileOnly && caller === ROLE_IDS.investChief && deps.canWrite();
  if (reconcileOnly ? !simTrade(data) || caller !== ROLE_IDS.investChief : simTrade(data) && !canWrite())
    return failure(403, "sim_write_denied");
  let origin: string;
  try { origin = resolveLoopbackSimUrl(deps.baseUrl ?? process.env.NAUTILUS_SIM_URL); }
  catch { return failure(500, "nautilus_sim_invalid_endpoint"); }
  async function send(path: string, method = "GET", payload?: Fields): Promise<SimulationReply> {
    deps.active();
    const write = path.startsWith("/sim/sandbox/order");
    if (!deps.allowed() || deps.callerId() !== caller || (reconcileOnly && method !== "GET") || (write && !canWrite()))
      return failure(403, "sim_access_changed");
    try {
      const res = await (deps.fetchImpl ?? fetch)(origin + path, {
        method, redirect: "error", signal: deps.signal,
        headers: {
          Accept: "application/json", "X-Sim-Caller-Id": caller,
          "X-Sim-Caller-Role": canWrite() ? "investment_chief" : "investment_specialist",
          ...(payload ? { "Content-Type": "application/json" } : {}),
        },
        body: payload && JSON.stringify(payload),
      });
      const body: unknown = await res.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) return failure(502, "sim_bad_response", write);
      return { status: res.status, body: body as Fields, ...(write && res.status >= 500 ? { uncertain: true } : {}) };
    } catch {
      return failure(502, "nautilus_sim_unreachable", write);
    }
  }
  const statePath = "/sim/sandbox/state", fillsPath = "/sim/sandbox/fills";
  if (data.action === "health" || data.action === "state") {
    const state = await send(data.action === "health" ? "/health" : statePath);
    if (data.action === "state" && state.status === 200 && data.symbol && state.body.symbol !== data.symbol)
      return failure(409, "sim_state_symbol_mismatch");
    // Sandbox defaults are not account controls. Do not present them as sizing inputs.
    for (const key of ["max_risk_pct", "min_leverage", "max_leverage", "default_leverage"]) delete state.body[key];
    return state;
  }
  if (data.action === "fills") {
    const qs = new URLSearchParams();
    if (data.limit) qs.set("limit", String(data.limit));
    if (data.symbol) qs.set("symbol", data.symbol);
    return send(fillsPath + (qs.size ? "?" + qs : ""));
  }
  if (data.action === "catalog_sync") {
    const { action, ...payload } = data;
    return send("/sim/catalog/sync", "POST", payload);
  }
  async function checkRisk(leverage?: number): Promise<SimulationReply> {
    let policy: SimulationPolicy | undefined;
    try { policy = await deps.accountRisk?.(); } catch { /* Fall through to the same non-disclosing failure. */ }
    if (!policy?.version || !completeAccountRisk(policy.limits)) return failure(409, "sim_account_risk_unavailable");
    if (leverage != null && leverage < policy.limits.min_leverage) return failure(409, "sim_account_leverage_below_minimum");
    if (leverage != null && leverage > policy.limits.max_leverage) return failure(409, "sim_account_leverage_exceeded");
    // The installed API cannot bind position and stop checks to the account policy at each fill.
    // A one-time local check cannot constrain subsequent fills or an opaque strategy template.
    return failure(409, "sim_per_fill_account_risk_unsupported");
  }
  if (data.action === "backtest") return checkRisk(data.leverage);
  const execute = async (trade: Trade): Promise<SimulationReply> => {
    if (!reconcileOnly && trade.action === "order" && !trade.reduce_only) return checkRisk(trade.leverage);
    const [health, state] = await Promise.all([send("/health"), send(statePath)]);
    if (health.status !== 200 || state.status !== 200 || health.body.live_credentials_present !== false ||
        health.body.account_id !== "sim-nautilus-1" || state.body.account_id !== health.body.account_id)
      return failure(503, "sim_account_unverified", reconcileOnly);
    const lookup = async (): Promise<SimulationReply> => {
      const fills = await send(fillsPath + "?limit=500");
      const order = rows(fills.body.orders).find(o => o.client_order_id === trade.client_order_id);
      if (fills.status !== 200 || !order || !sameOrder(order, trade, caller, reconcileOnly ? legacyReceiptLeverage : health.body.default_leverage))
        return failure(409, "sim_execution_unconfirmed_check_state_and_fills", true);
      return { status: 200, body: { reconciled: true, order } };
    };
    if (reconcileOnly) return lookup();
    const issue = simTradeIssue(trade, state.body);
    if (issue) return failure(409, issue);
    let result: SimulationReply;
    if (trade.action === "order") {
      const { action, price, ...payload } = trade;
      result = await send("/sim/sandbox/order", "POST", { ...payload, limit_price: price });
    } else {
      result = await send("/sim/sandbox/order/" + encodeURIComponent(trade.client_order_id), "DELETE");
    }
    if (result.uncertain) return lookup();
    if (result.status >= 400) return result;
    const order = result.body.order as Fields | undefined;
    if (!order || !sameOrder(order, trade, caller, health.body.default_leverage)) return failure(409, "sim_order_receipt_mismatch", true);
    const after = await send(statePath);
    const checked = after.status === 200 && after.body.account_id === health.body.account_id &&
      Array.isArray(after.body.positions) && Array.isArray(after.body.open_orders);
    return { ...result, body: { ...result.body, protection: checked ?
      rows(after.body.positions).every(p => protectedPosition(p, rows(after.body.open_orders))) ? "verified" : "missing" : "unknown",
      positions: checked ? after.body.positions : undefined, open_orders: checked ? after.body.open_orders : undefined } };
  };
  const reply = pendingWrites.then(() => execute(data));
  pendingWrites = reply.then(() => {}, () => {});
  return reply;
}

export function createNautilusSimToolRoute(deps: Simulator & { read: () => Promise<unknown> }): RouteHandler {
  return async ({ path, method, res, json }) => {
    if (path !== "/api/internal/nautilus-sim" || method !== "POST") return PASS;
    deps.active();
    if (!deps.allowed()) return json(res, 403, { error: "nautilus_sim_department_denied" });
    const result = await requestNautilusSim(deps, await deps.read());
    deps.active();
    return json(res, result.status, result.uncertain ? { ...result.body, uncertain: true } : result.body);
  };
}
