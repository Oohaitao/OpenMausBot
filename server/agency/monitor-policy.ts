import type { Condition, Mandate, MarketContext, Work } from "../../shared/agency.ts";

/** The policy is deliberately independent of model output. It receives the
 * normalized conditions that the host would otherwise persist. */
export const MONITOR_COOLDOWN_MS = 900_000;
export const MIN_COMPARABLE_PRICE_DISTANCE = 0.0035;
export const MAX_CONDITION_MONITORS_PER_PRODUCT = 3;

export type MonitorCandidate = {
  id?: string;
  condition: Condition;
  scope?: MarketContext;
  topic?: string;
  observationOnly?: boolean;
  revision?: number;
  /** Explicitly remove an existing monitor instead of replacing it. */
  cancel?: boolean;
};

export type MonitorPolicyInput = {
  mandate: Mandate;
  work: Work;
  candidates: readonly MonitorCandidate[];
  nowMs?: number;
};

export type MonitorPolicyGroup = {
  key: string;
  product: string;
  interval?: number;
  observationOnly: boolean;
  revision: number;
  active: number;
  proposed: number;
  overflow: boolean;
};

export type MonitorPolicyDecision = {
  allowed: boolean;
  reasons: string[];
  groups: MonitorPolicyGroup[];
  duplicateOf: Record<number, string>;
};

type StoredMonitor = MonitorCandidate & { work: Work; source: "existing" | "proposed"; active?: boolean };

const stable = (value: unknown): string => JSON.stringify(value);

function effectiveInterval(item: Pick<MonitorCandidate, "condition" | "scope">) {
  return item.condition.interval ?? item.scope?.interval;
}

function productOf(item: Pick<MonitorCandidate, "condition" | "scope">) {
  return item.condition.product ?? item.scope?.products?.[0];
}

function revisionOf(item: Pick<MonitorCandidate, "revision">, fallback: number) {
  return item.revision ?? fallback;
}

/** Authorization domains intentionally include the mandate, revision, market
 * pool, read-only qualification and trade-list revision. Conditions from a
 * different revision or qualification must never consume each other's cap or
 * cooling window. */
export function authorizationDomain(mandate: Mandate, work: Work, item?: Pick<MonitorCandidate, "scope" | "observationOnly" | "revision">) {
  const scope = item?.scope ?? work.wakeScope ?? work.requestScope;
  const observationOnly = item?.observationOnly ?? !!work.observationOnly;
  const revision = item?.revision ?? work.revision;
  return [
    mandate.id,
    revision,
    scope?.pool ?? "default",
    observationOnly ? "observation" : "eligible",
    work.tradeListRevision ?? "trade-list-unknown",
  ].join("|");
}

function domainKey(mandate: Mandate, work: Work, item: MonitorCandidate) {
  return authorizationDomain(mandate, work, item);
}

export function monitorGroupKey(mandate: Mandate, work: Work, item: MonitorCandidate) {
  return [domainKey(mandate, work, item), productOf(item) ?? "unknown", effectiveInterval(item) ?? "unknown"].join("|");
}

function normalizedRule(rule: Condition["rule"]) {
  if (!rule) return undefined;
  return [rule.metric, rule.window, rule.operator, rule.threshold];
}

/** Semantic identity used for de-duplication. Explanation text is excluded. */
export function monitorKey(mandate: Mandate, work: Work, item: MonitorCandidate) {
  const c = item.condition;
  return stable([
    domainKey(mandate, work, item),
    c.kind,
    productOf(item),
    effectiveInterval(item),
    c.at,
    c.deadline,
    c.price,
    c.direction,
    normalizedRule(c.rule),
    (c.and ?? []).map(normalizedRule).filter(Boolean).sort((a, b) => stable(a).localeCompare(stable(b))),
  ]);
}

function isMonitorRecord(w: Work) {
  return !!w.wake && !w.dependency && !w.dependencies?.length &&
    ["waiting", "ready", "done"].includes(w.state) &&
    ["price", "condition", "bar"].includes(w.wake.kind);
}

function fromWork(work: Work): StoredMonitor | undefined {
  if (!isMonitorRecord(work)) return;
  const condition = work.wake!;
  return {
    id: work.id,
    condition,
    scope: work.wakeScope,
    topic: work.topic,
    observationOnly: !!work.observationOnly,
    revision: work.revision,
    work,
    source: "existing",
    active: work.state === "waiting",
  };
}

function lastTriggeredAt(monitor: StoredMonitor) {
  const work = monitor.work;
  // wakeCause is written only after a condition is reached. A waiting monitor
  // without it has not consumed the cooldown window yet.
  return work.wakeCause ? Math.max(work.finished ?? 0, work.wakeAfter ?? 0, work.at) : 0;
}

function comparablePrice(mandate: Mandate, a: StoredMonitor, b: StoredMonitor) {
  const ca = a.condition, cb = b.condition;
  if (ca.kind !== "price" || cb.kind !== "price" || ca.product !== cb.product ||
      ca.direction !== cb.direction || ca.price == null || cb.price == null) return false;
  if (domainKey(mandate, a.work, a) !== domainKey(mandate, b.work, b) ||
      effectiveInterval(a) !== effectiveInterval(b)) return false;
  const base = Math.min(Math.abs(ca.price), Math.abs(cb.price));
  return base > 0 && Math.abs(ca.price - cb.price) / base < MIN_COMPARABLE_PRICE_DISTANCE;
}

function candidateFrom(item: MonitorCandidate, owner: Work): StoredMonitor {
  return {...item, work: owner, source: "proposed"};
}

/** Evaluate a complete post-edit monitor set. Existing monitors are read from
 * the mandate, then replacement/cancellation IDs are applied before caps,
 * price spacing and cooldown are checked. */
export function evaluateMonitorPolicy(input: MonitorPolicyInput): MonitorPolicyDecision {
  const {mandate, work, candidates} = input;
  const nowMs = input.nowMs ?? Date.now();
  const currentRevision = work.revision;
  const history = mandate.work.filter(isMonitorRecord).map(row => fromWork(row)).filter((row): row is StoredMonitor => !!row &&
    row.work.revision === currentRevision && row.work.id !== work.id);
  const existing = history.filter(row => row.active);
  const byId = new Map(history.map(row => [row.id!, row]));
  const replaced = new Set(candidates.filter(c => c.id).map(c => c.id!));
  const retained = existing.filter(row => !replaced.has(row.id!));
  const proposed = candidates.filter(c => !c.cancel).map(c => candidateFrom(c, work));
  const all = [...retained, ...proposed];
  const reasons: string[] = [];
  const groups = new Map<string, MonitorPolicyGroup>();
  const duplicateOf: Record<number, string> = {};

  for (const [index, candidate] of candidates.entries()) {
    if (candidate.cancel) continue;
    const duplicate = retained.find(row => monitorKey(mandate, row.work, row) === monitorKey(mandate, work, candidate));
    if (duplicate?.id) duplicateOf[index] = duplicate.id;

    const previous = candidate.id ? byId.get(candidate.id) : undefined;
    if (candidate.id && !previous) {
      reasons.push(`monitor[${index}] references an unknown monitor`);
      continue;
    }
    const last = history.filter(row => monitorKey(mandate, row.work, row) === monitorKey(mandate, work, candidate))
      .reduce((latest, row) => Math.max(latest, lastTriggeredAt(row)), 0);
    if (last > 0 && nowMs - last < MONITOR_COOLDOWN_MS && !candidate.cancel) {
      reasons.push(`monitor[${index}] is inside the 900 second cooldown`);
    }
  }

  for (const item of all) {
    const product = productOf(item);
    if (!product) continue;
    const key = monitorGroupKey(mandate, item.work, item);
    const group = groups.get(key) ?? {
      key,
      product,
      interval: effectiveInterval(item),
      observationOnly: !!item.observationOnly,
      revision: revisionOf(item, currentRevision),
      active: 0,
      proposed: 0,
      overflow: false,
    };
    if (item.condition.kind === "condition") {
      group.active++;
      if (item.source === "proposed") group.proposed++;
    }
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    const existingCount = retained.filter(item => monitorGroupKey(mandate, item.work, item) === group.key &&
      item.condition.kind === "condition").length;
    const hasAddition = group.proposed > 0;
    const over = group.active > MAX_CONDITION_MONITORS_PER_PRODUCT &&
      all.filter(item => monitorGroupKey(mandate, item.work, item) === group.key)
        .some(item => item.condition.kind === "condition");
    group.overflow = over || existingCount > MAX_CONDITION_MONITORS_PER_PRODUCT;
    if (group.overflow && hasAddition)
      reasons.push(`product ${group.product} already exceeds the condition-monitor cap`);
  }

  const comparable = all.filter(item => item.condition.kind === "price");
  for (let i = 0; i < comparable.length; i++) for (let j = i + 1; j < comparable.length; j++) {
    if (comparablePrice(mandate, comparable[i], comparable[j])) {
      reasons.push(`price monitors for ${productOf(comparable[i])} are closer than 0.35%`);
      i = comparable.length;
      break;
    }
  }

  const byKey = new Map<string, StoredMonitor>();
  for (const item of retained) byKey.set(monitorKey(mandate, item.work, item), item);
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.cancel) continue;
    const key = monitorKey(mandate, work, candidate);
    if (byKey.has(key)) duplicateOf[index] = byKey.get(key)!.id!;
    byKey.set(key, candidateFrom(candidate, work));
  }

  return {allowed: reasons.length === 0, reasons: [...new Set(reasons)], groups: [...groups.values()], duplicateOf};
}

/** Small pure helper used by tests and callers that already have a count. */
export function monitorCap(active: number, next: number) {
  return next <= MAX_CONDITION_MONITORS_PER_PRODUCT || (active > MAX_CONDITION_MONITORS_PER_PRODUCT && next < active);
}

export function cooling(lastMs: number, nowMs: number) {
  return nowMs - lastMs < MONITOR_COOLDOWN_MS;
}
