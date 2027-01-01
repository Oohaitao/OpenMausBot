import type { Condition, Mandate, MarketContext, ResearchTopic, Work } from "../../shared/agency.ts";

// A version-bound market watch cannot wake a replacement hypothesis. Timers and
// independent protection work retain their separate review obligations.
export function currentMarketWatch(topics:ResearchTopic[]|undefined,w:Work){
  if(!w.topic || !w.wake || w.riskReview || w.trigger==="risk" || !["price","condition","bar"].includes(w.wake.kind))return true;
  const t=topics?.find(t=>t.id===w.topic);
  return !!t && ["active","waiting"].includes(t.status) && t.version===w.topicVersion && t.questionId===w.question;
}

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
  question?: string;
  topicVersion?: number;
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
  canReuse?: (prior:Work)=>boolean;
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
  /** Only the follow-up is redundant. No other constraint failed. */
  deferredReason?: "monitor_cooldown" | "monitor_duplicate";
  reasons: string[];
  groups: MonitorPolicyGroup[];
  duplicateOf: Record<number, string>;
};

type StoredMonitor = MonitorCandidate & { work: Work; source: "existing" | "proposed" };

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

export function monitorGroupKey(mandate: Mandate, work: Work, item: MonitorCandidate) {
  return [authorizationDomain(mandate, work, item), productOf(item) ?? "unknown", effectiveInterval(item) ?? "unknown"].join("|");
}

function rules(c: Condition) {
  // Quant converts above/below into inclusive one-bar close thresholds.
  if (c.kind === "price") return [stable(["close",1,c.direction === "above" ? "gte" : "lte",c.price])];
  return [...new Set([c.rule, ...c.and ?? []].flatMap(r =>
    r ? [stable([r.metric, r.window, r.operator, r.threshold])] : []))].sort();
}

export function monitorKey(mandate: Mandate, work: Work, item: MonitorCandidate) {
  const c = item.condition;
  return stable([monitorGroupKey(mandate, work, item), counted(c) ? "condition" : c.kind, rules(c)]);
}

// Reuse the same predicate for the projected count and the eventual enqueue.
// A different question, incomplete old window or different deadline still needs its own watch.
export function reusableMonitor(m: Mandate, prior: Work, work: Work, candidate: MonitorCandidate, at: number) {
  if (!prior.wake || prior.state !== "waiting" || prior.dependency || prior.dependencies?.length ||
      prior.topic !== candidate.topic || prior.topicVersion !== candidate.topicVersion || prior.question !== candidate.question ||
      stable(prior.wakeScope) !== stable(candidate.scope)) return false;
  const old = fromWork(prior);
  if (authorizationDomain(m, prior, old) !== authorizationDomain(m, work, candidate)) return false;
  const {condition: c, scope} = candidate;
  if (!scope || !["price", "condition", "bar"].includes(c.kind)) return stable(prior.wake) === stable(c);
  const through = Math.max(prior.checkedThrough ?? 0, (prior.wakeAfter ?? prior.at) / 1000);
  return Math.floor(through / scope.interval) >= Math.floor(at / 1000 / scope.interval) &&
    prior.wake.at === c.at && prior.wake.deadline === c.deadline &&
    monitorKey(m, prior, old) === monitorKey(m, work, candidate);
}

function fromWork(work: Work): StoredMonitor {
  return {id:work.id, condition:work.wake!, scope:work.wakeScope, topic:work.topic,
    question:work.question, topicVersion:work.topicVersion, observationOnly:!!work.observationOnly,
    revision:work.revision, work, source:"existing"};
}

function counted(c: Condition) {
  return c.kind === "price" || c.kind === "condition";
}

function closeLevel(c:Condition) {
  if(c.kind==="price" && c.price!=null) return {price:c.price,direction:c.direction};
  if(c.kind!=="condition" || c.rule?.metric!=="close" || c.rule.window!==1 || c.and?.length)return;
  return {price:c.rule.threshold,direction:c.rule.operator.startsWith("g")?"above":"below"};
}

function comparablePrice(mandate: Mandate, a: StoredMonitor, b: StoredMonitor) {
  const ca = closeLevel(a.condition), cb = closeLevel(b.condition);
  if (!ca || !cb || ca.direction !== cb.direction) return false;
  if (monitorGroupKey(mandate, a.work, a) !== monitorGroupKey(mandate, b.work, b)) return false;
  const base = Math.min(Math.abs(ca.price), Math.abs(cb.price));
  return base > 0 && Math.abs(ca.price - cb.price) / base + Number.EPSILON < MIN_COMPARABLE_PRICE_DISTANCE;
}

/** Project replacements, cancellations and reuses before enforcing the cap. */
export function evaluateMonitorPolicy({mandate, work, candidates, canReuse, nowMs = Date.now()}: MonitorPolicyInput): MonitorPolicyDecision {
  const history = mandate.work.filter(w => w.revision === work.revision && w.wake).map(fromWork);
  const existing = history.filter(row => row.work.state === "waiting" && !row.work.dependency && !row.work.dependencies?.length);
  const byId = new Map(existing.map(row => [row.id!, row]));
  const replaced = new Set(candidates.flatMap(c => c.id ? [c.id] : []));
  const retained = existing.filter(row => !replaced.has(row.id!) && currentMarketWatch(mandate.topics,row.work));
  const all = [...retained];
  const reasons = new Set<string>();
  let cooldown=false, equivalent=false, otherFailure=false;
  const groups = new Map<string, MonitorPolicyGroup>();
  const previousCounts = new Map<string, number>();
  const duplicateOf: Record<number, string> = {};
  const edited = new Set<string>();
  for (const item of existing) {
    if (!counted(item.condition)) continue;
    const key = monitorGroupKey(mandate, item.work, item);
    previousCounts.set(key, (previousCounts.get(key) ?? 0) + 1);
  }
  const hits = new Map<string, number>();
  if (candidates.some(c => !c.cancel && counted(c.condition))) {
    const triggered = new Map(mandate.receipts.filter(r => r.kind === "event" && r.status === "triggered").map(r => [r.work, r.at]));
    for (const old of history) {
      const w = old.work;
      if (w.wakeCause !== "market" || !counted(old.condition)) continue;
      const key = monitorKey(mandate, w, old);
      const time = triggered.get(w.id) ?? w.finished ?? (w.hit && w.hit.available_at * 1000) ?? w.at;
      hits.set(key, Math.max(time, hits.get(key) ?? 0));
    }
  }

  for (const [index, candidate] of candidates.entries()) {
    if (candidate.id) {
      const old = byId.get(candidate.id);
      if (!old || edited.has(candidate.id)) {
        otherFailure=true;
        reasons.add(`monitor[${index}] references an inactive or repeated monitor`);
        continue;
      }
      edited.add(candidate.id);
    }
    if (candidate.cancel || !counted(candidate.condition)) continue;
    const subject = mandate.topics?.find(t => t.id === candidate.topic);
    const item: StoredMonitor = {...candidate, question:candidate.question ?? subject?.questionId,
      topicVersion:candidate.topicVersion ?? subject?.version, work, source:"proposed"};
    const duplicate = all.find(row => row.source === "existing"
      ? reusableMonitor(mandate, row.work, work, item, nowMs) && (!canReuse || canReuse(row.work))
      : row.topic === item.topic && row.question === item.question && row.topicVersion === item.topicVersion &&
        row.condition.deadline === item.condition.deadline && row.condition.at === item.condition.at &&
        stable(row.scope) === stable(item.scope) && monitorKey(mandate, work, row) === monitorKey(mandate, work, item));
    if (duplicate) {
      if (duplicate.source === "existing") duplicateOf[index] = duplicate.id!;
      continue;
    }
    const last = hits.get(monitorKey(mandate, work, item));
    if (last !== undefined && cooling(last, nowMs)) {
      cooldown=true;
      reasons.add(`monitor[${index}] is inside the 900 second cooldown`);
    }
    for (const other of all) if(comparablePrice(mandate, other, item)){
      if(other.topic===item.topic && other.topicVersion===item.topicVersion && other.question===item.question &&
        stable(other.scope)===stable(item.scope) && monitorKey(mandate,other.work,other)===monitorKey(mandate,work,item))equivalent=true;
      else otherFailure=true;
      reasons.add(`price monitors for ${productOf(item)} are closer than 0.35%`);
    }
    all.push(item);
  }

  for (const item of all) {
    const product = productOf(item);
    if (!product || !counted(item.condition)) continue;
    const key = monitorGroupKey(mandate, item.work, item);
    const group = groups.get(key) ?? {
      key, product, interval:effectiveInterval(item), observationOnly:!!item.observationOnly,
      revision:revisionOf(item, work.revision), active:0, proposed:0, overflow:false,
    };
    group.active++;
    if (item.source === "proposed") group.proposed++;
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.overflow = group.active > MAX_CONDITION_MONITORS_PER_PRODUCT;
    if (group.proposed && !monitorCap(previousCounts.get(group.key) ?? 0, group.active)){
      otherFailure=true;
      reasons.add(`product ${group.product} already exceeds the condition-monitor cap`);
    }
  }
  const deferredReason=otherFailure?undefined:cooldown?"monitor_cooldown":equivalent?"monitor_duplicate":undefined;
  return {allowed: !reasons.size, deferredReason, reasons:[...reasons], groups:[...groups.values()], duplicateOf};
}

export function monitorCap(active: number, next: number) {
  return next <= MAX_CONDITION_MONITORS_PER_PRODUCT || (active > MAX_CONDITION_MONITORS_PER_PRODUCT && next < active);
}

export function cooling(lastMs: number, nowMs: number) {
  return nowMs - lastMs < MONITOR_COOLDOWN_MS;
}
