import { expect, it } from "vitest";
import { accountRiskFields } from "../../shared/account-risk.ts";
import { tradingRiskSettings } from "./quant.ts";

it("accepts exactly leverage, entry margin, total margin and stop risk for either account market",()=>{
  const limits={max_leverage:4,margin_per_entry:.07,margin_total:.28,stop_risk:.32};
  expect(Object.keys(limits)).toEqual(accountRiskFields);
  for(const market_type of ["CRYPTO","US_EQUITY"]){
    const draft={account_id:1,market_type,limits};
    expect(tradingRiskSettings.parse(draft)).toEqual(draft);
    for(const key of accountRiskFields)
      expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,[key]:undefined}}).success).toBe(false);
    for(const key of ["entry_deviation","stop_min","take_profit_min","position_portion_tolerance","max_risk"])
      expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,[key]:.001}}).success).toBe(false);
    expect(tradingRiskSettings.safeParse({...draft,limits:{...limits,margin_total:.01}}).success).toBe(false);
  }
});
