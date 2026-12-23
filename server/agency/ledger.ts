import {assetKey} from "../../shared/investment-scope.ts";
import type {Observation} from "../../shared/agency.ts";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { canRun, currentDecision, revisionPolicy, restrictionText, disciplines, sources, styles, type Attachment, type Mandate, type Profile, type Receipt, type Summary, type Work } from "../../shared/agency.ts";
import { EFFORT_LEVELS } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { HostIssues } from "../host/repair-coordination.ts";

export const id = () => randomUUID();
export const selection = z.object({
  instanceId: z.string().min(1), model: z.string().min(1), effort: z.enum(EFFORT_LEVELS).optional(), variant: z.string().optional(),
});
const timestamp = z.number().int().positive();
export const market = z.object({
  pool: z.string().min(1), products: z.array(z.string().min(1)).transform(a => [...new Set(a)]),
  interval: z.union([z.literal(60), z.literal(180), z.literal(300), z.literal(900), z.literal(3600), z.literal(14400), z.literal(86400)]),
  lookback: z.number().int().min(1).max(2000), include: z.array(z.enum(sources)),
  required: z.array(z.enum(sources)), feeBps: z.number().nonnegative().nullish(), slippageBps: z.number().nonnegative().nullish(),
}).refine(v => v.required.every(k => v.include.includes(k)), "必看项需要在允许范围内");
export const topic = z.object({account:z.number(),chat:z.number(),topic:z.number().optional(),title:z.string()});
export const profileSchema = z.object({
  goal: z.string().trim().min(1), agent: z.string().min(1), constraints: z.string().default(""),
  style:z.enum(styles).optional(),
  assessmentScope:z.enum(["ACCOUNT","BINANCE_UM"]).optional(),
  timezone: z.string().default("Asia/Singapore"), due: timestamp.optional(), until: timestamp.optional(),
  quietUntil: timestamp.optional(), reserve: z.number().min(0).max(1).optional(),
  reserveUsd: z.number().nonnegative().optional(), reserveUntil: timestamp.optional(),
  sharedWith: z.uuid().optional(), market: market.optional(), memory: z.boolean().default(true),
  delivery: topic.optional(),
});
export const creation = z.object({
  domain: z.enum(disciplines), profile: profileSchema, event: z.string().min(1), once:z.boolean().optional(), override: selection.optional(),
}).refine(input => Boolean(input.profile.market) === (input.domain === "investment"), "投资委托必须指定资金池");
export const current = (m: Mandate) => m.revisions.at(-1)!;
export const latest = currentDecision;

// A scan may concern several subjects. Only an unambiguous match supplies the current hypothesis.
export function topicFocus(m:Mandate,w:Work,obs?:Observation) {
  const events=new Set(w.hit?[w.hit.product]:w.scanEvents?.flatMap(e=>e.products));
  const assets=new Set(obs?.instruments.filter(i=>!events.size || events.has(i.product.id)).map(i=>assetKey(i.product)));
  const candidates=w.once || w.revisit || w.scenario?[]:(m.topics??[]).filter(t=>
    ["active","waiting"].includes(t.status) && (w.topic?t.id===w.topic:assets.has(t.asset)));
  return {candidates,topic:candidates.length===1?candidates[0]:undefined};
}
export const unresolved = (w: Work) => !["done","cancelled"].includes(w.state);

export function receipt(m: Pick<Mandate,"receipts">, w: Work, row: Omit<Receipt,"id"|"at"|"work">) {
  const item: Receipt = { ...row, id: id(), at: Date.now(), work: w.id };
  m.receipts.push(item);
  return item;
}

export function enqueue(m: Mandate, event: string, task: string, options: Partial<Work> = {}) {
  const old = m.work.find(w => w.event === event);
  if (old) return old;
  const deliveryRepair=options.stage==="repair" && m.status==="paused" && m.work.some(a=>a.id===options.parent && a.state==="done");
  if (!deliveryRepair && !canRun(m,options)) throw new Error("委托已暂停或结束");
  const w: Work = { id: id(), at: Date.now(), revision: current(m).version, event, task, state: "ready", ...options };
  m.work.push(w);
  receipt(m, w, { kind: "event", action: task, status: "accepted", ref: event });
  return w;
}

export function cancelActive(m: Mandate) {
  for (const w of m.work.filter(unresolved)) {
    if (w.state !== "unknown") { w.state = "cancelled"; w.finished = Date.now(); }
  }
  if (m.delivery?.state === "scheduled") m.delivery.state = "cancelled";
  if(m.pendingDeliveries)m.pendingDeliveries=m.pendingDeliveries.filter(d=>d.state!=="scheduled");
}

export function revise(m: Mandate, profile: Profile, reason: string, now: number, useAccount=false) {
  if(m.domain==="investment"){
    if(useAccount && restrictionText(profile))throw new Error("目标或其他约束仍要求观察，请先核对原文");
    const executionPolicy=revisionPolicy(current(m).profile,profile,useAccount);
    profile={...profile,executionPolicy};
    if(useAccount)reason="本人改为按账户边界执行 · "+reason;
  }
  cancelActive(m);
  delete m.scan;
  m.signalSince=now;
  m.revisions.push({ version: current(m).version + 1, at: now, profile, reason });
}

export function question(m: Mandate, w: Work, text: string, view?: string) {
  const q = { id: id(), event: w.event, text, at: Date.now(), view };
  m.questions.push(q);
  w.question = q.id;
  return q;
}

export function attach(m: Mandate, w: Work, name: string, body: string, original?: string) {
  const file: Attachment = { id: id(), at: Date.now(), name, body,
    sha256: createHash("sha256").update(body).digest("hex"), original };
  const existing = m.attachments.find(a => a.sha256 === file.sha256 && a.name === file.name);
  if (!existing) m.attachments.push(file);
  (w.attached ??= []).push(existing?.id ?? file.id);
}

export function newLedger(dataDir: string) {
  const root = join(dataDir, "mandates");
  const objects = join(root, "objects");
  const entries = new Map<string, Mandate>();
  mkdirSync(objects, { recursive: true });
  for (const name of readdirSync(root)) {
    if (!name.endsWith(".json")) continue;
    const m: Mandate = JSON.parse(readFileSync(join(root, name), "utf8"));
    for(const k of m.knowledge)if(k.state==="pending")k.state="unconfirmed";
    entries.set(m.id, m);
  }
  let host:HostIssues|undefined;
  const hostPath=(owner:number)=>join(dataDir,"host-repairs-"+owner+".json");
  function hostIssues(owner:number):HostIssues{
    if(host?.owner===owner)return host;
    const file=hostPath(owner);
    host=existsSync(file)?JSON.parse(readFileSync(file,"utf8")) as HostIssues:
      {domain:"host",id:"repairs",owner,recent:[],work:[],receipts:[]};
    return host;
  }
  function save(m: Mandate|HostIssues) {
    if(m.domain==="host"){
      writeFileAtomic(hostPath(m.owner),JSON.stringify(m),{mode:0o600});
      return;
    }
    m.updated = Date.now();
    writeFileAtomic(join(root, m.id+".json"), JSON.stringify(m), { mode: 0o600 });
    entries.set(m.id, m);
  }
  function artifact(value: unknown) {
    const json = JSON.stringify(value);
    const key = createHash("sha256").update(json).digest("hex");
    const path = join(objects, key);
    if (!existsSync(path)) writeFileAtomic(path, json, { mode: 0o600 });
    return key;
  }
  function read<T>(key: string): T {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("原件编号无效");
    return JSON.parse(readFileSync(join(objects,key), "utf8")) as T;
  }
  const all = () => [...entries.values()].sort((a,b) => b.updated-a.updated);
  function summary(m: Mandate): Summary {
    const view=latest(m);
    const latestScope=view && (m.work.find(w=>w.id===view.work)?.context ??
      m.revisions.find(c=>c.version===view.revision)?.profile.market);
    const judged=(r:Receipt)=>r.kind==="model" && r.source!=="cli" && !["intake","delegate","repair"].includes(r.trigger??"");
    const success=m.receipts.findLast(r=>judged(r) && r.status==="received");
    const failure=m.receipts.findLast(r=>judged(r) && !["requested","received","done"].includes(r.status));
    const pending=m.work.filter(w=>unresolved(w) && !w.stage && w.revision===current(m).version);
    const retry=pending.filter(w=>w.retryAfter).sort((a,b)=>a.retryAfter!-b.retryAfter!)[0];
    return { id: m.id, domain: m.domain, status: m.status, created: m.created, updated: m.updated,
      inference:{success:success?.at,failure:failure?.at,error:failure?.status,retry:retry?.retryAfter,
        pending:pending.filter(w=>w.problem || w.state==="blocked" || w.state==="unknown").length},
      pendingRepairs:m.work.filter(w=>w.repair?.status==="pending").map(w=>({id:w.id,problem:w.repair!.problem})),
      onceCompleted:m.status==="paused" && m.work.some(w=>w.once && w.state==="done" && w.id===view?.work),
      topics:m.topics, scan:m.scan, current: current(m), active: m.work.findLast(unresolved), latest:view, latestScope,
      tasks: m.work.length, questions: m.questions.filter(q=>!q.disposition).length };
  }
  const persisted=(key:string):Mandate=>JSON.parse(readFileSync(join(root,key+".json"),"utf8"));
  return { all, save, summary, artifact, read, persisted, hostIssues, get: (key: string) => entries.get(key) };
}
export type Ledger = ReturnType<typeof newLedger>;
