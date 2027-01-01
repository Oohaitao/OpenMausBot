import {judgmentAvailable,judgmentHealth} from "./judgment-health.ts";
import {assetKey} from "../../shared/investment-scope.ts";
import type {Observation} from "../../shared/agency.ts";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { digest, installMandateDatabase, MandateDatabase } from "./mandate-db.ts";
import { checkedSource, sourceVersion } from "./legacy-source.ts";
import { committedResults, ExpiredTimeline, readableMandate, resultVersions } from "./result-view.ts";
import { join } from "node:path";
import { z } from "zod";
import { canRun, currentDecision, revisionPolicy, restrictionText, disciplines, sources, styles, type Attachment, type Mandate, type Profile, type Receipt, type Report, type Summary, type Work } from "../../shared/agency.ts";
import { EFFORT_LEVELS } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { HostIssues } from "../host/repair-coordination.ts";
import type { NoticeCursor } from "./delivery-proof.ts";

export const id = () => randomUUID();
export const selection = z.object({
  instanceId: z.string().min(1), model: z.string().min(1), effort: z.enum(EFFORT_LEVELS).optional(), variant: z.string().optional(),
});
const optionalStyle=z.enum(styles).nullish().transform(value=>value??undefined);
export const defaultsSchema=z.object({style:optionalStyle,agent:z.string(),model:selection.optional(),tradeListRevision:z.number().int().nonnegative().optional(),
  tradeList:z.array(z.string().min(1)).transform(ids=>[...new Set(ids)]).optional()});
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
  style:optionalStyle,
  assessmentScope:z.enum(["ACCOUNT","BINANCE_UM"]).optional(),
  timezone: z.string().default("Asia/Singapore"), due: timestamp.optional(), until: timestamp.optional(),
  quietUntil: timestamp.optional(), reserve: z.number().min(0).max(1).optional(),
  reserveUsd: z.number().nonnegative().optional(), reserveUntil: timestamp.optional(),
  sharedWith: z.uuid().optional(), market: market.optional(), memory: z.boolean().default(true),
  delivery: topic.optional(),
});
export const creation = z.object({
  domain: z.enum(disciplines), profile: profileSchema, event: z.string().min(1), once:z.boolean().optional(), override: selection.optional(),
}).refine(input => Boolean(input.profile.market) === (input.domain === "investment"), "投资委托必须指定资金池")
  .refine(input=>!input.profile.sharedWith || input.domain==="life","仅生活委托可关联投资现金底线");
export const current = (m: Mandate) => m.revisions.at(-1)!;
export const latest = currentDecision;

// A scan may concern several subjects. Only an unambiguous match supplies the current hypothesis.
export function topicFocus(m:Mandate,w:Work,obs?:Observation) {
  const events=new Set(w.hit?[w.hit.product]:w.scanEvents?.flatMap(e=>e.products));
  const assets=new Set(obs?.instruments.filter(i=>!events.size || events.has(i.product.id)).map(i=>assetKey(i.product)));
  const candidates=w.once || w.revisit || w.scenario?[]:(m.topics??[]).filter(t=>
    ["active","waiting"].includes(t.status) && (w.topic?t.id===w.topic:assets.has(t.asset) || !!t.questionId && w.anchors?.includes(t.questionId)));
  return {candidates,topic:candidates.length===1?candidates[0]:undefined};
}
// This is a projection of existing receipts. It does not poll the venue or resend anything.
export function operationStatus(m:Mandate,now=Date.now()) {
  const view=latest(m),profile=current(m).profile;
  const last=m.scan?.at || (view?.revision===current(m).version?view.at:undefined);
  const missed=last && now-last>(Math.max(300,profile.market?.interval??900)+60)*1000;
  const tracking=m.status==="closed" || profile.until && profile.until<=now?"已结束":
    m.status==="paused"?"已暂停":m.scan?.error?"巡查有缺口":missed?"巡查已延迟":
    m.scan?.at?"持续巡查中":view?"等待首次巡查":"等待首次判断";
  const deliveries=new Map<string,{status:string;work:string}>();
  for(const row of m.receipts){
    if(!row.ref || !(row.kind==="message" && (row.action==="Telegram" || row.ref.startsWith("live-")) ||
       row.kind==="event" && row.status==="silent"))continue;
    deliveries.set(row.ref,{status:row.status,work:row.work});
  }
  const uncertain=[...deliveries.values()].filter(d=>d.status==="unknown");
  const queued=[m.delivery,...m.pendingDeliveries??[]].find(d=>d && d.view===view?.id);
  const state=view && (deliveries.get(view.id)?.status??queued?.state);
  const labels:Record<string,string>={scheduled:"等待投递",pending:"投递中",sending:"投递中",sent:"已送达 Telegram",
    failed:"投递失败",unknown:"送达未知",silent:"仅记账",cancelled:"已取消"};
  const delivery=!view?"暂无判断":state?labels[state]??"待核实":profile.delivery?"未见投递回执":"仅 Web";
  // A receipt covers its own order only. It cannot establish protection for unrelated or external positions.
  const lastEvent=m.views.flatMap(v=>v.executions??[]).reduce<NonNullable<Report["executions"]>[number]|undefined>(
    (last,e)=>!last || e.event>last.event?e:last,undefined);
  const lastOrder=m.views.findLast(v=>v.execution && !["OBSERVATION","REJECTED"].includes(v.execution.status));
  const orders=lastEvent && lastEvent.at>=(lastOrder?.at??0)?lastEvent.result:lastOrder?.execution;
  const flags=[...view?.risk?.warnings??[],...view?.risk?.blockers??[]];
  const protection=orders?.status==="TRIPPED"?"执行熔断，核对保护":orders?.status==="PENDING"?"订单待核对":
    flags.includes("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE")?"条件单读取不全":
    flags.includes("POSITION_PROTECTION_UNVERIFIED")?"持仓保护待核实":
    orders?.status==="STOPPED"?"最近回执为止损成交":
    orders?.status==="TAKE_PROFIT"?"最近回执为止盈成交":
    orders?.orders.some(o=>o.state==="PROTECTED" && o.stopOrder)?"最近回执含止损单":"暂无保护确认回执";
  const judgment=tracking==="已暂停" || tracking==="已结束"?undefined:judgmentHealth(m,current(m).version,now);
  const healthy=judgmentAvailable(tracking,judgment);
  return {tracking,judgment,healthy,delivery,protection,unknown:uncertain.length,uncertainWork:uncertain.at(-1)?.work};
}

export const unresolved = (w: Work) => !["done","cancelled"].includes(w.state);

export type WorkClock={now:()=>number;id:()=>string};
export const hostClock:WorkClock={now:()=>Date.now(),id};

export function receipt(m: Pick<Mandate,"receipts">, w: Work, row: Omit<Receipt,"id"|"at"|"work">,clock=hostClock) {
  const item: Receipt = { ...row, id: clock.id(), at: clock.now(), work: w.id };
  m.receipts.push(item);
  return item;
}

export function enqueue(m: Mandate, event: string, task: string, options: Partial<Work> = {}, clock=hostClock) {
  const old = m.work.find(w => w.event === event);
  if (old) return old;
  const deliveryRepair=options.stage==="repair" && m.status==="paused" && m.work.some(a=>a.id===options.parent && a.state==="done");
  if (!deliveryRepair && !canRun(m,options)) throw new Error("委托已暂停或结束");
  const w: Work = { id: clock.id(), at: clock.now(), revision: current(m).version, event, task, state: "ready", ...options };
  m.work.push(w);
  receipt(m, w, { kind: "event", action: task, status: "accepted", ref: event },clock);
  return w;
}

export function cancelActive(m: Mandate) {
  for (const w of m.work.filter(unresolved)) {
    if (w.state !== "unknown") { w.state = "cancelled"; w.finished = Date.now(); }
  }
  for(const d of [m.delivery,...m.pendingDeliveries??[]]){
    if(d?.state!=="scheduled")continue;
    d.state="cancelled";
    const view=m.views.find(v=>v.id===d.view);
    const w=view && m.work.find(w=>w.id===view.work && w.revision===view.revision);
    if(w)receipt(m,w,{kind:"event",action:"Unsent reminder cancelled",status:"cancelled",ref:d.view});
  }
  if(m.pendingDeliveries)m.pendingDeliveries=m.pendingDeliveries.filter(d=>d.state!=="cancelled");
}

export function stopMandate(m:Mandate,action:"pause"|"close",event:string,note:string) {
  if(m.status==="closed" || m.work.some(w=>w.event===event))return;
  cancelActive(m);
  const at=Date.now();
  const task=note || (action==="pause"?"Pause mandate":"End mandate");
  const w:Work={id:id(),event,task,at,revision:current(m).version,state:"done",finished:at,trigger:action};
  m.work.push(w);
  m.status=action==="pause"?"paused":"closed";
  receipt(m,w,{kind:"event",action:task,status:m.status,ref:event});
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

export function summarizeMandate(source: Mandate,related?:readonly Mandate[]): Summary {
  const m=readableMandate(source,related);
  const view=latest(m);
  const latestScope=view && (m.work.find(w=>w.id===view.work)?.context ??
    m.revisions.find(c=>c.version===view.revision)?.profile.market);
  const judged=(r:Receipt)=>r.kind==="model" && r.source!=="cli" && !["intake","triage","scout","delegate","repair"].includes(r.trigger??"");
  const operation=m.domain==="investment"?operationStatus(source):undefined;
  const success=operation?(operation.judgment??judgmentHealth(source,current(source).version,Date.now())).accepted:
    m.receipts.findLast(r=>judged(r) && r.status==="received")?.at;
  const failure=m.receipts.findLast(r=>judged(r) && !["requested","received","done"].includes(r.status));
  const pending=m.work.filter(w=>unresolved(w) && !w.stage && w.revision===current(m).version);
  const retry=pending.filter(w=>w.retryAfter).sort((a,b)=>a.retryAfter!-b.retryAfter!)[0];
  return { id: m.id, domain: m.domain, status: m.status, created: m.created, updated: m.updated,
    operation,
    history:m.domain==="investment"?resultVersions(source,related):undefined,
    inference:{success,failure:failure?.at,error:failure?.status,retry:retry?.retryAfter,
      pending:pending.filter(w=>w.problem || w.state==="blocked" || w.state==="unknown").length},
    pendingRepairs:m.work.filter(w=>w.repair?.status==="pending").map(w=>({id:w.id,problem:w.repair!.problem})),
    onceCompleted:m.status==="paused" && m.work.some(w=>w.once && w.state==="done" && w.id===view?.work),
    topics:m.topics, scan:m.scan, current: current(m), active: pending.find(w=>w.id===operation?.judgment?.work)??pending.at(-1), latest:view, latestScope,
    tasks: m.work.length, questions: m.questions.filter(q=>!q.disposition).length };
}

export function newLedger(dataDir: string) {
  const root = join(dataDir, "mandates");
  const objects = join(root, "objects");
  const entries = new Map<string, Mandate>();
  const databases=new Map<string,MandateDatabase>();
  const results=committedResults();
  const failed=new Set<string>();
  const legacy=new Map<string,ReturnType<typeof sourceVersion>>();
  const file=(key:string,suffix:string)=>{
    if(!/^[a-zA-Z0-9_-]+$/.test(key))throw new Error("Invalid mandate key");
    return join(root,key+suffix);
  };
  function checkSource(key:string){
    const previous=legacy.get(key);
    const checked=checkedSource(file(key,".json"),previous);
    if(checked && checked!==previous)legacy.set(key,checked);
    return checked?.hash??null;
  }
  mkdirSync(objects, { recursive: true });
  const names=readdirSync(root);
  const ids=new Set(names.filter(n=>n.endsWith(".json") || n.endsWith(".sqlite")).map(n=>n.slice(0,n.lastIndexOf("."))));
  for(const key of ids){
    const path=file(key,".json"),sqlite=file(key,".sqlite");
    const raw=existsSync(path)?readFileSync(path,"utf8"):undefined;
    if(raw!==undefined)legacy.set(key,sourceVersion(path,digest(raw)));
    let m:Mandate;
    if(existsSync(sqlite)){
      const db=new MandateDatabase(sqlite,checkSource(key));
      databases.set(key,db);
      m=db.persisted();
    }else m=JSON.parse(raw!);
    if(m.id!==key)throw new Error("Mandate key mismatch");
    for(const k of m.knowledge)if(k.state==="pending")k.state="unconfirmed";
    entries.set(m.id,m);
  }

  let host:HostIssues|undefined;
  const cursorPath=(owner:number)=>{
    if(!Number.isSafeInteger(owner) || owner<=0)throw new Error("Invalid notice owner");
    return join(dataDir,"live-notice-cursor-"+owner+".json");
  };
  function noticeCursor(owner:number):NoticeCursor|undefined {
    const path=cursorPath(owner);
    if(!existsSync(path))return;
    const value=JSON.parse(readFileSync(path,"utf8")) as NoticeCursor;
    if(value.owner!==owner || ![value.after,value.historicalThrough,value.retryAfter,value.checkedAt].every(n=>Number.isSafeInteger(n) && n>=0) ||
      value.after<value.historicalThrough || value.retryAfter>value.after || !Array.isArray(value.gaps))
      throw new Error("Invalid notice cursor");
    return value;
  }
  function saveNoticeCursor(state:NoticeCursor){
    writeFileAtomic(cursorPath(state.owner),JSON.stringify(state),{mode:0o600});
  }
  const hostPath=(owner:number)=>join(dataDir,"host-repairs-"+owner+".json");
  function hostIssues(owner:number):HostIssues{
    if(host?.owner===owner)return host;
    const file=hostPath(owner);
    host=existsSync(file)?JSON.parse(readFileSync(file,"utf8")) as HostIssues:
      {domain:"host",id:"repairs",owner,recent:[],work:[],receipts:[]};
    return host;
  }
  function save(m: Mandate|HostIssues,progress?:readonly Work[]) {
    if(m.domain==="host"){
      writeFileAtomic(hostPath(m.owner),JSON.stringify(m),{mode:0o600});
      return;
    }
    if(progress?.length && (m.status!=="active" || progress.some(w=>w.state!=="waiting" || !w.wake ||
      w.stage || w.dependency || w.dependencies?.length || w.revision!==current(m).version)))
      throw new Error("Monitor is no longer active");
    const updated=m.updated;
    const db=databases.get(m.id);
    if(!db && existsSync(file(m.id,".sqlite")))throw new Error("Mandate was migrated by another writer");
    m.updated=Date.now();
    try{
      if(db){checkSource(m.id);db.save(m,failed.has(m.id)?undefined:progress);}
      else if(m.domain==="investment" && (progress?.length ||
        m.work.some(w=>w.probeRevision!==undefined || w.checkedThrough!==undefined || w.probeGap || w.hit))){
        const db=installMandateDatabase(file(m.id,".sqlite"),m,()=>checkSource(m.id));
        databases.set(m.id,db);
      }else{
        const raw=JSON.stringify(m),path=file(m.id,".json");
        writeFileAtomic(path,raw,{mode:0o600});
        legacy.set(m.id,sourceVersion(path,digest(raw)));
      }
      entries.set(m.id,m);
      failed.delete(m.id);
    }catch(error){failed.add(m.id);m.updated=updated;throw error;}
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
    const raw=readFileSync(join(objects,key), "utf8");
    if(digest(raw)!==key)throw new Error("原件摘要与引用不匹配");
    return JSON.parse(raw) as T;
  }
  const all = () => [...entries.values()].sort((a,b) => b.updated-a.updated);
  const persisted=(key:string):Mandate=>{
    const db=databases.get(key);
    if(db){checkSource(key);return db.persisted();}
    if(existsSync(file(key,".sqlite")))throw new Error("Reload the migrated mandate");
    return JSON.parse(readFileSync(file(key,".json"),"utf8"));
  };
  function compatibilitySnapshot(key:string){
    checkSource(key);
    const db=databases.get(key);
    if(!db)throw new Error("No committed SQLite mandate");
    return db.compatibilitySnapshot();
  }
  function close(){for(const db of databases.values())db.close();}
  function presentation(m:Mandate){
    const db=databases.get(m.id);
    const baseline=checkSource(m.id);
    const watermark=db?.committedVersion()??m.updated;
    if(!db && (!baseline || existsSync(file(m.id,".sqlite"))))throw new ExpiredTimeline();
    const result=results(m,watermark,db?"sqlite/"+watermark:"json/"+baseline,()=>{
      if(db)return db.resultsAt(watermark);
      const raw=readFileSync(file(m.id,".json"),"utf8");
      if(digest(raw)!==baseline)throw new ExpiredTimeline();
      const item=JSON.parse(raw) as Mandate;
      if(item.updated!==watermark)throw new ExpiredTimeline();
      return item;
    });
    const related=all().filter(book=>book.id!==m.id && book.owner===m.owner && book.domain===m.domain);
    return {...result,related,pending:result.pending || failed.has(m.id),
      get visible(){return readableMandate(result.mandate,related);}};
  }
  return { all, save, summary:summarizeMandate, artifact, read, persisted, hostIssues, compatibilitySnapshot, close,noticeCursor,saveNoticeCursor,
    presentation,get: (key: string) => entries.get(key) };
}
export type Ledger = ReturnType<typeof newLedger>;
