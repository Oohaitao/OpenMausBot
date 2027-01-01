import { ROLE_IDS } from "../agency/role-bindings.ts";
import { describe, expect, it, vi } from "vitest";
import { createNautilusSimToolRoute, requestNautilusSim, resolveLoopbackSimUrl, simRequestSchema, simTradeIssue, type SimulationPolicy } from "./nautilus-sim-tool.ts";

const LOCAL_SIM = ["http://", "127.0.0.1", ":30090"].join("");
const LAN_SIM = ["http://", "192.168.2.130", ":30090"].join("");

function callRoute(
  opts: { allowed?: boolean; canWrite?: boolean; callerId?: string; baseUrl?: string; fetchImpl?: typeof fetch; accountRisk?: () => Promise<SimulationPolicy> },
  body: unknown,
) {
  let status = 0;
  let payload: unknown;
  const route = createNautilusSimToolRoute({
    allowed: () => opts.allowed ?? true,
    canWrite: () => opts.canWrite ?? false,
    callerId: () => opts.callerId ?? "market-scout",
    read: async () => body,
    active: () => {},
    signal: new AbortController().signal,
    baseUrl: opts.baseUrl ?? LOCAL_SIM,
    fetchImpl: opts.fetchImpl,
    accountRisk: opts.accountRisk,
  });
  return route({
    path: "/api/internal/nautilus-sim",
    method: "POST",
    res: {} as never,
    json: (_res: unknown, s: number, b: unknown) => {
      status = s;
      payload = b;
    },
  } as never).then(() => ({ status, payload }));
}

describe("nautilus_sim internal route", () => {
  it("rejects non-loopback target URLs", () => {
    expect(resolveLoopbackSimUrl(LOCAL_SIM + "/")).toBe(LOCAL_SIM);
    expect(() => resolveLoopbackSimUrl(LAN_SIM)).toThrow("nautilus_sim_non_loopback_forbidden");
  });

  it("blocks non-investment bots and blocks writes from non-chief specialists", async () => {
    const deniedDept = await callRoute({ allowed: false }, { action: "state" });
    expect(deniedDept.status).toBe(403);
    expect(deniedDept.payload).toMatchObject({ error: "nautilus_sim_department_denied" });

    const deniedWrite = await callRoute(
      { allowed: true, canWrite: false, callerId: "market-scout" },
      { action: "order", client_order_id: "ord-1", side: "BUY", order_type: "MARKET", quantity: "0.001", stop_price: "48000" },
    );
    const fetchImpl = vi.fn();
    const spoof = await callRoute({ canWrite: true, callerId: "market-scout", fetchImpl },
      { action: "cancel", client_order_id: "ord-1" });
    expect(spoof.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(deniedWrite.status).toBe(403);
    expect(deniedWrite.payload).toMatchObject({ error: "sim_write_denied" });
  });

  const state = {
    account_id: "sim-nautilus-1", live_credentials_present: false, symbol: "BTCUSDT-PERP.BINANCE",
    min_leverage: 5, max_leverage: 10, default_leverage: 5,
    positions: [], open_orders: [], mark_price_fresh: true, mark_price: "50000",
  };
  it("returns account state only for the requested instrument", async () => {
    const fetchImpl = async () => Response.json({...state,max_risk_pct:1});
    const read = (symbol: string) => callRoute({ fetchImpl }, { action: "state", symbol });
    expect(await read(state.symbol)).toMatchObject({ status: 200, payload: { symbol: state.symbol } });
    const {payload}=await read(state.symbol);
    for(const key of ["min_leverage","max_leverage","default_leverage","max_risk_pct"])expect(payload).not.toHaveProperty(key);
    expect(await read("OTHER")).toMatchObject({ status: 409, payload: { error: "sim_state_symbol_mismatch" } });
  });
  const order = {
    action: "order", client_order_id: "ord-1", side: "BUY", order_type: "MARKET", quantity: "0.002", stop_price: "48000", leverage: 5,
  };
  it("reads the bound account each time and never routes unverified fills or backtests to the simulator", async () => {
    const fetchImpl=vi.fn();
    const options={canWrite:true,callerId:ROLE_IDS.investChief,fetchImpl};
    // Protocol fixture only, independent of the sandbox's advertised defaults.
    const limits={min_leverage:2,stop_min:.005,take_profit_min:.01,max_leverage:2,margin_per_entry:.2,margin_total:.3,stop_risk:.1};
    for(const input of [order,{action:"backtest",strategy_name:"legacy",start_utc:"a",end_utc:"b",leverage:order.leverage}]){
      expect(await callRoute(options,input)).toMatchObject({status:409,payload:{error:"sim_account_risk_unavailable"}});
      const accountRisk=vi.fn().mockRejectedValueOnce(new Error("private details"))
        .mockResolvedValueOnce({limits:{...limits,stop_risk:undefined},version:"v"})
        .mockResolvedValueOnce({limits:{...limits,min_leverage:10,max_leverage:10},version:"v"})
        .mockResolvedValueOnce({limits,version:"v"})
        .mockResolvedValueOnce({limits:{...limits,max_leverage:order.leverage},version:"next"});
      for(const error of ["sim_account_risk_unavailable","sim_account_risk_unavailable","sim_account_leverage_below_minimum","sim_account_leverage_exceeded","sim_per_fill_account_risk_unsupported"])
        expect(await callRoute({...options,accountRisk},input)).toMatchObject({status:409,payload:{error}});
      expect(accountRisk).toHaveBeenCalledTimes(5);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("still verifies a reduce-only receipt with no new risk policy", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (init?.method === "GET") return Response.json({...state,positions:[{side:"SELL",symbol:state.symbol,quantity:order.quantity}]});
      expect(String(url)).toBe(LOCAL_SIM + "/sim/sandbox/order");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({ "X-Sim-Caller-Role": "investment_chief", "X-Sim-Caller-Id": ROLE_IDS.investChief });
      const input = JSON.parse(String(init?.body));
      expect(input).toMatchObject({ reduce_only: true, leverage: 7.5 });
      expect(input).not.toHaveProperty("price");
      return Response.json({ order: { ...input, caller_id: ROLE_IDS.investChief, status: "OPEN" } });
    }) as unknown as typeof fetch;
    const ok = await callRoute({ canWrite: true, callerId: ROLE_IDS.investChief, fetchImpl: fetchMock },
      { ...order, reduce_only:true, stop_price:undefined, leverage: 7.5 });
    expect(ok.status).toBe(200);
    expect(ok.payload).toMatchObject({ protection: "missing", order: { client_order_id: "ord-1" } });
  });

  it("checks syntax without setting a second leverage policy", () => {
    for (const leverage of [-1,0,1,4.99,5,7.5,10,10.01]) {
      const allowed = leverage>0;
      expect(simRequestSchema.safeParse({ ...order, leverage }).success).toBe(allowed);
      expect(simRequestSchema.safeParse({ action: "backtest", start_utc: "a", end_utc: "b",
        strategy_name: "custom", leverage }).success).toBe(allowed);
    }
    expect(simRequestSchema.safeParse({ ...order, stop_price: undefined }).success).toBe(false);
    expect(simRequestSchema.safeParse({ ...order, stop_price: "0" }).success).toBe(false);
    const buy = { ...order, action: "order", side: "BUY", order_type: "MARKET" } as const;
    expect(simTradeIssue({ ...buy, stop_price: "50000" }, state)).toBe("invalid_stop_direction");
    expect(simTradeIssue(buy, { ...state, mark_price_fresh: false })).toBe("stale_mark_price");
    const open = { ...state, mark_price_fresh: false, positions: [
      { side: "SELL", symbol: state.symbol, quantity: "0.002", stop_order_id: "protect" }] };
    expect(simTradeIssue({ ...buy, stop_price: undefined, reduce_only: true }, open)).toBeUndefined();
    expect(simTradeIssue({ action: "cancel", client_order_id: "protect" }, open)).toBe("cannot_cancel_position_stop");
  });

  it("reconciles the chief's original receipt after a downgrade using GET only", async () => {
    const methods:string[]=[];
    const fetchImpl:typeof fetch=async(url,init)=>{
      methods.push(init?.method??"");
      return Response.json(String(url).includes("/fills")?{orders:[{...order,caller_id:ROLE_IDS.investChief}]}:state);
    };
    const deps={canWrite:()=>false,allowed:()=>true,callerId:()=>ROLE_IDS.investChief,
      active:()=>{},signal:new AbortController().signal,fetchImpl};
    expect(await requestNautilusSim(deps,order)).toMatchObject({status:403});
    expect(await requestNautilusSim({...deps,callerId:()=>"market-scout"},order,true)).toMatchObject({status:403});
    expect(await requestNautilusSim({...deps,allowed:()=>false},order,true)).toMatchObject({status:403});
    expect(methods).toHaveLength(0);
    expect(await requestNautilusSim(deps,order,true)).toMatchObject({status:200,body:{reconciled:true}});
    expect(methods).toEqual(["GET","GET","GET"]);
  });

  it("never resends an unconfirmed order, even if a different intent shares its id", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(init?.method).toBe("GET");
      if (String(url).includes("/fills")) return Response.json({ orders: [{ ...order, caller_id: ROLE_IDS.investChief, quantity: "1" }] });
      return Response.json(state);
    }) as unknown as typeof fetch;
    const result = await requestNautilusSim({ canWrite: () => true, allowed: () => true, callerId: () => ROLE_IDS.investChief,
      active: () => {}, signal: new AbortController().signal, fetchImpl: fetchMock }, order, true);
    expect(result.uncertain).toBe(true);
    expect(result.status).toBe(409);
  });
});
