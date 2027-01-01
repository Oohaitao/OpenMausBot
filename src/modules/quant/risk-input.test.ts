import { expect, it } from "vitest";
import { displayRiskField, draftLimits, formatLimit, riskAccount, riskSettingsHref, riskInput, riskLimit } from "./risk-input";

it("preserves percentage limits through editing and keeps leverage in multiples", () => {
  for (const [key, value, display] of [
    ["margin_per_entry", .0045, .45], ["margin_per_entry", .1, 10], ["stop_risk", .4, 40],
    ["max_leverage", 5, 5], ["margin_total", .3, 30],
  ] as const) {
    expect(riskInput(key, value)).toBe(display);
    expect(riskLimit(key, display)).toBe(value);
  }
});


const percentDraft = {
  min_leverage:"2", max_leverage:"7", stop_min:"0.45", take_profit_min:"4", margin_per_entry:"0.25", margin_total:"20", stop_risk:"3.15",
};
const expected = {
  min_leverage:2, max_leverage:7, stop_min:.0045, take_profit_min:.04, margin_per_entry:.0025, margin_total:.2, stop_risk:.0315,
};

it("formats the stored rule separately from the money at risk in detailed receipts",()=>{
  const archived={...expected,entry_deviation:.001,position_portion_tolerance:.2};
  const report={risk_parameters:archived,limits:{stop_risk:18.7}};
  expect(draftLimits(archived,{}).limits).toEqual(expected);
  const view=JSON.parse(JSON.stringify(report,displayRiskField));
  expect(Object.keys(view.risk_parameters)).toEqual(Object.keys(expected));
  expect(view.risk_parameters.stop_risk).toBe("3.15%");
  expect(report.risk_parameters.entry_deviation).toBe(.001);
  expect(view.risk_parameters.max_leverage).toBe("7×");
  expect(view.limits.stop_risk).toBe(18.7);
  expect(report.risk_parameters.stop_risk).toBe(.0315);
});

it("accepts exactly the five account percentages and leverage range without silently seeding a missing account",()=>{
  expect(draftLimits(expected,{min_leverage:"8"}).error).toBe("leverage");
  expect(draftLimits(expected,{min_leverage:"7"}).limits?.min_leverage).toBe(7);
  for (const field of ["stop_min","take_profit_min","min_leverage"])
    expect(draftLimits(expected,{[field]:"0"}).limits).toBeUndefined();
  expect(draftLimits(null,{}).limits).toBeUndefined();
  expect(draftLimits(null,percentDraft).limits).toEqual(expected);
  expect(draftLimits(expected,{margin_per_entry:"0.005"}).limits).toEqual({...expected,margin_per_entry:.00005});
  expect(draftLimits({...expected,stop_risk:.01234567890123456},{margin_total:"50"}).limits?.stop_risk).toBe(.01234567890123456);
  expect(draftLimits(expected,{margin_per_entry:""}).limits).toBeUndefined();
  expect(draftLimits(expected,{stop_risk:"0"}).limits).toBeUndefined();
  expect(draftLimits(expected,{margin_total:"0.2"}).error).toBe("budget");
  for(const [field,value] of Object.entries({max_leverage:"1.5",margin_per_entry:"-1",margin_total:"101",stop_risk:"40.001"}))
    expect(draftLimits(expected,{[field]:value}).limits).toBeUndefined();
  expect(draftLimits(expected,{...percentDraft,stop_risk:"NaN"}).limits).toBeUndefined();
  expect(draftLimits(expected,{...percentDraft,margin_per_entry:"0.0001"}).limits?.margin_per_entry).toBe(.000001);
});

it("displays stored values in account units without treating missing data as zero",()=>{
  expect(formatLimit("max_leverage",7)).toBe("7×");
  expect(formatLimit("margin_per_entry",.0045)).toBe("0.45%");
  expect(formatLimit("margin_per_entry",null)).toBe("—");
  expect(formatLimit("stop_risk",undefined)).toBe("—");
});

it("keeps an explicit settings account ahead of the only selected execution account and never guesses between accounts",()=>{
  const accounts=[{id:3},{id:7}];
  expect(riskAccount(accounts,"7",[3])?.id).toBe(7);
  expect(riskAccount(accounts,"9",[7])).toBeUndefined();
  expect(riskAccount(accounts,"",[7])?.id).toBe(7);
  expect(riskAccount(accounts,"",[])).toBeUndefined();
  expect(riskAccount(accounts,"",[7,3])).toBeUndefined();
  expect(riskAccount(accounts.slice(1),"",[])?.id).toBe(7);
  expect(riskSettingsHref(undefined,[3,7])).toBe("#settings?section=risk");
  expect(riskSettingsHref(7,[3,7])).toBe("#settings?section=risk&account_id=7");
});
