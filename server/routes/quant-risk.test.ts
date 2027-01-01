import { expect, it } from "vitest";
import { accountRiskFields } from "../../shared/account-risk.ts";
import { tradingRiskSettings } from "./quant.ts";

it("accepts exactly the seven account controls for either account market",()=>{
  const limits={min_leverage:2,max_leverage:4,stop_min:.0045,take_profit_min:.04,margin_per_entry:.07,margin_total:.28,stop_risk:.32};
  expect(Object.keys(limits)).toEqual(accountRiskFields);
  for(const market_type of ["CRYPTO","US_EQUITY"]){
    const draft={account_id:1,market_type,basis:"margin_return_v1",limits};
    expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,take_profit_min:1.2}}).success).toBe(true);
    expect(tradingRiskSettings.safeParse({...draft,basis:undefined}).success).toBe(false);
    expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,stop_min:.2,take_profit_min:.1}}).success).toBe(true);
    expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,stop_min:.33}}).success).toBe(false);
    expect(tradingRiskSettings.parse(draft)).toEqual(draft);
    for(const key of accountRiskFields)
      expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,[key]:undefined}}).success).toBe(false);
    for(const key of ["entry_deviation","min_stop_distance","min_take_profit_distance","position_portion_tolerance","max_risk"])
      expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,[key]:.001}}).success).toBe(false);
    for(const change of [{min_leverage:5},{min_leverage:1.5},{stop_min:0},{take_profit_min:0}])
      expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,...change}}).success).toBe(false);
    expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,margin_total:.01}}).success).toBe(false);
  }
});
