import { describe, expect, it, vi } from "vitest";
import { createNautilusSimToolRoute, resolveLoopbackSimUrl } from "./nautilus-sim-tool.ts";

const LOCAL_SIM = ["http://", "127.0.0.1", ":30090"].join("");
const LAN_SIM = ["http://", "192.168.2.130", ":30090"].join("");

function callRoute(
  opts: { allowed?: boolean; canWrite?: boolean; callerId?: string; baseUrl?: string; fetchImpl?: typeof fetch },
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
    expect(deniedWrite.status).toBe(403);
    expect(deniedWrite.payload).toMatchObject({ error: "sim_write_denied" });
  });

  it("forwards chief order writes with X-Sim-Caller-Role: investment_chief", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe(LOCAL_SIM + "/sim/sandbox/order");
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>)["X-Sim-Caller-Role"]).toBe("investment_chief");
      expect((init?.headers as Record<string, string>)["X-Sim-Caller-Id"]).toBe("4cdd601e");
      return new Response(JSON.stringify({ ok: true, order_id: "ord-1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const ok = await callRoute(
      { allowed: true, canWrite: true, callerId: "4cdd601e", fetchImpl: fetchMock },
      { action: "order", client_order_id: "ord-1", side: "BUY", order_type: "MARKET", quantity: "0.002", stop_price: "48000", leverage: 5 },
    );
    expect(ok.status).toBe(200);
    expect(ok.payload).toEqual({ ok: true, order_id: "ord-1" });
  });
});
