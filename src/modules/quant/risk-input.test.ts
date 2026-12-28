import { expect, it } from "vitest";
import { riskInput, riskLimit } from "./risk-input";

it("preserves percentage limits through editing and keeps leverage in multiples", () => {
  for (const [key, value, display] of [
    ["stop_min", .0045, .45], ["stop_min", .1, 10], ["stop_risk", .4, 40],
    ["max_leverage", 5, 5], ["position_portion_tolerance", 0, 0], ["margin_per_day", .25, 25],
  ] as const) {
    expect(riskInput(key, value)).toBe(display);
    expect(riskLimit(key, display)).toBe(value);
  }
});
