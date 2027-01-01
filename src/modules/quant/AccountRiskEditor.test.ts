// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "@/lib/i18n";
import { AccountRiskEditor } from "./AccountRiskEditor";
import { EvidenceFields } from "./MarketEvidence";
import { QuantSettingsWorkspace } from "./QuantSettingsWorkspace";

vi.mock("../../state/store-select",()=>({useStoreDispatch:()=>vi.fn()}));
const api=vi.hoisted(()=>vi.fn());
vi.mock("../../state/api",async original=>({...await original<typeof import("../../state/api")>(),api}));
const limits={
  min_leverage:2, max_leverage:7, stop_min:.0045, take_profit_min:.04, margin_per_entry:.0025, margin_total:.2, stop_risk:.0315,
};
const fields={
  min_leverage:"2", max_leverage:"7", stop_min:"0.45", take_profit_min:"4", margin_per_entry:"0.25", margin_total:"20", stop_risk:"3.15",
};
const retired={entry_deviation:.003, position_portion_tolerance:.1,
  min_stop_distance:.0045,min_take_profit_distance:.04};
const legacy={...limits,...retired};
const refresh=vi.fn();
let root:Root, host:HTMLDivElement;
beforeEach(()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  api.mockReset();
  refresh.mockReset();
  host=document.createElement("div");
  document.body.append(host);
  root=createRoot(host);
});
afterEach(()=>{
  act(()=>root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const editor=(account:number,value:typeof limits|null)=>act(async()=>{
  root.render(createElement(AccountRiskEditor,{key:account,account,market:account===7?"CRYPTO":"US_EQUITY",
    settings:{limits:value,engine_type:"",mandate:null,risk_error:value?undefined:"ACCOUNT_RISK_NOT_CONFIGURED"},
    onSaved:refresh}));
});
const field=(key:string)=>host.querySelector<HTMLInputElement>('input[name="'+key+'"]')!;
const save=()=>host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const enter=(key:string,value:string)=>act(()=>{
  const input=field(key);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,value);
  input.dispatchEvent(new Event("input",{bubbles:true}));
});

it("shows only seven controls, rejects empty margin and checks a same-account read after saving",async()=>{
  await editor(7,legacy);
  expect(host.querySelectorAll("input")).toHaveLength(7);
  for (const [name,text] of Object.entries(fields)) {
    expect(field(name).value).toBe(text);
    expect(field(name).closest("label")?.textContent).toContain(name.endsWith("_leverage")?"×":"%");
  }
  expect(save().disabled).toBe(true);
  enter("margin_per_entry","");
  expect(field("margin_per_entry").value).toBe("");
  expect(save().disabled).toBe(true);
  enter("margin_per_entry","3.125");
  const edited={...limits,margin_per_entry:.03125};
  api.mockResolvedValueOnce({limits:edited}).mockResolvedValueOnce({limits:edited});
  await act(async()=>save().click());
  expect(api).toHaveBeenCalledTimes(2);
  expect(api.mock.calls[0][0]).toBe("/api/quant/trading/risk-settings");
  expect(api.mock.calls[0][1].method).toBe("POST");
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({account_id:7,market_type:"CRYPTO",basis:"margin_return_v1",limits:edited});
  expect(api.mock.calls[1][0]).toBe("/api/quant/trading/risk-settings?market_type=CRYPTO&account_id=7");
  expect(host.textContent).toContain(t("trading.riskSaved"));
  expect(field("margin_per_entry").value).toBe("3.125");
});

it("drops the previous draft when switching to an unconfigured account and requires all seven values",async()=>{
  await editor(7,limits);
  enter("stop_risk","22");
  await editor(3,null);
  for(const name of Object.keys(fields)) expect(field(name).value).toBe("");
  for(const [name,text] of Object.entries(fields)) {
    expect(save().disabled).toBe(true);
    enter(name,text);
  }
  expect(save().disabled).toBe(false);
  api.mockResolvedValueOnce({limits}).mockResolvedValueOnce({limits:null});
  await act(async()=>save().click());
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({account_id:3,market_type:"US_EQUITY",basis:"margin_return_v1",limits});
  expect(api.mock.calls[1][0]).toBe("/api/quant/trading/risk-settings?market_type=US_EQUITY&account_id=3");
  expect(host.textContent).not.toContain(t("trading.riskSaved"));
  expect(host.querySelector('[role="alert"]')).toBeTruthy();
});

it("preserves this account's saved fields and never enables a partial policy",async()=>{
  const saved_fields={max_leverage:7, margin_per_entry:.0025, margin_total:.2, stop_risk:.0315};
  await act(async()=>root.render(createElement(AccountRiskEditor,{account:7,market:"CRYPTO",
    settings:{limits:null,saved_fields,engine_type:"",mandate:null,risk_error:"ACCOUNT_RISK_INVALID"},onSaved:refresh})));
  expect(field("max_leverage").value).toBe("7");
  for (const name of ["min_leverage","stop_min","take_profit_min"]) expect(field(name).value).toBe("");
  enter("min_leverage","8");
  enter("stop_min","0.45");
  enter("take_profit_min","4");
  expect(save().disabled).toBe(true);
  enter("min_leverage","2");
  expect(save().disabled).toBe(false);
  api.mockResolvedValueOnce({limits}).mockResolvedValueOnce({limits});
  await act(async()=>save().click());
  expect(JSON.parse(api.mock.calls[0][1].body).limits).toEqual(limits);
});

it("saves margin returns and shows one relative tolerance without changing the posted values",async()=>{
  const policy={min_leverage:1,max_leverage:10,margin_per_entry:.1,margin_total:.3,stop_risk:.4,stop_min:.2,take_profit_min:.1};
  const saved_fields={max_leverage:10,margin_per_entry:.1,margin_total:.3,stop_risk:.4};
  await act(async()=>root.render(createElement(AccountRiskEditor,{account:7,market:"CRYPTO",
    settings:{limits:null,saved_fields,engine_type:"",mandate:null,risk_error:"ACCOUNT_RISK_INVALID"},onSaved:refresh})));
  enter("stop_min","20");
  enter("take_profit_min","10");
  expect(save().disabled).toBe(true);
  expect([...host.querySelectorAll('[role="status"]')].some(p=>p.textContent?.includes(t("trading.minLeverage")))).toBe(true);
  enter("min_leverage","1");
  expect(save().disabled).toBe(false);
  for (const edge of ["≥ 19.8%","≥ 9.9%","≤ 40.4%","≤ 10.1%","≤ 30.3%"])
    expect(host.textContent).toContain(edge);
  api.mockResolvedValueOnce({limits:policy}).mockResolvedValueOnce({limits:policy});
  await act(async()=>save().click());
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({account_id:7,market_type:"CRYPTO",basis:"margin_return_v1",limits:policy});
  expect(field("stop_min").value).toBe("20");
  expect(field("take_profit_min").value).toBe("10");
});

it("blocks a stale draft and keeps historical account constraints in the same units",async()=>{
  await editor(7,limits);
  enter("margin_per_entry","0.2");
  await editor(7,{...limits,margin_total:.1});
  expect(save().disabled).toBe(true);
  expect(api).not.toHaveBeenCalled();
  await act(async()=>root.render(createElement(EvidenceFields,{data:legacy})));
  for(const name of Object.keys(retired)) expect(host.querySelector('[title="'+name+'"]')).toBeNull();
  expect(legacy).toEqual({...limits,...retired});
  for(const [name,text] of Object.entries(fields)) {
    expect(host.querySelector('[title="'+name+'"]')?.nextElementSibling?.textContent)
      .toBe(text+(name.endsWith("_leverage")?"×":"%"));
  }
});

it("preserves the monetary stop loss in an exposure record",async()=>{
  const data={gross_exposure:"7",margin_used:"2",stop_risk:"0.15",symbol_exposure:{}};
  await act(async()=>root.render(createElement(EvidenceFields,{data})));
  const label=host.querySelector('[title="stop_risk"]');
  expect(label?.textContent).toBe("止损风险金额");
  expect(label?.nextElementSibling?.textContent).toBe("0.15");
});

it("binds account navigation and market-specific settings to one editor, including browser history", async()=>{
  history.replaceState(null,"","#settings?section=risk&account_id=7");
  api.mockImplementation(async(path:string)=>{
    if(path==="/api/quant/accounts?market_type=CRYPTO") return {accounts:[{id:7,name:"C"}]};
    if(path==="/api/quant/accounts?market_type=US_EQUITY") return {accounts:[{id:3,name:"U"}]};
    if(path==="/api/quant/trading/risk-settings?market_type=CRYPTO&account_id=7") return {limits:legacy};
    if(path==="/api/quant/trading/risk-settings?market_type=US_EQUITY&account_id=3")
      return {limits:null,risk_error:"ACCOUNT_RISK_NOT_CONFIGURED"};
    if(path==="/api/quant/trading/risk?account_id=7") return {journals:[],events:[],bindings:[],review_snapshots:[]};
    if(path==="/api/quant/trading/market-capital") return {identities:[]};
    if(path==="/api/quant/trading/connections") return {items:[]};
    return {};
  });
  await act(async()=>root.render(createElement(QuantSettingsWorkspace)));
  expect(field("stop_risk").value).toBe("3.15");
  for(const key of Object.keys(retired)) expect(field(key)).toBeNull();
  enter("stop_risk","8");
  const selector=host.querySelector<HTMLSelectElement>("select")!;
  await act(async()=>{
    selector.value="3";
    selector.dispatchEvent(new Event("change",{bubbles:true}));
  });
  expect(location.hash).toBe("#settings?section=risk&account_id=3");
  expect(field("stop_risk").value).toBe("");
  await act(async()=>{
    history.replaceState(null,"","#settings?section=risk&account_id=7");
    window.dispatchEvent(new Event("hashchange"));
  });
  expect(selector.value).toBe("7");
  expect(field("stop_risk").value).toBe("3.15");
  expect(api.mock.calls.every(([,options])=>!options?.method)).toBe(true);
});
