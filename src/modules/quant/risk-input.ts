export function riskInput(field: string, value: number) {
  return field === "max_leverage" ? value : Number((value * 100).toPrecision(12));
}

export function riskLimit(field: string, value: number) {
  return field === "max_leverage" ? value : Number((value / 100).toPrecision(12));
}
