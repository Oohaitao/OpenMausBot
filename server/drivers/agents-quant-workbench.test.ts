import { expect, it } from "vitest";
import { measurementForAgent } from "../agency/account-risk.ts";
import { callQuantWorkbenchTool } from "./agents-quant-workbench.ts";

// Decimal markers for the display contract. No engine, ledger or transaction is involved.
const limits = Object.freeze({
  max_leverage: 3, margin_per_entry: .0315, margin_total: .4, stop_risk: .128,
  entry_deviation: .003, stop_min: .0045, take_profit_min: .006, position_portion_tolerance: 0,
});
const percentages = {
  max_leverage: 3, margin_per_entry: "3.15%", margin_total: "40%", stop_risk: "12.8%",
  entry_deviation: "0.3%", stop_min: "0.45%", take_profit_min: "0.6%", position_portion_tolerance: "0%",
};
async function displayed(action: string, body: Record<string, unknown>) {
  const shown = await callQuantWorkbenchTool({ action }, {
    botId: "reader", threadId: "private", externalRuntime: false, sharedComputers: false,
    client: { api: async () => body, apiResponse: async () => ({ ok: true, status: 200, body }) },
  });
  return JSON.parse(shown.text);
}

it("renders account percentages once and distinguishes derived ratios, authorization and performance", async () => {
  const body = {
    limits, runtime_policy: { max_margin_ratio: .4, max_gross_exposure_ratio: 1.2, leverage_cap: 3 },
    mandate: { limits: { max_daily_loss: .01, max_drawdown: .2, max_trade_risk: .004, max_positions: 2 } },
    admissions: [{ shadow_gate_preview: { max_drawdown: .13 } }],
    native_live_observation: { account_risk: { stop_risk: 72, margin_used: 10 } },
  };
  const original = structuredClone(body);
  expect(await displayed("risk", body)).toMatchObject({
    limits: percentages, limits_scope: expect.stringContaining("percentage of margin"),
    runtime_policy: { max_margin_ratio: "40%", max_gross_exposure_ratio: "120%", leverage_cap: 3 },
    mandate: { limits: { max_daily_loss: "1%", max_drawdown: "20%", max_trade_risk: "0.4%", max_positions: 2 } },
    admissions: body.admissions,
    native_live_observation: body.native_live_observation,
  });
  expect(body).toEqual(original);
  expect((await displayed("risk", { limits: { ...limits, margin_total: undefined } })).limits).toBeNull();
});

it("preserves original research and measurement evidence while removing the legacy loss budget from model input", async () => {
  const raw = {
    risk_parameters: limits, adjustments: [{ weight: "0.05", stop_price: 18, max_risk_fraction: .1 }],
    risk_policy_version: "original",
  };
  const original = structuredClone(raw);
  const expected = { risk_parameters: percentages, adjustments: [{ weight: "0.05", stop_price: 18 }], risk_policy_version: "original" };
  expect(measurementForAgent(raw)).toEqual(expected);
  const body = { result: { configuration_snapshot: { trader_risk_constraints: limits, risk: limits }, history: [raw] } };
  expect(await displayed("research_job", body)).toEqual({
    result: { configuration_snapshot: { trader_risk_constraints: percentages, risk: percentages }, history: [expected] },
  });
  expect(raw).toEqual(original);
});
