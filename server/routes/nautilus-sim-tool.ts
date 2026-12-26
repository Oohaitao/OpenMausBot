import { z } from "zod";
import { PASS, type RouteHandler } from "./pass.ts";

const DEFAULT_SIM_HOST = "127.0.0.1";
const DEFAULT_SIM_PORT = "30090";
const DEFAULT_NAUTILUS_SIM_URL = `http://${DEFAULT_SIM_HOST}:${DEFAULT_SIM_PORT}`;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const decimalString = z.string().trim().regex(/^[0-9]+(?:\.[0-9]+)?$/).max(32);
const symbolSchema = z.string().trim().min(1).max(64).optional();

const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("health") }),
  z.strictObject({ action: z.literal("state") }),
  z.strictObject({
    action: z.literal("fills"),
    limit: z.number().int().min(1).max(200).optional(),
    symbol: symbolSchema,
  }),
  z.strictObject({
    action: z.literal("order"),
    client_order_id: z.string().trim().min(1).max(128),
    symbol: symbolSchema,
    side: z.enum(["BUY", "SELL"]),
    order_type: z.enum(["MARKET", "LIMIT"]),
    quantity: decimalString,
    price: decimalString.optional(),
    stop_price: decimalString.optional(),
    take_profit_price: decimalString.optional(),
    leverage: z.number().min(1).max(10).optional(),
    reduce_only: z.boolean().optional(),
    thesis_ref: z.string().trim().max(256).optional(),
    thesis_fact_id: z.string().trim().max(128).optional(),
  }),
  z.strictObject({
    action: z.literal("cancel"),
    client_order_id: z.string().trim().min(1).max(128),
  }),
  z.strictObject({
    action: z.literal("catalog_sync"),
    start_utc: z.string().trim().max(64).optional(),
    end_utc: z.string().trim().max(64).optional(),
    days: z.number().int().min(1).max(180).optional(),
  }),
  z.strictObject({
    action: z.literal("backtest"),
    symbol: symbolSchema,
    start_utc: z.string().trim().min(1).max(64),
    end_utc: z.string().trim().min(1).max(64),
    initial_usdt: z.number().min(100).max(10_000_000).optional(),
    leverage: z.number().min(1).max(10).optional(),
    strategy_name: z.enum(["ema_cross_atr_stop", "breakout_volume_stop", "mean_reversion_band"]),
    params: z.record(z.string(), z.unknown()).optional(),
    window_label: z.enum(["research_window", "holdout_window"]).optional(),
  }),
]);

export function resolveLoopbackSimUrl(raw?: string): string {
  const candidate = (raw?.trim() || DEFAULT_NAUTILUS_SIM_URL).replace(/\/+$/, "");
  const parsed = new URL(candidate);
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error("nautilus_sim_non_loopback_forbidden");
  }
  return parsed.origin;
}

export function createNautilusSimToolRoute(deps: {
  allowed: () => boolean;
  canWrite: () => boolean;
  callerId: () => string;
  read: () => Promise<unknown>;
  active: () => void;
  signal: AbortSignal;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): RouteHandler {
  return async ({ path, method, res, json }) => {
    if (path !== "/api/internal/nautilus-sim" || method !== "POST") return PASS;
    deps.active();
    if (!deps.allowed()) {
      return json(res, 403, { error: "nautilus_sim_department_denied" });
    }
    const parsed = requestSchema.safeParse(await deps.read());
    if (!parsed.success) {
      return json(res, 400, {
        error: "invalid_nautilus_sim_request",
        details: parsed.error.issues.slice(0, 4).map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    const data = parsed.data;
    const isWrite = data.action === "order" || data.action === "cancel";
    if (isWrite && !deps.canWrite()) {
      return json(res, 403, { error: "sim_write_denied" });
    }

    let origin: string;
    try {
      origin = resolveLoopbackSimUrl(deps.baseUrl ?? process.env.NAUTILUS_SIM_URL);
    } catch {
      return json(res, 500, { error: "nautilus_sim_invalid_endpoint" });
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Sim-Caller-Role": deps.canWrite() ? "investment_chief" : "investment_specialist",
      "X-Sim-Caller-Id": deps.callerId(),
    };

    let targetPath = "/health";
    let httpMethod: "GET" | "POST" | "DELETE" = "GET";
    let body: string | undefined;

    if (data.action === "health") {
      targetPath = "/health";
    } else if (data.action === "state") {
      targetPath = "/sim/sandbox/state";
    } else if (data.action === "fills") {
      const qs = new URLSearchParams();
      if (data.limit !== undefined) qs.set("limit", String(data.limit));
      if (data.symbol) qs.set("symbol", data.symbol);
      const q = qs.toString();
      targetPath = q ? `/sim/sandbox/fills?${q}` : "/sim/sandbox/fills";
    } else if (data.action === "order") {
      httpMethod = "POST";
      targetPath = "/sim/sandbox/order";
      const { action: _a, ...payload } = data;
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(payload);
    } else if (data.action === "cancel") {
      httpMethod = "DELETE";
      targetPath = `/sim/sandbox/order/${encodeURIComponent(data.client_order_id)}`;
    } else if (data.action === "catalog_sync") {
      httpMethod = "POST";
      targetPath = "/sim/catalog/sync";
      const { action: _a, ...payload } = data;
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(payload);
    } else if (data.action === "backtest") {
      httpMethod = "POST";
      targetPath = "/sim/backtest";
      const { action: _a, ...payload } = data;
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(payload);
    }

    const doFetch = deps.fetchImpl ?? fetch;
    try {
      const upstream = await doFetch(origin + targetPath, {
        method: httpMethod,
        headers,
        body,
        redirect: "error",
        signal: deps.signal,
      });
      deps.active();
      const raw = await upstream.text();
      try {
        return json(res, upstream.status, JSON.parse(raw));
      } catch {
        return json(res, upstream.status, { raw });
      }
    } catch (err) {
      deps.active();
      return json(res, 502, {
        error: "nautilus_sim_unreachable",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
