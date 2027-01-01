import { accountRiskFields, riskInput, riskLimit, type RiskField } from "../../../shared/account-risk";
import type { TradingRisk } from "../../../shared/quant-trading";
export { riskInput, riskLimit, accountRiskFields, type RiskField };

export type AccountLimits = NonNullable<TradingRisk["limits"]>;
export type RiskDraft = Partial<Record<RiskField, string>>;

// Display units mirror the bounds in Quant's RiskLimits schema. Only tolerance may be zero.
export const riskFields = {
  max_leverage: ["trading.maxLeverage", 100],
  stop_risk: ["trading.stopRisk", 40],
  margin_per_entry: ["trading.marginPerEntry", 100],
  margin_total: ["trading.marginTotal", 100],
  entry_deviation: ["trading.entryDeviation", 1],
  stop_min: ["trading.minStopDistance", 10],
  take_profit_min: ["trading.minTakeProfitDistance", 100],
  position_portion_tolerance: ["trading.positionTolerance", 100],
} as const satisfies Record<RiskField, readonly [string, number]>;

export const riskUnit = (key:RiskField) => key === "max_leverage" ? "×" : "%";
export function formatLimit(key:RiskField, value:unknown) {
  if ((typeof value !== "number" && typeof value !== "string") || !String(value).trim() || !Number.isFinite(Number(value))) return "—";
  return riskInput(key, Number(value)) + riskUnit(key);
}

// Only convert account fields. A portfolio verdict also has a monetary stop_risk.
export function displayRiskField(this:Record<string,unknown>, key:string, value:unknown) {
  if (typeof value !== "number" || !Object.hasOwn(this,"margin_per_entry") ||
      !accountRiskFields.includes(key as RiskField)) return value;
  return formatLimit(key as RiskField,value);
}

export function draftLimits(saved:AccountLimits | null, draft:RiskDraft):{
  limits?:AccountLimits; error?:"budget"|"field"; field?:RiskField;
} {
  const limits = {} as AccountLimits;
  for (const field of accountRiskFields) {
    const raw = draft[field];
    const value = raw === undefined ? saved?.[field] : raw.trim() ? riskLimit(field, Number(raw)) : undefined;
    if (value == null || !Number.isFinite(value) || value > riskLimit(field, riskFields[field][1]) ||
        (field === "max_leverage" ? !Number.isInteger(value) || value < 1 :
          field === "position_portion_tolerance" ? value < 0 : value <= 0)) return {error:"field",field};
    limits[field] = value;
  }
  if (limits.margin_per_entry > limits.margin_total) return {error:"budget"};
  return {limits};
}

export function sameLimits(left:AccountLimits | null, right:AccountLimits | null) {
  return left === right || !!left && !!right && accountRiskFields.every(field=>left[field] === right[field]);
}

export function riskAccount<T extends {id:number}>(accounts:T[], explicit:string, selected:number[]) {
  if (explicit) return accounts.find(a=>String(a.id) === explicit);
  const ids = [...new Set(selected)];
  if (ids.length === 1) return accounts.find(a=>a.id === ids[0]);
  if (!ids.length && accounts.length === 1) return accounts[0];
}

export function riskSettingsHref(account:number | null | undefined, choices:number[]) {
  const id = account ?? (choices.length === 1 ? choices[0] : undefined);
  return "#settings?section=risk" + (id ? "&account_id=" + id : "");
}
