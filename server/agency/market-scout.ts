export const LIGHTWEIGHT_SCOUT_MODELS: readonly string[] = Object.freeze([
  "gpt-6-luna",
  "gemini-4-hydrogen",
  "grok-4.7",
]);

export const FORBIDDEN_MODELS: readonly string[] = Object.freeze([
  "gpt-6-Astra",
  "gpt-6.2-Astra",
  "gemini-4-carbon",
]);

export const IDLE_PRICE_MOVE_PCT = 0.35;
export const IDLE_OI_MOVE_PCT = 1.0;
export const IDLE_FUNDING_DELTA = 0.0001;
export const IDLE_TAKER_RATIO_MIN = 0.42;
export const IDLE_TAKER_RATIO_MAX = 0.58;

export const MAX_ACTIVE_MONITORS_PER_PRODUCT = 3;
export const MIN_MONITOR_THRESHOLD_GAP_PCT = 0.35;
export const CONDITION_WAKE_COOLDOWN_SEC = 900;
const SHORT_MONITOR_SECONDS = 180;

export const monitorPolicy = {
  shortIntervalMaxSec: SHORT_MONITOR_SECONDS,
  shortIntervalCap: MAX_ACTIVE_MONITORS_PER_PRODUCT,
  minGapPct: MIN_MONITOR_THRESHOLD_GAP_PCT,
  cooldownSec: CONDITION_WAKE_COOLDOWN_SEC,
};

const MAX_SCOUT_EVIDENCE_CHARS = 3600;

export interface IdleScanPrecheckResult {
  skip: boolean;
  reason: string;
  deltas: {
    priceMovePct?: number | null;
    oiMovePct?: number | null;
    fundingDelta?: number | null;
    takerBuyRatio?: number | null;
  };
}

const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPositiveNum = (v: unknown): v is number => isFiniteNum(v) && v > 0;
const isNonNegNum = (v: unknown): v is number => isFiniteNum(v) && v >= 0;

/** Deterministic zero-token precheck for routine `scan` triggers. Missing required fields never skip. */
export function shouldSkipIdleScan(input: {
  trigger: string;
  hasOpenPosition: boolean;
  hasUnreadNews: boolean;
  hasDueReview: boolean;
  currentPrice?: number | null;
  priorPrice?: number | null;
  currentOi?: number | null;
  priorOi?: number | null;
  currentFunding?: number | null;
  priorFunding?: number | null;
  takerBuyRatio?: number | null;
}): IdleScanPrecheckResult {
  const priceMovePct =
    isPositiveNum(input.currentPrice) && isPositiveNum(input.priorPrice)
      ? (Math.abs(input.currentPrice - input.priorPrice) / input.priorPrice) * 100
      : null;
  const oiMovePct =
    isNonNegNum(input.currentOi) && isPositiveNum(input.priorOi)
      ? (Math.abs(input.currentOi - input.priorOi) / input.priorOi) * 100
      : null;
  const fundingDelta =
    isFiniteNum(input.currentFunding) && isFiniteNum(input.priorFunding)
      ? Math.abs(input.currentFunding - input.priorFunding)
      : null;
  const takerBuyRatio =
    isFiniteNum(input.takerBuyRatio) && input.takerBuyRatio >= 0 && input.takerBuyRatio <= 1
      ? input.takerBuyRatio
      : null;

  const deltas = { priceMovePct, oiMovePct, fundingDelta, takerBuyRatio };

  const trig = input.trigger.trim().toLowerCase();
  if (trig !== "scan" && !trig.startsWith("scan:")) {
    return { skip: false, reason: "non_scan_trigger", deltas };
  }
  if (input.hasOpenPosition) {
    return { skip: false, reason: "open_position_present", deltas };
  }
  if (input.hasUnreadNews) {
    return { skip: false, reason: "unread_news_present", deltas };
  }
  if (input.hasDueReview) {
    return { skip: false, reason: "due_review_present", deltas };
  }

  const missing: string[] = [];
  if (priceMovePct === null) missing.push("price");
  if (oiMovePct === null) missing.push("oi");
  if (fundingDelta === null) missing.push("funding");
  if (takerBuyRatio === null) missing.push("taker_buy_ratio");
  if (missing.length > 0) {
    return { skip: false, reason: `missing_required_market_fields:${missing.join(",")}`, deltas };
  }

  if (priceMovePct! >= IDLE_PRICE_MOVE_PCT) {
    return { skip: false, reason: "price_move_exceeded", deltas };
  }
  if (oiMovePct! >= IDLE_OI_MOVE_PCT) {
    return { skip: false, reason: "oi_move_exceeded", deltas };
  }
  if (fundingDelta! >= IDLE_FUNDING_DELTA) {
    return { skip: false, reason: "funding_delta_exceeded", deltas };
  }
  if (takerBuyRatio! < IDLE_TAKER_RATIO_MIN || takerBuyRatio! > IDLE_TAKER_RATIO_MAX) {
    return { skip: false, reason: "taker_buy_ratio_imbalanced", deltas };
  }

  return { skip: true, reason: "quiet_market_within_thresholds", deltas };
}

export interface MonitorGuardrailResult {
  allowed: boolean;
  reason?: string;
  cooldownRemainingSec?: number;
  maxActivePerProduct: number;
}

/** Enforces per-product 3m monitor cap (3), min price gap (0.35%), and 900s routine wake cooldown. */
export function evaluateMonitorGuardrail(input: {
  product: string;
  intervalSec: number;
  threshold?: number;
  existingThresholds: number[];
  lastConditionWakeAtMs?: number | null;
  nowMs: number;
  isRiskOrStopUrgent?: boolean;
}): MonitorGuardrailResult {
  const maxActivePerProduct = MAX_ACTIVE_MONITORS_PER_PRODUCT;

  if (input.isRiskOrStopUrgent === true) {
    return { allowed: true, reason: "exempt_risk_or_stop_urgent", maxActivePerProduct };
  }

  if (input.lastConditionWakeAtMs != null && Number.isFinite(input.lastConditionWakeAtMs)) {
    const elapsedSec = (input.nowMs - input.lastConditionWakeAtMs) / 1000;
    if (elapsedSec < CONDITION_WAKE_COOLDOWN_SEC) {
      const remaining = Math.min(
        CONDITION_WAKE_COOLDOWN_SEC,
        Math.max(1, Math.ceil(CONDITION_WAKE_COOLDOWN_SEC - Math.max(0, elapsedSec))),
      );
      return {
        allowed: false,
        reason: "condition_wake_cooldown_active",
        cooldownRemainingSec: remaining,
        maxActivePerProduct,
      };
    }
  }

  const active = input.existingThresholds.filter((t) => Number.isFinite(t) && t > 0);
  if (input.intervalSec <= SHORT_MONITOR_SECONDS && input.existingThresholds.length >= maxActivePerProduct) {
    return {
      allowed: false,
      reason: "max_active_monitors_per_product_reached",
      maxActivePerProduct,
    };
  }

  if (input.threshold != null && Number.isFinite(input.threshold) && input.threshold > 0) {
    for (const existing of active) {
      const gapPct = (Math.abs(input.threshold - existing) / existing) * 100;
      if (gapPct < MIN_MONITOR_THRESHOLD_GAP_PCT) {
        return {
          allowed: false,
          reason: "threshold_gap_below_minimum_0_35_pct",
          maxActivePerProduct,
        };
      }
    }
  }

  return { allowed: true, maxActivePerProduct };
}

export interface MarketScoutDecision {
  verdict: "quiet" | "escalate";
  summaryEn: string;
  escalationReason?: string;
  citedRefs: string[];
  modelTier: "lightweight";
}

export function validateScoutModel(model: string): { allowed: boolean; reason?: string } {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return { allowed: false, reason: "empty_model" };
  if (FORBIDDEN_MODELS.some((m) => m.toLowerCase() === normalized)) {
    return { allowed: false, reason: "forbidden_model" };
  }
  if (LIGHTWEIGHT_SCOUT_MODELS.some((m) => m.toLowerCase() === normalized)) {
    return { allowed: true };
  }
  return { allowed: false, reason: "not_in_lightweight_scout_allowlist" };
}

const SCOUT_SYSTEM_PROMPT = [
  "You are the Market Scout, a lightweight read-only triage specialist in the Investment Department.",
  "Scope: inspect the provided compact market evidence and decide whether the Investment Lead needs to wake up.",
  "Hard limits: no tools, no trading proposals, no monitor edits, no portfolio changes, no invented facts.",
  "Escalate only for material price/OI/funding/flow regime shifts, breaking verified catalysts, or confirmed risk/data gaps.",
  "Return strict JSON only with no extra prose:",
  '{"verdict":"quiet"|"escalate","summaryEn":"<=3 concise English lines","escalationReason":"required when escalate","citedRefs":["verbatim_ref"],"modelTier":"lightweight"}',
].join("\n");

function serializeBoundedEvidence(compactEvidence: Record<string, unknown>): string {
  const full = JSON.stringify(compactEvidence);
  if (full.length <= MAX_SCOUT_EVIDENCE_CHARS) return full;

  const trimmed: Record<string, unknown> = {};
  let used = 2;
  for (const [key, value] of Object.entries(compactEvidence)) {
    const encoded = JSON.stringify({ [key]: value });
    if (used + encoded.length <= MAX_SCOUT_EVIDENCE_CHARS - 64) {
      trimmed[key] = value;
      used += encoded.length;
    } else {
      trimmed._truncated = true;
      break;
    }
  }
  const candidate = JSON.stringify(trimmed);
  if (candidate.length <= MAX_SCOUT_EVIDENCE_CHARS) return candidate;
  return JSON.stringify({
    _truncated: true,
    preview: full.slice(0, MAX_SCOUT_EVIDENCE_CHARS - 48),
  });
}

export function buildMarketScoutPrompt(compactEvidence: Record<string, unknown>): {
  system: string;
  user: string;
} {
  const user = `Evidence (JSON, verbatim refs only):\n${serializeBoundedEvidence(compactEvidence)}`;
  return { system: SCOUT_SYSTEM_PROMPT, user };
}

function stripOptionalCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

export function parseMarketScoutDecision(rawText: string): MarketScoutDecision {
  const text = stripOptionalCodeFence(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid market scout JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Market scout decision must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.verdict !== "quiet" && obj.verdict !== "escalate") {
    throw new Error("Market scout verdict must be 'quiet' or 'escalate'");
  }
  if (obj.modelTier !== undefined && obj.modelTier !== "lightweight") {
    throw new Error("Market scout modelTier must be 'lightweight'");
  }
  if (typeof obj.summaryEn !== "string") {
    throw new Error("Market scout summaryEn must be a string");
  }
  const summaryLines = obj.summaryEn
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (summaryLines.length === 0 || summaryLines.length > 3) {
    throw new Error("Market scout summaryEn must contain 1 to 3 concise lines");
  }

  let escalationReason: string | undefined;
  if (obj.escalationReason !== undefined) {
    if (typeof obj.escalationReason !== "string") {
      throw new Error("Market scout escalationReason must be a string");
    }
    const trimmedReason = obj.escalationReason.trim();
    if (trimmedReason) escalationReason = trimmedReason;
  }
  if (obj.verdict === "escalate" && !escalationReason) {
    throw new Error("Market scout escalationReason is required when verdict is 'escalate'");
  }

  if (!Array.isArray(obj.citedRefs)) {
    throw new Error("Market scout citedRefs must be an array of non-empty strings");
  }
  const citedSet = new Set<string>();
  for (const ref of obj.citedRefs) {
    if (typeof ref !== "string" || ref.trim().length === 0) {
      throw new Error("Market scout citedRefs entries must be non-empty strings");
    }
    citedSet.add(ref.trim());
  }

  return {
    verdict: obj.verdict,
    summaryEn: summaryLines.join("\n"),
    ...(escalationReason ? { escalationReason } : {}),
    citedRefs: [...citedSet],
    modelTier: "lightweight",
  };
}
