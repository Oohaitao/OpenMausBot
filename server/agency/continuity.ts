import type {Mandate, Observation, Report, Work} from "../../shared/agency.ts";
import {observationMandate, restrictionSince} from "../../shared/agency.ts";
import {current, enqueue, latest, receipt, topicFocus} from "./ledger.ts";
import { createHash } from "node:crypto";
import { diagnosisOf } from "./correction.ts";
import {memoryStartMs} from "../memory-epoch.ts";
import {paperWork} from "./records.ts";

// Only disclose counts to the intelligence lead. A group citation is not per-report endorsement.
export function macroConsumption(entries:Mandate[], owner:number, digest:string) {
  let received=0, assessed=0, grouped=0;
  for (const m of entries) {
    if (m.domain!=="investment" || m.owner!==owner) continue;
    for (const w of m.work) {
      if (w.once || w.revisit || w.scenario) continue;
      const news=w.scanEvents?.filter(e=>e.kind==="news") ?? [];
      if (!news.some(e=>e.source==="情报负责人" && e.ref===digest)) continue;
      received++;
      if (m.views.some(v=>v.work===w.id && !v.withdrawn && v.uses?.some(u=>u.ref==="trigger.news"))) {
        if (news.length>1) grouped++;
        else assessed++;
      }
    }
  }
  return {received, assessed, grouped};
}

// Read facts from this assignment only. A failed subtask whose parent finished is history, not an open obligation.
function unfinished(m:Mandate) {
  const version=current(m).version;
  const terminal=new Set(m.work.filter(w=>w.state==="done" || w.state==="cancelled").map(w=>w.id));
  return m.work.filter(w=>w.revision===version && !w.once && !w.revisit && !w.scenario &&
    w.trigger!=="paper" && w.stage!=="nautilus_sim" && !terminal.has(w.id) &&
    !(w.parent && terminal.has(w.parent)));
}

export function workAttention(m:Mandate,w:Work,obs:Observation){
  if(w.once || w.revisit || w.scenario || m.status!=="active")return;
  const {profile,version}=current(m);
  const failures=unfinished(m).filter(a=>a.id!==w.id && (a.state==="blocked" || a.state==="unknown" || a.probeGap));
  const regular=new Set(m.work.filter(a=>!a.stage && !a.once && !a.revisit && a.trigger!=="ask" && a.trigger!=="paper").map(a=>a.id));
  const stalled=m.views.filter(v=>v.revision===version && !v.scenario && !v.withdrawn && regular.has(v.work)).slice(-4);
  const waiting=stalled.length===4 && stalled.every(v=>v.action==="wait" || v.action==="unresolved");
  const conflict=observationMandate(profile) && obs.accountGrant?.enabled;
  if(!failures.length && !waiting && !conflict && !m.scan?.error)return;
  return {
    observationSince:conflict?restrictionSince(m.revisions):undefined,
    scanGap:m.scan?.error,
    recent:waiting?stalled.map(v=>({id:v.id,action:v.action,feedback:v.outcome?.status,gap:v.reviewWindow?.gap})):undefined,
    outstanding:failures.length||undefined,
    failures:failures.slice(-3).map(a=>({ref:"failure/"+a.id,at:a.at,state:a.state,stage:a.stage??"judgment"})),
  };
}

export function stallEvidence(m:Mandate,w:Work){
  const evidence=[w.snapshot,w.wakeEvidence,w.evidence,w.attached,w.tradeListRevision,w.topicVersion,w.correctionVersion,
    w.recall?.items.map(i=>[i.ref,i.invalid,i.external?.revision]),w.anchors,
    m.work.filter(a=>a.parent===w.id && a.artifact && a.stage!=="repair").map(a=>a.artifact).sort()];
  return createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
}

// An inspection is a new read-only question. It never repeats the failed action or
// makes a fresh model call merely to probe a provider's exhausted quota.
export function attendStall(m:Mandate,now:number,startedAt:number){
  const {profile,version}=current(m);
  if(m.domain!=="investment" || m.status!=="active" || !profile.market || profile.until && profile.until<=now)return;
  const open=unfinished(m);
  if(open.some(w=>w.stage==="repair" || w.state==="ready" || w.state==="running" ||
    w.native && ["running","accepted"].includes(w.native.status)))return;
  const decision=latest(m);
  const last=decision?.revision===version?decision:undefined;
  const blocked=open.filter(w=>!w.stage && !w.observationOnly && w.state==="blocked" && !w.event.startsWith("attention:"));
  const stale=m.scan?.error && m.scan.at && (m.scan.at>=startedAt || (m.scan.retryAfter??0)-300_000>=startedAt) &&
    now-m.scan.at>=Math.max(900,profile.market.interval*2)*1000;
  let key:string|undefined,failed:Work|undefined,ref:string|undefined;
  for(const w of blocked.reverse()){
    const failure=m.receipts.findLast(r=>r.work===w.id && r.kind==="event" && r.status==="blocked");
    if(!failure || failure.at<startedAt || now-failure.at<60_000 || /额度|退避|熔断中|503|quota|rate.limit/i.test(w.problem??""))continue;
    const reason=diagnosisOf(failure);
    if(reason && ["external","authorization","identity","upstream","risk","evidence"].includes(reason.category))continue;
    const evidence=stallEvidence(m,w);
    const frozen=(failure as typeof failure & {stallEvidence?:string}).stallEvidence;
    if(reason?.repeated && (!frozen || frozen===evidence))continue;
    const cause=reason?[reason.code,reason.field?.replace(/\[\d+\]/g,"[]"),reason.stage]:w.problem??failure.action;
    const signature=createHash("sha256").update(JSON.stringify([cause,evidence])).digest("hex");
    const prefix=["attention",version,w.question??w.id].join(":");
    const event=prefix+":v2:"+signature;
    if(m.work.some(a=>a.event===event || a.event===["attention",version,w.question??failure.id,w.topicVersion??0].join(":")))continue;
    if(!frozen && m.receipts.some(r=>r.status==="attention" && r.ref===failure.id &&
      m.work.some(a=>a.id===r.work && a.event.startsWith(prefix+":") && !a.event.includes(":v2:"))))continue;
    key=event;failed=w;ref=failure.id;
    break;
  }
  if(!key){
    if(!stale || last?.next.kind==="none")return;
    key=["attention",version,"scan",m.scan!.at].join(":");
    if(m.work.some(w=>w.event===key))return;
  }
  const work=enqueue(m,key,"Investigate the stalled mandate. Check evidence, tools and open work. Decide whether to investigate further, escalate or defer. Never repeat past actions.",
    {trigger:"attention",observationOnly:true,original:last?.id,anchors:failed?.question?[failed.question]:undefined});
  receipt(m,work,{kind:"event",action:"原问题停滞",status:"attention",ref:ref??last?.id});
  return work;
}

// A newly settled observation may merit one independent look at an unattended hypothesis. No timer,
// no historical backfill and no repeated wake for a second observation of the same version.
export function reviewOpportunity(m:Mandate,firstNew:number,now:number){
  const {profile,version}=current(m);
  if(m.status!=="active" || m.domain!=="investment" || !profile.market || profile.until && profile.until<=now ||
    m.work.some(w=>!w.stage && w.revision===version && !["cancelled","done","blocked","unknown"].includes(w.state) &&
      (w.state==="running" || w.state==="ready" || w.dependencies?.length || w.dependency)))return;
  for(const question of m.questions.slice(firstNew)){
    if(!question.view || question.disposition || !question.event.startsWith("outcome:"))continue;
    const view=m.views.find(v=>v.id===question.view);
    if(!view || view.withdrawn || view.scenario || view.revision!==version || view.outcome?.status!=="MARKET_ONLY" ||
      !view.outcome.evidence || view.reviewWindow?.pool!==profile.market.pool ||
      now/1000<view.reviewWindow.until || now/1000-view.reviewWindow.until>view.reviewWindow.interval || !view.subjects?.length)continue;
    const source=m.work.find(w=>w.id===view.work);
    if(!source || source.once || source.revisit || source.observationOnly || source.trigger==="ask")continue;
    for(const subject of view.subjects){
    const topic=m.topics?.find(t=>t.id===subject.id && t.version===subject.version);
    if(!topic?.version || !topic.hypothesis || topic.owner!==profile.agent || !["active","waiting"].includes(topic.status) ||
      topic.reviewAt && topic.reviewAt>now)continue;
    // A passive market watch can stay armed while its hypothesis is investigated.
    // An owner request, scheduled review or live investigation still takes precedence.
    const waiting=m.work.filter(w=>w.state==="waiting" && (w.topic===topic.id || w.original===view.id));
    const marketWatch=["condition","bar","price"].includes(view.next.kind);
    if(marketWatch){
      if(!waiting.length || !waiting.every(w=>w.revision===version && w.topic===topic.id &&
        w.topicVersion===topic.version && !w.stage && !w.once && !w.revisit && !w.scenario && !w.observationOnly &&
        w.wake && ["condition","bar","price"].includes(w.wake.kind)))continue;
    }else if(view.next.kind!=="scan" || waiting.length)continue;
    const event="research-feedback:"+topic.id+":"+topic.version;
    if(m.work.some(w=>w.event===event))continue;
    const focus=marketWatch?"The original market alert remains active. Review the new outcome without duplicating that alert. ":"";
    const next=enqueue(m,event,focus+"New results are due for this topic. Decide whether to investigate, update or close it. Explain evidence and uncertainties.",{
      trigger:"review",original:view.id,observationOnly:true,topic:topic.id,topicVersion:topic.version,question:question.id});
    receipt(m,next,{kind:"event",action:"新结果可供复审",status:"linked",ref:view.id,result:view.outcome.evidence});
    return next;
    }
  }
}

// A venue receipt stays visible even if the old work also contained simulation reads.
export function privateDecision(m:Mandate,bot:string,view:Report) {
  if(m.domain!=="investment" || view.at<memoryStartMs || view.withdrawn || view.scenario)return false;
  const profile=m.revisions.find(r=>r.version===view.revision)?.profile;
  const work=m.work.find(w=>w.id===view.work && w.revision===view.revision);
  const destination=work?.replyTo??profile?.delivery;
  return profile?.agent===bot && !!profile.memory && !!profile.market && !!current(m).profile.memory &&
    profile.market.pool===current(m).profile.market?.pool && (!destination || destination.chat>0) &&
    work?.state==="done" && !work.once && !work.revisit && !work.scenario && work.trigger!=="paper";
}

export function authoredDecision(m:Mandate,bot:string,view:Report) {
  return privateDecision(m,bot,view) && !paperWork(m,view.work);
}

export function ownerInput(m:Mandate,w:Work) {
  if(w.once || w.revisit || w.scenario || w.parent || !w.task?.trim())return false;
  if(w.trigger!=="ask" && w.trigger!=="revise")return false;
  // Older asks predate the origin flag. Never infer a correction from an automatic revision or file name.
  const explicit=w.ownerAuthored??(w.trigger==="ask" && w.task!=="根据当前委托继续核查" &&
    !m.attachments.some(a=>a.name===w.task));
  return explicit && !paperWork(m,w.id) && !m.drills?.some(d=>d.rootWork===w.id || d.reviewWork===w.id) &&
    !m.receipts.some(r=>r.work===w.id && r.kind==="tool" && r.status==="reused" && r.action==="沿用原答复");
}

// Original owner words stay in the task. Only the receipt may select a quoted passage.
export function ownerRequest(list:Mandate[],bot:string,ref:string){
  const [id,kind,version,...extra]=ref.split("/");
  if(kind!=="owner" || !version || extra.length)return;
  for(const m of list){
    const w=m.work.find(w=>w.id===id && "v"+w.revision===version);
    if(w && ownerInput(m,w) && w.at>=memoryStartMs && m.views.some(v=>v.work===id && v.revision===w.revision && authoredDecision(m,bot,v)))
      return {at:w.at,text:w.task};
  }
}

function assessmentEvidence(m:Mandate,bot:string,view:Report,ref?:string){
  const assessment=view.assessments?.find(a=>a.ref===ref);
  if(!assessment)return;
  const id=m.questions.find(q=>q.id===ref)?.view??ref;
  const prior=m.views.find(v=>v.id===id && v.at<view.at && authoredDecision(m,bot,v));
  if(prior)return {assessment,prior};
}

// A later settled decision can test how the author used a counterexample. A citation alone cannot.
export function appliedFeedback(m:Mandate,bot:string,view:Report,cutoff:number){
  if(!authoredDecision(m,bot,view) || view.outcome?.status!=="MARKET_ONLY" || !view.outcome.evidence ||
    view.outcome.assessedAt>cutoff || view.outcome.assessedAt<=view.at || view.corrections?.some(c=>c.effect!=="same"))return;
  const source=m.work.find(w=>w.id===view.work)?.feedbackRef;
  if(!source)return;
  const use=view.uses.find(u=>u.ref===source && u.use!=="cite" && u.reason.trim());
  if(!use)return;
  const [prefix,work,kind,id,version,ref,...extra]=source.split("/");
  if(prefix!=="work" || kind!=="view" || extra.length || !ref)return;
  const counter=m.views.find(v=>v.id===id && v.work===work && "v"+v.revision===version && v.at<view.at);
  if(!counter || !authoredDecision(m,bot,counter))return;
  const proof=assessmentEvidence(m,bot,counter,ref);
  if(!proof || proof.assessment.result!=="refuted")return;
  const {prior}=proof;
  if(prior.outcome?.status!=="MARKET_ONLY" || !prior.outcome.evidence || prior.outcome.assessedAt>counter.at ||
    prior.corrections?.some(c=>c.at*1000>counter.at && c.effect!=="same"))return;
  return {source,use:use.use,reason:use.reason,earlier:prior.id,evidence:prior.outcome.evidence,
    counterexample:proof.assessment.reason};
}

export function personalDecision(list:Mandate[],bot:string,ref:string) {
  const [work,kind,viewId,version,origin,...extra]=ref.split("/");
  if(!work || extra.length || (kind!==undefined && (kind!=="view" || !origin)))return;
  for(const m of list){
    const view=m.views.find(v=>v.work===work && (!kind || kind==="view" && v.id===viewId && "v"+v.revision===version));
    if(!view || !authoredDecision(m,bot,view))continue;
    const child=origin && m.work.find(w=>w.parent===work && w.id===origin && w.state==="done" &&
      w.revision===view.revision && w.artifact && ["program","research","skill","intelligence","fields","evidence"].includes(w.stage??""));
    const resolved=assessmentEvidence(m,bot,view,origin);
    const prior=resolved?.prior;
    if(kind && !child && !prior)return;
    const result=prior || view;
    const application=prior && appliedFeedback(m,bot,prior,view.at);
    return {mandate:m.id,work,decision:view.id,revision:view.revision,at:view.at,author:bot,
      evidenceOnly:true,claim:view.claim,counter:view.counter,change:view.change,invalidation:view.invalidation,
      method:child && {id:child.id,stage:child.stage,receipt:child.artifact},
      review:prior?{decision:prior.id,claim:prior.claim,assessment:resolved.assessment,
        ...application && {application}}:undefined,
      outcome:result.outcome,
      corrections:[...new Set([view,result])].flatMap(v=>v.corrections??[]),
      subjects:result.subjects?.map(s=>({id:s.id,version:s.version}))};
  }
}

// Offer a completed refutation to its author on the next related task. Reading it confers no new validation.
export function priorCounterexample(m:Mandate,w:Work,obs:Observation) {
  const p=current(m).profile,bot=p.agent;
  const destination=w.replyTo??p.delivery;
  if(!p.memory || !p.market || p.market.pool!==obs.scope.pool || w.once || w.revisit || w.scenario ||
    destination && destination.chat<=0)return;
  const focus=w.topic??topicFocus(m,w,obs).topic?.id;
  const cutoff=obs.as_of*1000;
  for(let i=m.views.length-1;i>=0;i--){
    const view=m.views[i];
    if(view.at>cutoff || view.work===w.id || !view.assessments?.some(a=>a.result==="refuted") || !authoredDecision(m,bot,view))continue;
    for(const assessment of view.assessments){
      if(assessment.result!=="refuted")continue;
      const ref="work/"+view.work+"/view/"+view.id+"/v"+view.revision+"/"+assessment.ref;
      if(w.feedbackRef && w.feedbackRef!==ref)continue;
      const evidence=personalDecision([m],bot,ref.slice(5));
      const prior=evidence?.review && m.views.find(v=>v.id===evidence.review!.decision);
      if(!prior || !evidence?.review || !prior.outcome?.evidence || prior.outcome.status!=="MARKET_ONLY" ||
         prior.outcome.assessedAt>view.at || prior.at>=view.at || prior.corrections?.some(c=>c.at*1000>view.at) ||
         prior.reviewWindow?.pool!==obs.scope.pool || prior.reviewWindow.interval!==obs.scope.interval ||
         !prior.reviewWindow.products.some(id=>w.hit?w.hit.product===id:obs.scope.products.includes(id)))continue;
      const subjects=prior.subjects?.length?prior.subjects:view.subjects;
      if(focus && !subjects?.some(t=>t.id===focus))continue;
      if(!focus && !w.feedbackRef && !w.hit && obs.scope.products.length!==1)continue;
      if(m.work.some(a=>a.id!==w.id && a.feedbackRef===ref && a.state==="done") ||
        m.receipts.some(r=>r.work===view.work && r.kind==="memory" && r.action==="个人认识修订" &&
          (r.status==="committed" || r.status==="pending")))continue;
      return {ref,prior,view,assessment};
    }
  }
}

// This is a live projection for the subject's private owner conversation, never a second list of promises.
export function investmentAgenda(list:Mandate[],bot:string,now:number,ref?:string) {
  return list.flatMap(m=>{
    const {profile,version}=current(m);
    if(m.domain!=="investment" || profile.agent!==bot || m.status!=="active" ||
      profile.until && profile.until<=now || !profile.market)return [];
    const pending=unfinished(m).filter(w=>!w.stage && w.state!=="running" && w.trigger!=="ask");
    const topics=(m.topics??[]).filter(t=>["waiting","active"].includes(t.status) && (!ref || t.id===ref || t.work===ref));
    const work=pending.filter(w=>!ref || w.id===ref);
    const recent=!ref && m.views.findLast(v=>!!v.subjects?.length && !!v.outcome?.evidence && authoredDecision(m,bot,v));
    if(!work.length && !topics.length && !recent && (!profile.due || ref))return [];
    return [{mandate:m.id,version,due:profile.due,
      recentEvidence:recent?{ref:"work/"+recent.work,at:recent.at,status:recent.outcome?.status}:undefined,
      topics:topics.map(t=>({id:t.id,version:t.version,at:t.updated,source:t.work,author:t.owner,
        status:t.status,question:t.question,next:t.condition,reviewAt:t.reviewAt})),
      work:work.map(w=>({id:w.id,at:w.at,status:w.state,topic:w.topic,request:w.question,next:w.wake?.reason,
        retryAfter:w.retryAfter,source:w.original}))}];
  });
}
