import {supportedKnowledge,invalidateDependents} from "./knowledge-links.ts";
import { paperWork } from "./records.ts";
import { methodPair } from "./method-proof.ts";
import {accountEvidence,confirmAccount} from "./account-memory.ts";
import {isEnglishMemory} from "../memory-language.ts";
import { createHash } from "node:crypto";
import type { Knowledge, Mandate, MemoryEvidence, Observation, Report, Work } from "../../shared/agency.ts";
import {memoryFailure, paperDomain, type createSharedMemory} from "../shared-memory.ts";
import { memoryEpoch, memoryStartMs } from "../memory-epoch.ts";
import { current, id, receipt, type Ledger } from "./ledger.ts";
import {recallService} from "./recall.ts";
import { executionLessons, learned, synthesize, type Lesson } from "./learning.ts";
import type { Host } from "./host.ts";
import { signalLesson } from "./outcome.ts";
import { expirePrivateFact } from "./private-facts.ts";
import { evidenceReader, reportEvidenceDomain } from "./evidence-domain.ts";

export function capitalGap(v:Report) {
  return [...v.risk?.blockers??[],...v.risk?.missing??[],...v.preflight?.original.blockers??[],
    ...v.preflight?.original.missing??[]].some(code=>code.startsWith("CAPITAL_") || code==="EQUITY_UNAVAILABLE" ||
      code==="EXPOSURE_READ_INCOMPLETE");
}

type Memory = ReturnType<typeof createSharedMemory>;
export async function paperReceipt(client:Memory,trades:unknown) {
  if(!client.configured || !Array.isArray(trades))return;
  const trade=trades.find(t=>t?.gbrain_sync_status==="synced" && typeof t.trade_id==="string" && t.gbrain_fact_id);
  if(!trade)return;
  // The simulator uses UUIDv5(NAMESPACE_URL, "nautilus-sim:trade:" + trade_id) for its GBrain write.
  const bytes=createHash("sha1").update(Buffer.from("6ba7b8119dad11d180b400c04fd430c8","hex"))
    .update("nautilus-sim:trade:"+trade.trade_id).digest();
  bytes[6]=(bytes[6]&15)|80;
  bytes[8]=(bytes[8]&63)|128;
  const hex=bytes.subarray(0,16).toString("hex");
  const request=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
  const receipt=await client.factReceipt(request,paperDomain).catch(()=>undefined);
  return {trade:trade.trade_id,fact:String(trade.gbrain_fact_id),
    status:receipt?.id===String(trade.gbrain_fact_id)?"write_confirmed":"unconfirmed"};
}

export function knowledgeBase(ledger: Ledger, client: Memory, host?:Host) {
  const state = () => !client.configured ? "unavailable" : client.writable ? "ready" : "read_only";
  // Only an account-scoped identifier or the personal subject leaves the ledger.
  function entity(m: Mandate) {
    const scope = current(m).profile.market?.pool ?? m.id;
    return "openmausbot-" + createHash("sha256").update(memoryEpoch+":"+m.domain+":"+scope).digest("hex").slice(0,28);
  }
  const sharedEntity=(layer:MemoryEvidence["layer"])=>"openmausbot/memory/"+layer.toLowerCase().replaceAll("_","-")+"/investment-"+memoryEpoch;
  const owned = (m: Mandate, k: Knowledge) => k.epoch === memoryEpoch && k.at >= memoryStartMs &&
    (k.evidence?.domain==="shared"?m.domain==="investment" && k.entity===sharedEntity(k.evidence.layer):k.entity===entity(m)) &&
    k.state === "committed" && !k.withdrawn && !!k.remote;
  const visible = (m: Mandate, k: Knowledge) => owned(m,k) && !k.reviewRequired;

  function candidatesFor(m:Mandate) {
    const entries=ledger.all().filter(other=>other.owner===m.owner && other.domain===m.domain);
    if(m.domain!=="investment")return supportedKnowledge(entries,k=>visible(m,k));
    // Re-evaluate legacy facts before recall. Keep the originals and withdrawal path intact.
    const eligible=new Set<Knowledge>();
    for(const entry of entries){
      if(!entry.knowledge.length)continue;
      const domain=evidenceReader(entry,entries);
      const views=new Map(entry.views.map(v=>[v.id,v]));
      for(const k of entry.knowledge)
        if(visible(m,k) && domain(views.get(k.view),k.evidence)==="live")eligible.add(k);
    }
    return supportedKnowledge(entries,k=>eligible.has(k));
  }
  const recall=recallService(ledger,client,host,candidatesFor);

  async function withdraw(m: Mandate, k: Knowledge, reason: string,seen=new Set<string>()) {
    if(seen.has(k.id))return;
    seen.add(k.id);
    if (k.epoch !== memoryEpoch || k.at < memoryStartMs || !k.remote) throw new Error("该记忆仅供历史查询");
    if (k.state === "withdrawn") return;
    // Revoke visibility before any network call, including all dependent principles.
    k.withdrawn ??= Date.now();
    k.reason ??= reason;
    k.withdrawalRequest ??= id();
    k.state = "withdrawal_pending";
    const author=m.revisions.find(r=>r.version===m.views.find(v=>v.id===k.view)?.revision)?.profile.agent;
    if(author && k.evidence?.layer==="LONG_TERM")host?.experiences?.revokeValidation(author,k.id);
    ledger.save(m);
    const books=ledger.all().filter(a=>a.owner===m.owner && a.domain===m.domain);
    for(const affected of invalidateDependents(books,k,k.id))ledger.save(affected);
    for(const other of books){
      for(const child of other.knowledge.filter(a=>a.state!=="withdrawn" &&
        (a.evidence?.parents?.includes(k.id) || a.evidence?.sources.includes(k.id))))
        await withdraw(other,child,"依据已撤回",seen).catch(()=>undefined);
    }
    const input={id:k.remote,requestId:k.withdrawalRequest,reason:k.reason};
    let remoteEntity=k.entity;
    if(k.evidence?.domain==="account" && host){
      const prior=k.withdrawalBinding;
      if(prior && (prior.remote!==k.remote || prior.request!==k.withdrawalRequest))throw new Error("account_withdrawal_mismatch");
      remoteEntity=await confirmAccount(ledger,host,m,k,!!prior);
      if(prior && prior.entity!==remoteEntity)throw new Error("account_binding_changed");
      if(!prior){
        k.withdrawalBinding={entity:remoteEntity,remote:k.remote,request:k.withdrawalRequest};
        ledger.save(m);
      }
    }
    const result=k.evidence?.domain==="shared"?await client.forget(input):await expirePrivateFact(client,{...input,entity:remoteEntity});
    k.state = "withdrawn";
    const work = m.work.find(w => w.id === m.views.find(v => v.id === k.view)?.work)!;
    receipt(m,work,{kind:"memory",action:"撤回",status:result.state,ref:k.id,result:ledger.artifact(result)});
    ledger.save(m);
  }

  // Manual corrections have a translation step. Check before inference and again at the write boundary.
  function assertEvidence(m:Mandate,v:Report,evidence?:MemoryEvidence) {
    if(m.domain==="investment" && reportEvidenceDomain(m,v,evidence,ledger.all())!=="live")
      throw new Error("模拟、重建、混合或未经核实的证据不能写入账户或共享经验");
  }

  async function publish(m: Mandate, v: Report, text: string, replacing?: Knowledge, proof?:MemoryEvidence) {
    if(!isEnglishMemory(text))throw new Error("请将新增记忆正文整理成英文，原始证据保持原文");
    const evidence=proof??(m.domain==="investment" && host?{domain:"account" as const,layer:"MEDIUM_TERM" as const,
      sources:[v.id,...v.uses.map(u=>u.ref)],work:v.work}:undefined);
    assertEvidence(m,v,evidence);
    if(replacing?.evidence)assertEvidence(m,v,replacing.evidence);
    const shared=evidence?.domain==="shared";
    if(!shared && m.domain==="investment" && capitalGap(v) && !v.execution?.orders.some(order=>order.order && Number(order.quantity)>0))
      throw new Error("资金证据不完整，暂不写入账户经验");
    if(!shared && m.domain==="investment" && v.snapshot &&
      ledger.read<Observation>(v.snapshot).scope.pool!==current(m).profile.market?.pool)throw new Error("原判断属于其他账户");
    if(evidence?.layer==="DISTANT_TERM" && new Set(evidence.parents).size<2)
      throw new Error("缺少独立验证来源，暂不晋升");
    if(evidence?.parents && !evidence.parents.every(ref=>recall.visibleRef(m,ref)))throw new Error("晋升依据已失效");
    if (!current(m).profile.memory || state() !== "ready") throw new Error("未启用记忆写入");
    if (v.at < memoryStartMs || v.withdrawn || (replacing && !owned(m,replacing))) throw new Error("原始来源已失效");
    const old = m.knowledge.find(k => k.epoch===memoryEpoch && k.view===v.id && k.text===text && k.evidence?.layer===evidence?.layer &&
      k.evidence?.domain===evidence?.domain && (!proof || JSON.stringify(k.evidence?.sources)===JSON.stringify(proof.sources)));
    if (old?.withdrawn)throw new Error("已撤回的经验不能自动重发");
    if (old?.state === "committed") return old;
    const k: Knowledge = old ?? { id:id(), request:id(), epoch:memoryEpoch, at:Date.now(), view:v.id, text,
      source:"mandate/"+m.id+"/view/"+v.id+"/revision/"+v.revision, evidence,
      entity:shared?sharedEntity(evidence.layer):entity(m), state:"pending", replaces:replacing?.id };
    if (old?.state==="pending")throw new Error("这条经验正在写入");
    const reconcile=shared && old?.state==="unconfirmed";
    if (!old) m.knowledge.push(k);
    k.state="pending";
    const w = m.work.find(row => row.id === v.work)!;
    ledger.save(m);
    try {
      const input={requestId:k.request,entity:k.entity,fact:k.text,provenance:k.source};
      const confirmed=reconcile?await client.factReceipt(k.request,k.entity):undefined;
      const parents=(evidence?.parents??[]).map(id=>candidatesFor(m).find(p=>p.id===id && p.evidence?.domain===evidence?.domain)?.remote);
      if(parents.some(id=>!id))throw new Error("memory_parent_unverified");
      const parentIds=parents.filter((id):id is string=>!!id);
      const result=confirmed??(shared?await client.rememberAnchored({...input,
        provenance:"investment/"+k.id+"/"+evidence.sources.join("/").slice(0,410),
        event:{category:evidence.layer==="MEDIUM_TERM"?"experience":"method",cue:evidence.boundary||k.source,
          refs:evidence.sources,parents:parentIds,counterexample:evidence.method?.startsWith("refuted:"),validFrom:v.at}},false):
        host && evidence?.domain==="account"?await host.tool<{id:string;status:string;entity:string;requestId:string}>(m.owner!,"memory",{
          action:"remember",...accountEvidence(ledger,m,k),at:k.at,text:k.text,evidence,parent_ids:parentIds,retry:!!old,
        }):await client.rememberPrivate(input));
      if("entity" in result){
        if(!result.entity || !result.requestId)throw new Error("account_receipt_mismatch");
        k.accountReceipt={entity:result.entity,requestId:result.requestId};
      }
      if("conflictProposalRef" in result && result.conflictProposalRef)throw new Error("gbrain_fact_contested");
      delete k.writeError;
      if(replacing && result.id===replacing.remote && replacing.text!==text)
        throw new Error("不同修订返回了同一编号，请核对远端原件");
      k.remote = result.id;
      k.at=Date.now();
      k.state = "committed";
      v.knowledge = k.id;
      for(const other of ledger.all().filter(a=>a.owner===m.owner && a.domain===m.domain)){
        for(const parent of other.knowledge.filter(a=>evidence?.parents?.includes(a.id))){
          if(!parent.children?.includes(k.id))(parent.children??=[]).push(k.id);
          (k.links??={})[parent.id]=parent.source;
          (parent.links??={})[k.id]=k.source;
          ledger.save(other);
        }
      }
      receipt(m,w,{kind:"memory",action:shared?"存入共享方法":"存入私有经验",status:result.status,ref:k.id,result:ledger.artifact(result)});
    } catch (error) {
      k.state = "unconfirmed";
      k.writeError=memoryFailure(error);
      receipt(m,w,{kind:"memory",action:shared?"存入共享方法":"存入私有经验",status:k.state,ref:k.id,result:ledger.artifact({code:k.writeError})});
      ledger.save(m);
      throw error;
    }
    ledger.save(m);
    if (replacing && replacing.remote !== k.remote) {
      if(replacing.state!=="withdrawn")await withdraw(m,replacing,"已由新修订取代");
    }
    return k;
  }
  async function rememberLesson(m:Mandate,v:Report,lesson:Lesson) {
    if(lesson.samples){
      const [first,second]=lesson.samples;
      const prior=ledger.all().find(book=>book.owner===m.owner && book.domain===m.domain && book.work.some(w=>w.id===first));
      const pair=prior && methodPair(ledger,m,first,second,prior);
      if(!pair)return;
      lesson.evidence.replication=pair;
    }
    const k=await publish(m,v,lesson.text,undefined,lesson.evidence);
    const e=k.evidence;
    // Only a frozen, independently tested method can extend retention of the author's own prior episode.
    if(host?.experiences && e?.domain==="shared" && e.layer==="LONG_TERM" && e.method && e.window && visible(m,k)){
      const prior=m.studies.find(s=>s.id===e.sources[0]);
      const study=m.studies.find(s=>s.id===e.sources[1] && s.parent===v.work && s.input===e.sources[2]);
      const author=m.revisions.find(r=>r.version===v.revision)?.profile.agent;
      const previous=m.work.find(w=>w.id===prior?.parent);
      if(prior && study && author && previous && m.revisions.find(r=>r.version===previous.revision)?.profile.agent===author){
        host.experiences.validateMethod(author,prior.work,{receipt:k.id,work:v.work,method:e.method,
          window:e.window,input:study.input,at:v.at});
      }
    }
    const candidates=candidatesFor(m);
    const principle=candidates.includes(k)?synthesize(k,candidates):undefined;
    if(principle)await publish(m,v,principle.text,undefined,principle.evidence);
    return k;
  }
  async function learn(m:Mandate,v:Report,obs:Observation) {
    if(m.domain==="investment" && reportEvidenceDomain(m,v,undefined,ledger.all())!=="live")return;
    for(const review of v.assessments??[]){
      const ref=m.questions.find(q=>q.id===review.ref)?.view??review.ref;
      const prior=m.views.find(a=>a.id===ref && !a.withdrawn);
      if(!prior?.snapshot || prior.at<memoryStartMs || prior.at>=v.at || prior.scenario ||
        m.work.find(w=>w.id===prior.work)?.revisit || paperWork(m,prior.work))continue;
      const original=ledger.read<Observation>(prior.snapshot);
      if(original.scope.pool!==obs.scope.pool)continue;
      const evidence=ledger.artifact({view:prior.id,snapshot:prior.snapshot,outcome:prior.outcome,
        signal:prior.signalReview?.evidence,corrections:prior.corrections});
      // Multiple judgments about one result keep a single sample. The reports retain all opinions.
      for(const k of m.knowledge) {
        if(k.view!==prior.id && k.id!==prior.knowledge || k.withdrawn ||
            k.evidence?.domain!=="account" || k.evidence.layer!=="MEDIUM_TERM" ||
            k.evidence.method?.startsWith("refuted:") || k.evidence.sources.some(s=>s.startsWith("live-")))continue;
        const observations=k.observations??=[];
        const row={view:v.id,result:review.result,reason:review.reason,evidence};
        const index=observations.findIndex(o=>o.evidence===evidence);
        if(index<0)observations.push(row);
        else observations[index]=row;
        if(review.result==="refuted"){
          k.reviewRequired=evidence;
          const affected=invalidateDependents(ledger.all().filter(b=>b.owner===m.owner && b.domain===m.domain),k,evidence);
          for(const book of affected)if(book!==m)ledger.save(book);
          if(k.remote)recall.reportRefuted(m,v.work,k,evidence);
        }
      }
      const work=m.work.find(row=>row.id===v.work)!;
      receipt(m,work,{kind:"memory",action:"核对原假设",ref,status:review.result,result:evidence});
      ledger.save(m);

      // 采纳原判断作为对照，不等于认同它。沿复盘引用找原假设，按原判断归并一次证伪。
      if(review.result!=="refuted" || capitalGap(prior) || capitalGap(v) ||
        prior.outcome?.status!=="MARKET_ONLY" && prior.signalReview?.status!=="observed" ||
        !review.refs.some(r=>r!==ref && r!==review.ref))continue;
      const method="refuted:"+ref;
      if(m.knowledge.some(k=>k.evidence?.method===method || k.id===prior.knowledge && k.withdrawn))continue;
      await rememberLesson(m,v,{text:"Hypothesis "+ref+" was refuted by assessment "+v.id+". Check the original claim and counterevidence before reuse. "+
          (review.lesson && isEnglishMemory(review.lesson)?review.lesson:"Evidence "+evidence),
        evidence:{domain:"account",layer:"MEDIUM_TERM",work:v.work,method,interval:original.scope.interval,
          sources:[ref,v.id,evidence,...review.refs],signals:prior.signalReview?.rows.map(r=>r.trigger)}}).catch(()=>undefined);
    }
    for(const lesson of learned(ledger,m,v,obs))await rememberLesson(m,v,lesson).catch(()=>undefined);
  }
  async function finding(m:Mandate,w:Work,v:Report,obs:Observation) {
    if(!v.finding || reportEvidenceDomain(m,v,undefined,ledger.all())!=="live")return;
    const ref=w.topic??(v.subjects?.length===1?v.subjects[0].id:undefined);
    const topic=ref?m.topics?.find(t=>t.id===ref):undefined;
    const normalized=(s:string)=>s.trim().toLowerCase().replace(/[\s，。；、？！,.]+/g,"");
    const method=createHash("sha256").update(JSON.stringify([obs.scope.pool,obs.scope.interval,topic?.asset,
      topic?.id,normalized(topic?.hypothesis || v.finding),topic?.invalidation,obs.scope.products.toSorted()])).digest("hex");
    if(m.knowledge.some(k=>k.evidence?.method===method && (k.withdrawn || k.reviewRequired)))return;
    const same=m.knowledge.find(k=>k.evidence?.domain==="account" && k.evidence.layer==="MEDIUM_TERM" &&
      k.evidence.method===method && !k.withdrawn && k.state==="committed");
    if(same){
      v.knowledge=same.id;
      receipt(m,w,{kind:"memory",action:"同一假设沿用原件",ref:same.id,status:same.reviewRequired?"review":"reused"});
      ledger.save(m);
      return;
    }
    await publish(m,v,v.finding,undefined,{domain:"account",layer:"MEDIUM_TERM",work:w.id,method,
      market:topic?.asset.split("/")[0]??obs.instruments[0]?.product.market,interval:obs.scope.interval,
      sources:[v.id,...v.uses.map(u=>u.ref)],boundary:"See the original invalidation criteria in view "+v.id});
  }
  async function learnExecution(m:Mandate,v:Report,event:number) {
    for(const lesson of executionLessons(ledger,m,v,event,candidatesFor(m)))await rememberLesson(m,v,lesson);
  }
  async function learnSignal(m:Mandate,v:Report) {
    const lesson=signalLesson(v);
    if(!lesson || !v.signalReview || v.at<memoryStartMs || reportEvidenceDomain(m,v,lesson.evidence,ledger.all())!=="live")return;
    const same=m.knowledge.filter(k=>k.epoch===memoryEpoch && k.view===v.id && k.evidence?.domain==="shared" &&
      k.evidence.signals && JSON.stringify(k.evidence.sources)===JSON.stringify(lesson.evidence.sources));
    if(same.some(k=>k.withdrawn || k.reviewRequired))return;
    // A change of wording must not turn one observed bar into multiple independent lessons.
    for(const k of same) {
      if(k.state==="pending")throw new Error("gbrain_write_pending");
      if(k.state==="unconfirmed" && k.text!==lesson.text) {
        const result=await client.factReceipt(k.request,k.entity);
        if(result?.conflictProposalRef)throw new Error("gbrain_fact_contested");
        if(result){ k.remote=result.id; k.state="committed"; delete k.writeError; }
      }
      if(visible(m,k)){ v.signalReview.lesson=k.id;return; }
    }
    const saved=await rememberLesson(m,v,lesson);
    if(!saved)return;
    v.signalReview.lesson=saved.id;
    for(const k of same)if(k!==saved && k.state==="unconfirmed"){
      k.state="superseded";
      k.supersededBy=saved.id;
    }
    ledger.save(m);
  }
  async function checkMemory(m:Mandate) {
    if(!client.configured || !current(m).profile.memory)return {ok:false,summary:"个人记忆未连接或已关闭",reading:{configured:client.configured}};
    const pool=current(m).profile.market?.pool;
    if(host && m.owner && pool) {
      const result=await host.tool<{ids:string[];degraded:boolean}>(m.owner,"memory",{
        action:"recall",pool,epoch:memoryEpoch,ids:candidatesFor(m).filter(k=>k.evidence?.domain==="account").map(k=>k.remote),
        query:"Recent account experience",budget:7000});
      return {ok:!result.degraded,summary:result.degraded?"GBrain 召回降级":"GBrain 当前资金池只读召回正常",
        reading:{source:"account",count:result.ids.length,degraded:result.degraded}};
    }
    const result=await client.mandateFacts(entity(m),7000);
    const ok=!result.degraded;
    return {ok,summary:ok?"GBrain 当前资金池只读召回正常":"GBrain 召回降级",
      reading:{source:result.source,count:result.items.length,degraded:!!result.degraded}};
  }
  return { ...recall, assertEvidence, publish, withdraw, state, checkMemory, learn, learnSignal, learnExecution, finding,
    paperReceipt:(trades:unknown)=>paperReceipt(client,trades) };
}
export type KnowledgeBase = ReturnType<typeof knowledgeBase>;
