import { isDeepStrictEqual } from "node:util";
import { accountRiskFields, isLeverage, riskInput } from "../../shared/account-risk.ts";
import type { Observation, Risk } from "../../shared/agency.ts";
import type { TradingRisk } from "../../shared/quant-trading.ts";

type Limits = NonNullable<TradingRisk["limits"]> & {market_leverage_caps?:Record<string,number>};

// No policy fallback and no new sizing thresholds. Quant enforces the account rules.
export function completeAccountRisk(value:unknown):value is Limits {
  if(!value || typeof value!=="object")return false;
  const limits=value as Limits;
  return accountRiskFields.every(k=>{
    const n=limits[k];
    if(!Number.isFinite(n))return false;
    if(isLeverage(k))return Number.isInteger(n) && n>0 && n<=100;
    return n>0 && (k==="take_profit_min" ? Number.isFinite(riskInput(k,n)) : n <= (k==="stop_risk" || k==="stop_min" ? .4 : 1));
  }) && limits.stop_min<=limits.stop_risk && limits.min_leverage<=limits.max_leverage && limits.margin_per_entry<=limits.margin_total;
}

/** Keep the original fractions in Quant and the ledger. Project once at the model boundary. */
export function limitsForAgent(value:unknown) {
  if(!completeAccountRisk(value))return null;
  return {
    ...Object.fromEntries(accountRiskFields.map(k=>[k,isLeverage(k)?value[k]:riskInput(k,value[k])+"%"])),
    ...(value.market_leverage_caps && {market_leverage_caps:value.market_leverage_caps}),
  };
}

export function measurementForAgent(raw:Record<string,unknown>) {
  const shown={...raw,risk_parameters:limitsForAgent(raw.risk_parameters)};
  if(!Array.isArray(raw.adjustments))return shown;
  return {...shown,adjustments:raw.adjustments.map(row=>{
    if(!row || typeof row!=="object" || !Object.hasOwn(row,"max_risk_fraction"))return row;
    const {max_risk_fraction,...adjustment}=row;
    return adjustment;
  })};
}

export function sameAccountRisk(obs:Observation,assessment:Risk) {
  const limits=obs.portfolio.limits, approved=assessment.risk_parameters;
  if(!completeAccountRisk(limits) || !completeAccountRisk(approved))return false;
  return accountRiskFields.every(k=>limits[k]===approved[k]) &&
    isDeepStrictEqual(limits.market_leverage_caps??{},assessment.market_leverage_caps??{});
}
