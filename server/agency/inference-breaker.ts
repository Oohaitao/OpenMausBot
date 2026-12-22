import type { ModelSelection } from "../../shared/wire.ts";

export interface InferenceBreakerOptions {
  baseDelayMs?: number;
  maxBackoffMs?: number;
  failureThreshold?: number;
  now?: () => number;
}

interface EndpointState {
  failures: number;
  nextAttemptAt: number;
  trippedAt?: number;
  notifiedTrippedAt?: number;
  lastError: string;
}

export type BreakerDecision =
  | { allowed: true }
  | { allowed: false; reason: "backoff" | "circuit_open"; retryAfter?: number; failures: number; lastError: string; trippedAt?: number; shouldNotify: boolean };

const RETRYABLE_PROVIDER_HTTP = /^professional_provider_http_(?:429|503)$/;

export function isRetryableInferenceError(error?: string): boolean {
  return typeof error === "string" && RETRYABLE_PROVIDER_HTTP.test(error);
}

export function selectionKey(selection: Pick<ModelSelection, "instanceId" | "model">): string {
  return `${selection.instanceId}::${selection.model}`;
}

export class InferenceBreakerError extends Error {
  readonly reason: "backoff" | "circuit_open";
  readonly model: string;
  readonly lastError: string;
  readonly failures: number;
  readonly retryAfter?: number;
  readonly trippedAt?: number;
  readonly shouldNotify: boolean;

  constructor(params: {
    reason: "backoff" | "circuit_open";
    model: string;
    lastError: string;
    failures: number;
    retryAfter?: number;
    trippedAt?: number;
    shouldNotify: boolean;
  }) {
    super(params.reason === "circuit_open"
      ? `推理服务 ${params.model} 连续返回 ${params.lastError} 达 ${params.failures} 次，已熔断停手`
      : `推理服务 ${params.model} 返回 ${params.lastError}，指数退避等待重试`);
    this.name = "InferenceBreakerError";
    this.reason = params.reason;
    this.model = params.model;
    this.lastError = params.lastError;
    this.failures = params.failures;
    this.retryAfter = params.retryAfter;
    this.trippedAt = params.trippedAt;
    this.shouldNotify = params.shouldNotify;
  }
}

/**
 * Per-(instanceId, model) exponential backoff and circuit breaker for investment inference HTTP 503/429.
 * Never switches models or lowers reasoning effort: preserves unresolved state and notifies the user once tripped.
 */
export function createInferenceBreaker(options: InferenceBreakerOptions = {}) {
  const baseDelayMs = Math.max(1_000, options.baseDelayMs ?? (Number(process.env.OMB_INFERENCE_BACKOFF_BASE_MS) || 30_000));
  const maxBackoffMs = Math.max(baseDelayMs, options.maxBackoffMs ?? (Number(process.env.OMB_INFERENCE_BACKOFF_MAX_MS) || 5 * 60_000));
  const failureThreshold = Math.max(1, options.failureThreshold ?? (Number(process.env.OMB_INFERENCE_CIRCUIT_THRESHOLD) || 4));
  const nowFn = options.now ?? Date.now;
  const states = new Map<string, EndpointState>();

  function canAttempt(selection: Pick<ModelSelection, "instanceId" | "model">, manualProbe = false): BreakerDecision {
    const key = selectionKey(selection);
    const state = states.get(key);
    if (!state) return { allowed: true };
    if (manualProbe) return { allowed: true };
    const at = nowFn();
    if (state.trippedAt !== undefined) {
      const shouldNotify = state.notifiedTrippedAt !== state.trippedAt;
      if (shouldNotify) state.notifiedTrippedAt = state.trippedAt;
      return {
        allowed: false,
        reason: "circuit_open",
        failures: state.failures,
        lastError: state.lastError,
        trippedAt: state.trippedAt,
        shouldNotify,
      };
    }
    if (state.nextAttemptAt > at) {
      return {
        allowed: false,
        reason: "backoff",
        retryAfter: state.nextAttemptAt,
        failures: state.failures,
        lastError: state.lastError,
        shouldNotify: false,
      };
    }
    return { allowed: true };
  }

  function recordSuccess(selection: Pick<ModelSelection, "instanceId" | "model">): void {
    states.delete(selectionKey(selection));
  }

  function recordFailure(selection: Pick<ModelSelection, "instanceId" | "model">, error: string): {
    tripped: boolean;
    failures: number;
    retryAfter?: number;
    trippedAt?: number;
    shouldNotify: boolean;
  } {
    const key = selectionKey(selection);
    const at = nowFn();
    const previous = states.get(key);
    const failures = (previous?.failures ?? 0) + 1;
    if (failures >= failureThreshold) {
      const trippedAt = previous?.trippedAt ?? at;
      const shouldNotify = previous?.notifiedTrippedAt !== trippedAt;
      states.set(key, {
        failures,
        nextAttemptAt: at,
        trippedAt,
        notifiedTrippedAt: shouldNotify ? trippedAt : previous?.notifiedTrippedAt,
        lastError: error,
      });
      return { tripped: true, failures, trippedAt, shouldNotify };
    }
    const delay = Math.min(maxBackoffMs, baseDelayMs * (2 ** (failures - 1)));
    const retryAfter = at + delay;
    states.set(key, {
      failures,
      nextAttemptAt: retryAfter,
      lastError: error,
    });
    return { tripped: false, failures, retryAfter, shouldNotify: false };
  }

  function isTripped(selection?: Pick<ModelSelection, "instanceId" | "model">): boolean {
    if (!selection) return false;
    return states.get(selectionKey(selection))?.trippedAt !== undefined;
  }

  return { canAttempt, recordSuccess, recordFailure, isTripped };
}

export type InferenceBreaker = ReturnType<typeof createInferenceBreaker>;
