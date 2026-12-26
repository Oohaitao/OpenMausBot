import { describe, expect, it } from "vitest";

import {
  CONDITION_WAKE_COOLDOWN_SEC,
  FORBIDDEN_MODELS,
  LIGHTWEIGHT_SCOUT_MODELS,
  MAX_ACTIVE_MONITORS_PER_PRODUCT,
  buildMarketScoutPrompt,
  evaluateMonitorGuardrail,
  parseMarketScoutDecision,
  shouldSkipIdleScan,
  validateScoutModel,
} from "./market-scout.ts";

const QUIET_SCAN = {
  trigger: "scan:abc123",
  hasOpenPosition: false,
  hasUnreadNews: false,
  hasDueReview: false,
  currentPrice: 49050,
  priorPrice: 49000, // +0.102%
  currentOi: 10050,
  priorOi: 10000, // +0.5%
  currentFunding: 0.00012,
  priorFunding: 0.0001, // 0.00002
  takerBuyRatio: 0.51,
};

describe("shouldSkipIdleScan", () => {
  it("skips a quiet routine scan when all fields are present and within thresholds", () => {
    const res = shouldSkipIdleScan(QUIET_SCAN);
    expect(res.skip).toBe(true);
    expect(res.reason).toBe("quiet_market_within_thresholds");
    expect(res.deltas.priceMovePct).toBeCloseTo(0.102, 2);
    expect(res.deltas.oiMovePct).toBeCloseTo(0.5, 4);
    expect(res.deltas.fundingDelta).toBeCloseTo(0.00002, 6);
    expect(res.deltas.takerBuyRatio).toBe(0.51);
  });

  it("never skips non-scan triggers, open positions, unread news, or due reviews", () => {
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, trigger: "follow:xyz" }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, trigger: "condition:xyz" }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, hasOpenPosition: true }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, hasUnreadNews: true }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, hasDueReview: true }).skip).toBe(false);
  });

  it("never skips when any single market threshold is reached or exceeded", () => {
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, currentPrice: 49000 * 1.0036 }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, currentOi: 10100 }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, currentFunding: 0.00021 }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, takerBuyRatio: 0.41 }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, takerBuyRatio: 0.59 }).skip).toBe(false);
  });

  it("never skips when any required market field is missing, null, or invalid", () => {
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, currentPrice: null }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, priorPrice: 0 }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, currentOi: undefined }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, priorOi: 0 }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, currentFunding: null }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, takerBuyRatio: null }).skip).toBe(false);
    expect(shouldSkipIdleScan({ ...QUIET_SCAN, takerBuyRatio: 1.5 }).skip).toBe(false);
  });
});

describe("evaluateMonitorGuardrail", () => {
  const nowMs = 1_800_000_000_000;
  const product = "CRYPTO/binance/PERPETUAL/BTCUSDT";

  it("enforces max 3 active 180s monitors per product", () => {
    const res = evaluateMonitorGuardrail({
      product,
      intervalSec: 180,
      threshold: 50000,
      existingThresholds: [48722.2, 49011.4, 49312.1],
      nowMs,
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("max_active_monitors_per_product_reached");
    expect(res.maxActivePerProduct).toBe(MAX_ACTIVE_MONITORS_PER_PRODUCT);
  });

  it("rejects clustered thresholds under 0.35% gap and accepts >= 0.35%", () => {
    // Real BTCUSDT levels: 49011.4 vs 49047.1 = 0.0728% gap
    const clustered = evaluateMonitorGuardrail({
      product,
      intervalSec: 180,
      threshold: 49047.1,
      existingThresholds: [49011.4],
      nowMs,
    });
    expect(clustered.allowed).toBe(false);
    expect(clustered.reason).toBe("threshold_gap_below_minimum_0_35_pct");

    // 49011.4 vs 49312.1 = 0.6135% gap
    const spaced = evaluateMonitorGuardrail({
      product,
      intervalSec: 180,
      threshold: 49312.1,
      existingThresholds: [49011.4],
      nowMs,
    });
    expect(spaced.allowed).toBe(true);
  });

  it("enforces 900s cooldown on routine condition wakes", () => {
    const blocked = evaluateMonitorGuardrail({
      product,
      intervalSec: 180,
      threshold: 50000,
      existingThresholds: [48722.2],
      lastConditionWakeAtMs: nowMs - 300_000,
      nowMs,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("condition_wake_cooldown_active");
    expect(blocked.cooldownRemainingSec).toBe(600);

    const passed = evaluateMonitorGuardrail({
      product,
      intervalSec: 180,
      threshold: 50000,
      existingThresholds: [48722.2],
      lastConditionWakeAtMs: nowMs - CONDITION_WAKE_COOLDOWN_SEC * 1000,
      nowMs,
    });
    expect(passed.allowed).toBe(true);
  });

  it("exempts urgent risk or stop-loss monitors from cap, spacing, and cooldown", () => {
    const res = evaluateMonitorGuardrail({
      product,
      intervalSec: 180,
      threshold: 49015,
      existingThresholds: [49011.4, 49047.1, 49113, 49312.1],
      lastConditionWakeAtMs: nowMs - 5_000,
      nowMs,
      isRiskOrStopUrgent: true,
    });
    expect(res.allowed).toBe(true);
    expect(res.reason).toBe("exempt_risk_or_stop_urgent");
  });
});

describe("market scout models, prompt, and parser", () => {
  it("enforces lightweight allowlist and rejects forbidden models", () => {
    expect(LIGHTWEIGHT_SCOUT_MODELS).toEqual(["gpt-6-luna", "gemini-4-hydrogen", "grok-4.7"]);
    expect(FORBIDDEN_MODELS).toEqual(["gpt-6-Astra", "gpt-6.2-Astra", "gemini-4-carbon"]);

    for (const model of LIGHTWEIGHT_SCOUT_MODELS) {
      expect(validateScoutModel(model).allowed).toBe(true);
    }
    for (const model of FORBIDDEN_MODELS) {
      expect(validateScoutModel(model)).toEqual({ allowed: false, reason: "forbidden_model" });
    }
    expect(validateScoutModel("gpt-6-astra").allowed).toBe(false);
    expect(validateScoutModel("gpt-6.2-sol").allowed).toBe(false);
  });

  it("builds a concise pure-English prompt under 1500 estimated tokens even for huge inputs", () => {
    const huge = {
      product: "CRYPTO/binance/PERPETUAL/BTCUSDT",
      price: 49010.5,
      notes: "x".repeat(12_000),
      refs: ["snap:1"],
    };
    const { system, user } = buildMarketScoutPrompt(huge);
    const combined = `${system}\n${user}`;
    expect(/[\u4e00-\u9fff]/.test(combined)).toBe(false);
    expect(Math.ceil(combined.length / 4)).toBeLessThan(1500);
    expect(system).toContain("no tools");
  });

  it("parses valid quiet and escalate JSON strictly and rejects malformed outputs", () => {
    const quiet = parseMarketScoutDecision(
      JSON.stringify({
        verdict: "quiet",
        summaryEn: "BTCUSDT range-bound inside 0.1%.\nOI and funding remain flat.",
        citedRefs: ["snap:1", "snap:1", "bar:180"],
        modelTier: "lightweight",
      }),
    );
    expect(quiet).toEqual({
      verdict: "quiet",
      summaryEn: "BTCUSDT range-bound inside 0.1%.\nOI and funding remain flat.",
      citedRefs: ["snap:1", "bar:180"],
      modelTier: "lightweight",
    });

    const escalate = parseMarketScoutDecision(
      "```json\n" +
        JSON.stringify({
          verdict: "escalate",
          summaryEn: "OI jumped +2.4% with price breaking resistance.",
          escalationReason: "OI and breakout exceed triage threshold",
          citedRefs: ["snap:2"],
        }) +
        "\n```",
    );
    expect(escalate.verdict).toBe("escalate");
    expect(escalate.escalationReason).toBe("OI and breakout exceed triage threshold");
    expect(escalate.modelTier).toBe("lightweight");

    expect(() => parseMarketScoutDecision("not json")).toThrow();
    expect(() =>
      parseMarketScoutDecision(
        JSON.stringify({ verdict: "hold", summaryEn: "bad", citedRefs: [] }),
      ),
    ).toThrow();
    expect(() =>
      parseMarketScoutDecision(
        JSON.stringify({ verdict: "escalate", summaryEn: "missing reason", citedRefs: [] }),
      ),
    ).toThrow();
    expect(() =>
      parseMarketScoutDecision(
        JSON.stringify({
          verdict: "quiet",
          summaryEn: "line1\nline2\nline3\nline4",
          citedRefs: [],
        }),
      ),
    ).toThrow();
    expect(() =>
      parseMarketScoutDecision(
        JSON.stringify({
          verdict: "quiet",
          summaryEn: "wrong tier",
          citedRefs: [],
          modelTier: "heavy",
        }),
      ),
    ).toThrow();
  });
});
