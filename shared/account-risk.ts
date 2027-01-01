// Quant stores fractions. Only the display and agent boundaries use percentages.
export const accountRiskFields = [
  "max_leverage", "margin_per_entry", "margin_total", "stop_risk",
] as const;
export type RiskField = typeof accountRiskFields[number];

// Redact obsolete fields when projecting old evidence. Keep the original receipt intact.
const retiredRiskFields = new Set([
  "entry_deviation", "stop_min", "take_profit_min", "position_portion_tolerance",
  "min_stop_distance", "min_take_profit_distance",
]);
export const isRetiredRiskField = (key:string) => retiredRiskFields.has(key);

// Shift the shortest decimal representation without rounding the configured limit.
function shift(value: number, places: number) {
  if (!Number.isFinite(value)) return NaN;
  const [digits, exponent = "0"] = String(value).split("e");
  return Number(digits + "e" + (Number(exponent) + places));
}

export function riskInput(field: string, value: number) {
  return field === "max_leverage" ? value : shift(value, 2);
}

export function riskLimit(field: string, value: number) {
  return field === "max_leverage" ? value : shift(value, -2);
}
