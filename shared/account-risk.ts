// Quant stores fractions. Only the display and agent boundaries use percentages.
export const accountRiskFields = [
  "min_leverage", "max_leverage", "stop_min", "take_profit_min",
  "margin_per_entry", "margin_total", "stop_risk",
] as const;
export type RiskField = typeof accountRiskFields[number];

export const accountRiskGuide = "Entry and total margin caps use total account margin equity. Count used and reserved margin once. stop_min and optional take_profit_min are absolute gross returns on position margin (price move fraction times leverage). stop_risk is the maximum loss including fees as a percentage of margin. Use saved values to plan. Quant allows 1% relative tolerance once on all five percentages (floors x0.99, caps x1.01). Leverage bounds are strict.";

// Redact obsolete fields when projecting old evidence. Keep the original receipt intact.
const retiredRiskFields = new Set([
  "entry_deviation", "position_portion_tolerance",
  "min_stop_distance", "min_take_profit_distance",
]);
export const isRetiredRiskField = (key:string) => retiredRiskFields.has(key);

// Shift the shortest decimal representation without rounding the configured limit.
function shift(value: number, places: number) {
  if (!Number.isFinite(value)) return NaN;
  const [digits, exponent = "0"] = String(value).split("e");
  return Number(digits + "e" + (Number(exponent) + places));
}

export const isLeverage = (key:string) => key === "min_leverage" || key === "max_leverage";

export function riskInput(field: string, value: number) {
  return isLeverage(field) ? value : shift(value, 2);
}

export function riskLimit(field: string, value: number) {
  return isLeverage(field) ? value : shift(value, -2);
}
