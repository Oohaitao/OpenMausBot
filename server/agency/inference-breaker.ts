import type { ModelSelection } from "../../shared/wire.ts";
import type { Receipt } from "../../shared/agency.ts";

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
  probing?:boolean;
}

export type BreakerDecision =
  | { allowed: true }
  | { allowed: false; reason: "backoff" | "circuit_open"; retryAfter?: number; failures: number; lastError: string; trippedAt?: number; shouldNotify: boolean };

const RETRYABLE_PROVIDER_HTTP = /^professional_provider_(?:http_(?:408|429|500|502|503|504)|dns|connection|timeout|stream_interrupted)$/;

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

// 同一实例和模型共享退避。恢复探测只占用一条已到期的真实工作。
export function createInferenceBreaker(options: InferenceBreakerOptions = {}) {
  const baseDelayMs = Math.max(1_000, options.baseDelayMs ?? (Number(process.env.OMB_INFERENCE_BACKOFF_BASE_MS) || 30_000));
  const maxBackoffMs = Math.max(baseDelayMs, options.maxBackoffMs ?? (Number(process.env.OMB_INFERENCE_BACKOFF_MAX_MS) || 5 * 60_000));
  const failureThreshold = Math.max(1, options.failureThreshold ?? (Number(process.env.OMB_INFERENCE_CIRCUIT_THRESHOLD) || 4));
  const nowFn = options.now ?? Date.now;
  const states = new Map<string, EndpointState>();

  function restore(receipts:Receipt[]) {
    const latest=new Map<string,Receipt>();
    for(const r of receipts) {
      if(r.kind!=="model" || !r.model || r.source==="cli" || (!r.retry && r.status!=="received"))continue;
      const key=selectionKey(r.model);
      if(!latest.has(key) || latest.get(key)!.at<=r.at)latest.set(key,r);
    }
    for(const [key,r] of latest)if(r.retry && !states.has(key)) {
      states.set(key,{failures:r.retry.failures,nextAttemptAt:r.retry.after,lastError:r.status,
        trippedAt:r.retry.trippedAt,notifiedTrippedAt:r.retry.trippedAt});
    }
  }

  function canAttempt(selection: Pick<ModelSelection, "instanceId" | "model">, manualProbe = false): BreakerDecision {
    const state=states.get(selectionKey(selection));
    if(!state)return {allowed:true};
    const now=nowFn();
    if(!state.probing && (manualProbe || state.nextAttemptAt<=now)){
      state.probing=true;
      return {allowed:true};
    }
    return {allowed:false,reason:state.trippedAt===undefined?"backoff":"circuit_open",
      retryAfter:Math.max(now+1000,state.nextAttemptAt),failures:state.failures,
      lastError:state.lastError,trippedAt:state.trippedAt,shouldNotify:false};
  }

  function deferUntil(selection?:Pick<ModelSelection, "instanceId"|"model">){
    if(!selection)return;
    const state=states.get(selectionKey(selection));
    if(state)return state.probing?nowFn()+1000:state.nextAttemptAt;
  }

  function recordSuccess(selection: Pick<ModelSelection, "instanceId" | "model">): void {
    states.delete(selectionKey(selection));
  }

  function recordFailure(selection: Pick<ModelSelection, "instanceId" | "model">, error: string, retryAt?:number): {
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
    const delay=Math.min(maxBackoffMs,baseDelayMs * (2 ** Math.min(failures-1,24)));
    const retryAfter=Math.max(at+delay,retryAt??0);
    if (failures >= failureThreshold) {
      const trippedAt = previous?.trippedAt ?? at;
      const shouldNotify = previous?.notifiedTrippedAt !== trippedAt;
      states.set(key, {
        failures,
        nextAttemptAt: retryAfter,
        trippedAt,
        notifiedTrippedAt: shouldNotify ? trippedAt : previous?.notifiedTrippedAt,
        lastError: error,
      });
      return { tripped: true, failures, retryAfter, trippedAt, shouldNotify };
    }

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

  return { restore, deferUntil, canAttempt, recordSuccess, recordFailure, isTripped };
}

export type InferenceBreaker = ReturnType<typeof createInferenceBreaker>;
