import { accountRiskFields, isLeverage, isRetiredRiskField, riskInput, riskLimit, type RiskField } from "../../../shared/account-risk";
import type { TradingRisk } from "../../../shared/quant-trading";
export { riskInput, riskLimit, accountRiskFields, type RiskField };

export type AccountLimits = NonNullable<TradingRisk["limits"]>;
export type RiskDraft = Partial<Record<RiskField, string>>;

// Display units mirror the bounds in Quant's RiskLimits schema.
export const riskFields = {
  min_leverage: ["trading.minLeverage", 100],
  stop_min: ["trading.stopMin", 40],
  take_profit_min: ["trading.takeProfitMin", undefined],
  max_leverage: ["trading.maxLeverage", 100],
  stop_risk: ["trading.stopRisk", 40],
  margin_per_entry: ["trading.marginPerEntry", 100],
  margin_total: ["trading.marginTotal", 100],
} as const satisfies Record<RiskField, readonly [string, number | undefined]>;

export const riskUnit = (key:RiskField) => isLeverage(key) ? "×" : "%";
// Display only. Quant applies the relative tolerance once at admission.
export function effectivePercent(key:RiskField, raw:string | number | undefined) {
  if (isLeverage(key) || raw == null || !Number.isFinite(Number(raw)) || Number(raw)<=0) return;
  const lower = key==="stop_min" || key==="take_profit_min";
  const percent = Number((Number(raw) * (lower ? .99 : 1.01)).toPrecision(14));
  return Number.isFinite(percent) ? (lower ? "≥ " : "≤ ") + percent + "%" : undefined;
}

export function formatLimit(key:RiskField, value:unknown) {
  if ((typeof value !== "number" && typeof value !== "string") || !String(value).trim() || !Number.isFinite(Number(value))) return "—";
  return riskInput(key, Number(value)) + riskUnit(key);
}

// Only convert account fields. A portfolio verdict also has a monetary stop_risk.
export function displayRiskField(this:Record<string,unknown>, key:string, value:unknown) {
  if (isRetiredRiskField(key)) return undefined;
  if (typeof value !== "number" || !Object.hasOwn(this,"margin_per_entry") ||
      !accountRiskFields.includes(key as RiskField)) return value;
  return formatLimit(key as RiskField,value);
}

export function draftLimits(saved:Partial<AccountLimits> | null, draft:RiskDraft):{
  limits?:AccountLimits; error?:"stop"|"leverage"|"budget"|"field"; field?:RiskField;
} {
  const limits = {} as AccountLimits;
  for (const field of accountRiskFields) {
    const raw = draft[field];
    const value = raw === undefined ? saved?.[field] : raw.trim() ? riskLimit(field, Number(raw)) : undefined;
    const max = riskFields[field][1];
    if (value == null || !Number.isFinite(value) || !Number.isFinite(riskInput(field,value)) ||
        (max !== undefined && value > riskLimit(field,max)) ||
        (isLeverage(field) ? !Number.isInteger(value) || value < 1 : value <= 0)) return {error:"field",field};
    limits[field] = value;
  }
  if (limits.stop_min > limits.stop_risk) return {error:"stop"};
  if (limits.min_leverage > limits.max_leverage) return {error:"leverage"};
  if (limits.margin_per_entry > limits.margin_total) return {error:"budget"};
  return {limits};
}

export function sameLimits(left:Partial<AccountLimits> | null, right:Partial<AccountLimits> | null) {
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
