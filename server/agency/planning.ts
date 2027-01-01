import type { Condition, MonitorConflict, Mandate, MarketContext, Observation, Question, ResearchTopic, Work } from "../../shared/agency.ts";
import { assetKey, listedProduct } from "../../shared/investment-scope.ts";
import { enqueue, hostClock, receipt } from "./ledger.ts";
import { AnswerIssue, checkRefs } from "./correction.ts";
import { validWake, type Action, type Judgment } from "./reasoning.ts";
import { evaluateMonitorPolicy, reusableMonitor, type MonitorCandidate } from "./monitor-policy.ts";
import { questionDisposition } from "./outcome.ts";
import type { ReviewProof } from "./outcome-proof.ts";
import {sameCutoff} from "./evidence-access.ts";

type Plan=Extract<Action,{kind:"plan"|"report"}>;
export const activeWork=(w:Work)=>!["cancelled","done","unknown"].includes(w.state);
const disposed=(q:Question)=>!!q.disposition || ["answered","abandoned","merged"].includes(q.state??"");
function allowedProducts(m:Mandate,w:Work,source:Observation){
  const mandate=m.revisions.at(-1)?.profile.market;
  return source.instruments.filter(({product:p})=>source.scope.products.includes(p.id) &&
    (!mandate || mandate.pool===source.scope.pool && (!mandate.products.length || mandate.products.includes(p.id))) &&
    (!w.targetMarkets || w.targetMarkets.includes(p.market)) &&
    (!w.tradeList?.length || listedProduct(p,w.tradeList)) &&
    (!w.requestScope || w.requestScope.pool===source.scope.pool &&
      (!w.requestScope.products.length || w.requestScope.products.includes(p.id)))).map(i=>i.product.id);
}

// A narrow report must not remove a wider watch, even indirectly through a
// question disposition. The stored condition and scope must also agree.
function editableMonitor(m:Mandate,w:Work,prior:Work,obs?:Observation,supplements:Observation[]=[]){
  const c=prior.wake,scope=prior.wakeScope;
  if(!c || !obs)return !c || m.domain!=="investment";
  if(prior.revision!==w.revision || !!prior.observationOnly!==!!(w.riskReview || w.observationOnly) ||
    prior.tradeListRevision!==w.tradeListRevision || prior.riskReview || prior.trigger==="risk")return false;
  if(!scope)return !c.product && !["bar","price","condition"].includes(c.kind);
  if(scope.pool!==obs.scope.pool || c.interval!=null && c.interval!==scope.interval ||
    c.product && !scope.products.includes(c.product) || !scope.products.length && ["bar","price","condition"].includes(c.kind))return false;
  return [obs,...supplements].some(source=>{
    if(source.scope.interval!==scope.interval || source!==obs && !sameCutoff(obs,source))return false;
    const allowed=allowedProducts(m,w,source),original=allowedProducts(m,prior,source);
    return scope.products.every(p=>allowed.includes(p) && original.includes(p));
  });
}

const waitingMonitor=(row:Work)=>row.state==="waiting" && !!row.wake && !row.dependency && !row.dependencies?.length;
const marketWake=(c:Condition)=>["bar","price","condition"].includes(c.kind);

const conflictReason=(from:number,to:number)=>
  "next.ref is for v"+from+" but the submitted hypothesis is v"+to+". Old references cannot follow it. "+
  "Choose a valid nextRefs entry, a new market condition or key, or end the watch with evidence. Preserve independent watches.";

export function monitorNotice(conflicts?:MonitorConflict[]){
  return conflicts?.length?conflicts.map(c=>({...c,reason:conflictReason(c.from,c.to)})):undefined;
}

export function monitorVersionIssue(prior:Work,subject:ResearchTopic){
  const from=prior.topicVersion!,to=subject.version!;
  const issue=new AnswerIssue("plan",conflictReason(from,to),[],"monitor_condition","next.ref");
  issue.monitorConflict={ref:prior.id,topic:subject.id,from,to};
  return issue;
}

// The prior list was computed before the rejected plan. Never promote a hidden
// ID or turn read access into editing permission in a correction turn.
export function monitorOptions(work:Work[],access:{nextRefs:string[];editIds:string[]},conflict?:MonitorConflict){
  if(!conflict)return access;
  const nextRefs=access.nextRefs.filter(id=>{
    const row=work.find(w=>w.id===id);
    return row && row.id!==conflict.ref && (row.topic!==conflict.topic || row.topicVersion===conflict.to);
  });
  return {nextRefs,editIds:access.editIds};
}

// Seeing an existing commitment does not make it a valid next.ref. The
// request uses the current topic, the submitted plan uses its projected topic.
function linkableWatch(w:Work,prior:Work,obs:Observation,subject:ResearchTopic|undefined,now:number){
  const c=prior.wake,scope=prior.wakeScope;
  return !!c && marketWake(c) && !!scope && scope.pool===obs.scope.pool &&
    (!prior.topic || !!subject && ["active","waiting"].includes(subject.status) &&
      subject.version===prior.topicVersion && subject.questionId===prior.question) &&
    (!w.topic || w.topic===prior.topic) && (c.deadline==null || c.deadline>now) &&
    (!w.requestScope?.products.length || scope.products.every(p=>w.requestScope!.products.includes(p)));
}

export function monitorAccess(m:Mandate,w:Work,obs:Observation,supplements:Observation[]=[],now=Date.now()){
  const nextRefs:string[]=[],editIds:string[]=[];
  if(!w.once && !w.revisit && !w.scenario && !w.riskReview && w.revision===m.revisions.at(-1)?.version){
    for(const row of m.work){
      if(!waitingMonitor(row) || !editableMonitor(m,w,row,obs,supplements))continue;
      if(!outsideBranch(m,w,row,obs,supplements))editIds.push(row.id);
      if(linkableWatch(w,row,obs,row.topic?m.topics?.find(t=>t.id===row.topic):undefined,now) &&
        !m.questions.some(q=>q.id===row.question && disposed(q)))nextRefs.push(row.id);
    }
  }
  return {nextRefs,editIds};
}

function independentRisk(m:Mandate,w:Work,row:Work){
  return m.domain==="investment" && row!==w && row.state!=="done" && row.state!=="cancelled" &&
    (!!row.riskReview || row.trigger==="risk");
}
// Both an explicit monitor edit and an implicit question closure stop descendants.
// Check the very same branch again after any asynchronous risk or execution work.
function outsideBranch(m:Mandate,w:Work,row:Work,obs?:Observation,supplements:Observation[]=[],seen=new Set<Work>()):boolean {
  if(m.domain!=="investment")return false;
  if(independentRisk(m,w,row) || row===w || seen.has(row))return true;
  if(!activeWork(row) || row.stage==="repair")return false;
  seen.add(row);
  return !!row.wake && !editableMonitor(m,w,row,obs,supplements) ||
    m.work.some(child=>child.parent===row.id && outsideBranch(m,w,child,obs,supplements,seen));
}
export function stopBranch(m:Mandate,w:Work,reason:string,removed?:Set<Work>,clock=hostClock) {
  if(!activeWork(w) || w.stage==="repair")return;
  w.state="cancelled"; w.finished=clock.now();
  removed?.add(w);
  receipt(m,w,{kind:"event",action:reason,status:"cancelled"},clock);
  for(const child of m.work.filter(c=>c.parent===w.id))stopBranch(m,child,reason,removed,clock);
}

export function topicTransition(old:ResearchTopic|undefined,t:ResearchTopic){
  if(!old)return "opened";
  if(old.status!==t.status){
    if(t.status==="closed")return "retired";
    if(t.status==="paused")return "paused";
    if(old.status==="paused" || old.status==="closed")return "reopened";
  }
  if(old.version!==t.version)return "revised";
}

function nextTopicVersion(old:ResearchTopic|undefined,t:ResearchTopic,revision?:"progress"|"changed") {
  const normalized=(text?:string)=>text?.trim().toLowerCase().replace(/[\s.,!?。！？，]+/gu," ").trim();
  const changed=old && (old.asset!==t.asset || revision==="changed" || revision!=="progress" &&
    (normalized(old.hypothesis)!==normalized(t.hypothesis) || normalized(old.invalidation)!==normalized(t.invalidation)));
  return old?(old.version??1)+Number(changed):1;
}

export function rememberTopic(m:Mandate,t:ResearchTopic,revision?:"progress"|"changed") {
  const list=m.topics??=[];
  const prior=list.findIndex(a=>a.id===t.id);
  const old=list[prior];
  t.version=nextTopicVersion(old,t,revision);
  const mandateVersion=m.work.find(w=>w.id===t.work)?.revision;
  t.owner=m.revisions.find(r=>r.version===mandateVersion)?.profile.agent??old?.owner;
  if(prior<0)list.push(t);
  else list[prior]=t;
  (m.topicHistory??=[]).push({...t});
}

export { normalizePlan } from "./references.ts";

// Validate the whole change set first. An unrelated pending question is never
// implicitly answered just because the model saw it in the same context.
export function preparePlan(m:Mandate,w:Work,plan:Plan,known:Set<string>,obs?:Observation,available:readonly string[]=[],memory:readonly string[]=[],
  evidence?:Pick<ReviewProof,"read"|"reviewQuestion"|"shown">,clock=hostClock) {
  if(w.riskReview && (plan.topics.length || plan.changes.some(c=>c.question_id!==w.question || c.state==="merged") ||
    (plan.kind==="plan"?plan.questions.length:plan.followup || plan.retireSkills?.length)))
    throw new AnswerIssue("plan","Position reviews may resolve only their own question. Use next for a read-only check.",[],"denied","changes");
  const changes=new Map<string,Question>(), additions:Question[]=[], topics:ResearchTopic[]=[];
  const bindings=new Map<string,string>();
  const revisions=new Map<string,"progress"|"changed"|undefined>();
  const predecessor=new Map<string,string>();
  const topicInputs=new Map<string,string|undefined>();
  const deferred=new Set<string>();
  const removed=new Set<Work>();
  const reserved=(key:string)=>m.work.some(row=>independentRisk(m,w,row) &&
    (row.question===key || row.anchors?.includes(key) || row.alsoTriggered?.some(hit=>hit.question===key)));
  const questionInputs=new Map<string,string|undefined>();
  const questionVersion=(key:string)=>JSON.stringify(m.questions.find(q=>q.id===key));
  function stop(row:Work,reason:string){
    stopBranch(m,row,reason,removed,clock);
  }
  const historical=w.scenario || w.revisit || w.once;
  const dispositionFor=(q:Question)=>{
    const assessment=plan.kind==="report"?plan.assessments?.findLast(a=>a.ref===q.id || a.ref===q.view):undefined;
    return questionDisposition(m,q,w,assessment,evidence && {...evidence,known,uses:plan.kind==="report"?plan.uses:[],
      assessments:plan.kind==="report"?plan.assessments:undefined});
  };
  const ensureQuestionCanClose=(q:Question,index:string)=>{
    if(!q.event.startsWith("outcome:"))return;
    const status=dispositionFor(q);
    if(status.kind==="obligation_pending" && plan.kind==="report" && plan.assessments?.some(a=>
      (a.ref===q.id || a.ref===q.view) && a.result==="refuted" && a.positionInvalidated && a.refs.includes("capital"))){
      deferred.add(q.id);
      return;
    }
    if(!status.canClose)
      throw new AnswerIssue("plan",status.reason+" Keep the question open until the original evidence and assessment are complete.",[],"plan",index);
  };
  for(const [index,row] of plan.changes.entries()) {
    const q=m.questions.find(item=>item.id===row.question_id && !disposed(item));
    if(!q || !known.has(q.id) || (historical && q.id!==w.question))throw new AnswerIssue("plan","Use pending.id in changes. Set topic status only in topics.",[],"plan","changes.question_id");
    if(["answered","abandoned","merged"].includes(row.state))ensureQuestionCanClose(q,"changes["+index+"].state");
    checkRefs(row.refs,known,"changes["+index+"].refs",available,memory);
    if(row.state==="merged" && (historical || !row.into || !known.has(row.into) || row.into===q.id || !m.questions.some(item=>item.id===row.into && !item.disposition)
        || plan.changes.some(item=>item.question_id===row.into && item.state==="merged")))throw new AnswerIssue("plan","Specify an open target question for the merge.",[],"plan","changes.into");
    const closed=["answered","abandoned","merged"].includes(row.state);
    changes.set(q.id,{...q,state:row.state,reason:row.reason,refs:row.refs,mergedInto:row.state==="merged"?row.into:undefined,
      disposition:closed?row.reason:undefined});
  }
  if(plan.kind==="report" && (plan.disposition || w.once) && w.question && !changes.has(w.question)) {
    const q=m.questions.find(item=>item.id===w.question && !disposed(item));
    if(q)ensureQuestionCanClose(q,"disposition");
    const reason=plan.disposition??"本次观察已交付，未新增监控";
    if(q)changes.set(q.id,{...q,state:"answered",disposition:reason,reason});
  }
  if(!historical) {
    const texts=plan.kind==="plan"?plan.questions:plan.followup?[plan.followup]:[];
    for(const text of texts)if(![...m.questions,...additions].some(q=>!q.disposition && q.text.trim()===text.trim()))
      additions.push({id:clock.id(),event:"plan:"+w.id,at:clock.now(),text,state:"investigating"});
    for(const [index,item] of plan.topics.entries()) {
      const asset=item.asset.trim().toUpperCase();
      if(!/^(CRYPTO|US_EQUITY)\/[^/\s]+$/.test(asset))throw new AnswerIssue("format","Use MARKET/BASE such as CRYPTO/BTC or US_EQUITY/NVDA.",[],"action_schema","topics.asset");
      const old=m.topics?.find(t=>item.id?t.id===item.id:t.asset===asset && t.question===item.question);
      if(item.id && !old)throw new AnswerIssue("plan","Select an existing topic id.",[],"plan","topics.id");
      const restricted=w.tradeList?.length && !w.tradeList.includes(asset) &&
        !obs?.instruments.some(({product})=>assetKey(product)===asset && w.tradeList?.includes(product.id));
      const specific=w.requestScope?.products;
      const outside=!w.targetMarkets?.includes(asset.split("/")[0]) ||
        (specific?.length && !obs?.instruments.some(i=>specific.includes(i.product.id) && assetKey(i.product)===asset));
      if((!old && (restricted || outside)) ||
        (restricted || outside) && !["paused","closed"].includes(item.status))throw new Error("新增研究课题超出本人指定范围");
      if(old && old.asset!==asset)throw new Error("修改研究对象请单独立项");
      checkRefs(item.refs,known,"topics["+index+"].refs",available,memory);
      if(old && ["paused","closed"].includes(old.status)!==["paused","closed"].includes(item.status) && !item.refs.length)
        throw new AnswerIssue("plan","Cite the evidence for stopping or reopening this topic. Keep other topics separate.",
          [],"plan","topics["+index+"].refs");
      const now=clock.now();
      const {key,reviewAt,revision,...fields}=item;
      if(key && (bindings.has(key) || m.topics?.some(t=>t.id===key)))throw new AnswerIssue("plan","Choose a unique key for each new topic.",[],"plan","topics.key");
      if(reviewAt && (reviewAt<=now || ["paused","closed"].includes(item.status)))
        throw new AnswerIssue("plan","Only active work may schedule a future review.",[],"plan","topics.reviewAt");
      const topicId=old?.id??clock.id();
      topicInputs.set(topicId,JSON.stringify(old));
      revisions.set(topicId,revision);
      if(key)bindings.set(key,topicId);
      if(topics.some(t=>t.id===topicId || t.asset===asset && t.question===item.question))
        throw new AnswerIssue("plan","Combine edits to the same topic.",[],"plan","topics.id");
      const keepReview=old?.reviewAt && old.reviewAt>now && !["paused","closed"].includes(item.status);
      const next={...old,...fields,id:topicId,asset,reviewAt:reviewAt??(keepReview?old?.reviewAt:undefined),
        created:old?.created??now,updated:now,work:w.id,source:w.trigger??w.event};
      next.version=nextTopicVersion(old,next,revision);
      const changed=old && next.version!==(old.version??1);
      if(changed && !reviewAt)delete next.reviewAt;
      if(!["paused","closed"].includes(next.status) && (changed || !next.questionId || changes.get(next.questionId)?.disposition ||
        !m.questions.some(q=>q.id===next.questionId && !disposed(q)))){
        next.questionId=clock.id();
        if(old?.questionId)predecessor.set(next.questionId,old.questionId);
      }
      topics.push(next);
    }
  }
  for(const [key,q] of changes){
    if(reserved(key) || q.mergedInto && reserved(q.mergedInto))
      throw new AnswerIssue("plan","Only the assigned risk review may edit this question.",[],"denied","changes");
    questionInputs.set(key,questionVersion(key));
    if(q.mergedInto)questionInputs.set(q.mergedInto,questionVersion(q.mergedInto));
  }
  for(const t of topics)if(t.questionId){
    if(reserved(t.questionId))throw new AnswerIssue("plan","Independent risk review pending.",[],"denied","topics");
    questionInputs.set(t.questionId,questionVersion(t.questionId));
  }
  const conflicted=(key:string)=>reserved(key) || questionInputs.get(key)!==questionVersion(key);
  const closingQuestion=(key:string)=>!deferred.has(key) && !!changes.get(key)?.disposition;
  // Retire only a superseded market condition owned by this exact topic.
  // The independent timer, other permissions and explicitly edited watches remain separate.
  const superseded=(row:Work,t:ResearchTopic,previous?:ResearchTopic)=>previous && t.id===row.topic &&
    row!==w && row.topicVersion===previous.version && previous.version!==t.version &&
    row.question===previous.questionId && waitingMonitor(row) && marketWake(row.wake!) &&
    !row.anchors?.length && !row.alsoTriggered?.length && !row.parent && !row.linkedViews?.length &&
    !m.work.some(child=>child.parent===row.id && activeWork(child)) &&
    !(plan.kind==="report" && plan.monitors.some(item=>item.id===row.id)) && editableMonitor(m,w,row,obs) &&
    !outsideBranch(m,w,row,obs);
  const closing=(row:Work)=>row!==w && (topics.some(t=>superseded(row,t,m.topics?.find(old=>old.id===t.id))) ||
    !!row.question && closingQuestion(row.question) && !w.riskReview ||
    topics.some(t=>t.id===row.topic && ["paused","closed"].includes(t.status)));
  const outside=(row:Work)=>outsideBranch(m,w,row,obs);
  if(m.work.some(row=>closing(row) && outside(row)))
    throw new AnswerIssue("plan","Monitor outside this work scope.",[],"denied","changes");
  // Topic reviews are always observation-only, even when scheduled by the
  // lead. Only replace the exact timer the topic owns, never an independent
  // investigation or a watch from another authorization scope.
  function priorTimers(topic:ResearchTopic,previous?:ResearchTopic){
    if(!topic.reviewAt || topic.reviewAt===previous?.reviewAt && topic.version===previous?.version)return [];
    if(topic.reviewAt<=clock.now())return;
    const timers=m.work.filter(row=>row!==w && row.topic===topic.id && row.question===topic.questionId &&
      row.trigger==="review" && row.wake?.kind==="time" && !["done","cancelled"].includes(row.state));
    if(timers.length>1)return;
    for(const row of timers){
      if(row.state!=="waiting" || !previous?.reviewAt || row.wake?.at!==previous.reviewAt ||
        row.topicVersion!==previous.version || row.revision!==w.revision || row.tradeListRevision!==w.tradeListRevision ||
        !row.observationOnly || row.wakeScope || row.riskReview || row.stage || row.parent || row.dependency ||
        row.dependencies?.length || row.anchors?.length || row.alsoTriggered?.length || row.linkedViews?.length ||
        row.once || row.scenario || row.revisit || row.requestScope || row.tradeList || row.targetMarkets ||
        !row.event.startsWith("review:"+topic.id+":"+previous.reviewAt+":") ||
        !m.receipts.some(r=>r.work===row.id && r.kind==="event" && r.status==="waiting" && r.ref===topic.id) ||
        m.work.some(child=>child.parent===row.id && !["done","cancelled"].includes(child.state)))return;
    }
    return timers;
  }
  const apply=(view?:string)=>{
    const before=plan.kind==="plan" && obs && topics.length?monitorAccess(m,w,obs,[],clock.now()).nextRefs:[];
    const timers=new Map(topics.map(t=>[t.id,priorTimers(t,m.topics?.find(old=>old.id===t.id))]));
    const blocked=new Set(topics.filter(t=>!timers.get(t.id)).map(t=>t.questionId));
    for(const [key,q] of changes) {
      const original=m.questions.find(item=>item.id===key);
      if(!original || blocked.has(key) || conflicted(key) || q.mergedInto && (conflicted(q.mergedInto) || blocked.has(q.mergedInto)) || disposed(original)){
        receipt(m,w,{kind:"event",action:"Question update superseded",status:"deferred",ref:key},clock);
        continue;
      }
      if(q.disposition) {
        // Preserve late obligations without failing a report after dispatch.
        if(deferred.has(key) || m.work.some(row=>row.question===key && closing(row) && outside(row))){
          receipt(m,w,{kind:"event",action:"Question still pending",status:"deferred",ref:key},clock);
          continue;
        }
        q.answer=q.state==="answered"?view:undefined;
        if(original.event.startsWith("outcome:")){
          const status=dispositionFor(original);
          if(!status.canClose){
            receipt(m,w,{kind:"event",action:"Outcome still pending",status:"deferred",ref:key},clock);
            continue;
          }
          if(q.state==="answered" && status.review)q.answer=status.review;
        }
        if(!w.riskReview)for(const row of m.work)if(row!==w && row.question===key)stop(row,q.reason!);
      }
      Object.assign(original,q);
      questionInputs.set(key,questionVersion(key));
    }
    for(const q of additions)m.questions.push({...q,view});
    if(!historical && !w.researchQuestion){
      const focus=topics.find(t=>t.id===w.topic)??topics.find(t=>t.status==="active")??topics[0];
      if(plan.kind==="report" && plan.researchQuestion)w.researchQuestion={text:plan.researchQuestion,source:"report",ref:view??w.id};
      else if(additions.length && plan.kind==="plan")w.researchQuestion={text:additions[0].text,source:"plan",ref:additions[0].id};
      else if(focus)w.researchQuestion={text:focus.question,source:"topic",ref:focus.id};
    }
    for(const topic of topics) {
      const previous=m.topics?.find(t=>t.id===topic.id);
      const stopping=["paused","closed"].includes(topic.status);
      const replace=timers.get(topic.id);
      if(!replace || topicInputs.get(topic.id)!==JSON.stringify(previous) || topic.questionId && conflicted(topic.questionId) ||
        !stopping && m.questions.some(q=>q.id===topic.questionId && disposed(q)) ||
        stopping && m.work.some(row=>row!==w && row.topic===topic.id && outside(row))){
        receipt(m,w,{kind:"event",action:"Topic still pending",status:"deferred",ref:topic.id},clock);
        continue;
      }
      let q=m.questions.find(q=>q.id===topic.questionId && !disposed(q));
      if(!q && !stopping){
        q={id:topic.questionId??clock.id(),event:"topic:"+topic.id,at:clock.now(),text:topic.question,view,
          state:topic.status==="waiting"?"waiting":"investigating"};
        m.questions.push(q);
        topic.questionId=q.id;
      }
      if(q && !q.disposition)q.text=topic.question;
      if(q && (topic.status==="active" || topic.status==="waiting") && !changes.has(q.id)){
        q.state=topic.status==="waiting"?"waiting":"investigating";
        q.reason=topic.reason;
        const prior=predecessor.get(q.id)??q.refs?.find(ref=>m.questions.some(old=>old.id===ref && old.event==="topic:"+topic.id));
        q.refs=prior?[...new Set([...topic.refs,prior])]:topic.refs;
      }
      if(q && topic.status==="closed"){
        q.state="abandoned";q.disposition=topic.reason;q.reason=topic.reason;
      }
      rememberTopic(m,topic,revisions.get(topic.id));
      if(previous && topic.version!==previous.version){
        for(const row of m.work){
          if(row.topic===topic.id && row.topicVersion!=null && topic.version!=null && before.includes(row.id)){
            const conflict={topic:topic.id,ref:row.id,from:row.topicVersion,to:topic.version};
            (w.supersededMonitors??=[]).push(conflict);
          }
          if(superseded(row,topic,previous))stop(row,"原假设已改版，停用旧行情条件");
        }
      }
      const status=topicTransition(previous,topic);
      if(status)receipt(m,w,{kind:"event",action:"研究课题变更",status,ref:topic.id,trigger:String(topic.version),
        result:w.snapshot},clock);
      if(q && topic.reviewAt && (topic.reviewAt!==previous?.reviewAt || topic.version!==previous?.version)){
        // enqueue deduplicates even cancelled events. A return to an earlier
        // time or a new hypothesis at that time needs a distinct commitment.
        const last=m.work.findLast(row=>row.topic===topic.id && row.trigger==="review" && row.wake?.kind==="time");
        const event=["review",topic.id,topic.reviewAt,w.id,topic.version,q.id,last?.id??"first"].join(":");
        const next=enqueue(m,event,topic.question,{trigger:"review",question:q.id,topic:topic.id,topicVersion:topic.version,original:view,
          state:"waiting",observationOnly:true,tradeListRevision:w.tradeListRevision,
          wake:{kind:"time",at:topic.reviewAt,reason:topic.condition??topic.question}},clock);
        for(const prior of replace)stop(prior,"复审时间已调整");
        receipt(m,next,{kind:"event",action:"课题复审",status:"waiting",ref:topic.id},clock);
      }
      if(["paused","closed"].includes(topic.status))
        for(const row of m.work)if(row!==w && row.topic===topic.id)stop(row,topic.reason);
    }
    if(plan.kind==="plan" && additions.length){
      w.anchors=[...new Set([...w.anchors??[],...additions.map(q=>q.id)])];
      for(const q of additions)receipt(m,w,{kind:"event",action:"Research in this work",status:"linked",ref:q.id},clock);
    }
    if(changes.size || topics.length || additions.length)
      receipt(m,w,{kind:"event",action:plan.kind==="plan"?plan.reason:"按问题更新进度与关注范围",
        status:"recorded",ref:view},clock);
  };
  // Resolve implicit closures again at commit. New sibling work may have
  // arrived while the risk check was pending.
  const changesWork=()=>topics.length>0 || m.work.some(row=>row!==w && row.question &&
    changes.get(row.question)?.disposition && activeWork(row) && row.stage!=="repair");
  return Object.assign(apply,{bindings,additions,changesWork,topics,closing,closingQuestion,removed});
}

export function prepareMonitors(m:Mandate,w:Work,plan:Judgment,obs?:Observation,supplements:Observation[]=[],
  projected?:Pick<ReturnType<typeof preparePlan>,"bindings"|"topics"|"closing"|"closingQuestion"|"removed">,clock=hostClock) {
  if(w.riskReview && plan.monitors.length)
    throw new AnswerIssue("plan","Position reviews cannot edit monitors. Use next for a read-only check.",[],"denied","monitors");
  const observationOnly=w.riskReview?true:w.observationOnly,tradeListRevision=w.tradeListRevision;
  const watches:MonitorCandidate[]=[];
  const keys=new Map<string,MonitorCandidate>();
  const subjectFor=(key?:string)=>projected?.topics.find(t=>t.id===key)??m.topics?.find(t=>t.id===key);
  function checkQuestion(key:string|undefined,field:string){
    if(key && (projected?.closingQuestion(key) || m.questions.some(q=>q.id===key && disposed(q))))
      throw new AnswerIssue("plan","Link a pending question only.",[],"monitor_condition",field);
  }
  function candidate(condition:Condition,scope:MarketContext|undefined,topic?:string,id?:string):MonitorCandidate {
    const subject=subjectFor(topic);
    if(topic && (!subject || ["paused","closed"].includes(subject.status)))
      throw new AnswerIssue("plan","Link an active topic id or a new topic key.",[],"plan","monitors.topic");
    checkQuestion(subject?.questionId,"monitors.topic");
    return {id,topic,condition,scope,observationOnly,revision:w.revision,question:subject?.questionId,topicVersion:subject?.version};
  }
  const requested=new Map<string,string>();
  const canReuse=(prior:Work)=>editableMonitor(m,w,prior,obs,supplements);
  const removedHere=(item:MonitorCandidate)=>!!item.cancel && !!item.id &&
    m.work.some(row=>row.id===item.id && row.state==="cancelled" && projected?.removed.has(row));
  function currentWatch(id:string,field:string,editing=true) {
    const prior=m.work.find(a=>a.id===id && waitingMonitor(a));
    if(!prior)throw new AnswerIssue("plan","Select a waiting monitor id. Omit id to add.",[],"monitor_condition",field);
    const identity=JSON.stringify([prior.wake,prior.wakeScope,prior.topic,prior.topicVersion,prior.question,
      prior.original,prior.wakeAfter,prior.at,prior.tradeList,prior.targetMarkets,prior.requestScope]);
    if(requested.has(id) && requested.get(id)!==identity)
      throw new AnswerIssue("plan","The selected monitor changed.",[],"monitor_condition",field);
    requested.set(id,identity);
    if(!canReuse(prior) || editing && outsideBranch(m,w,prior,obs,supplements))
      throw new AnswerIssue("plan","Monitor outside this work scope.",[],"denied",field);
    return prior;
  }
  function scopeFor(c:Condition) {
    const matches=(s:Observation)=>(!c.product || s.scope.products.includes(c.product)) &&
      (c.interval??obs?.scope.interval)===s.scope.interval;
    const source=obs && (matches(obs)?obs:supplements.find(s=>sameCutoff(obs,s) && matches(s) && validWake(c,s,clock.now())));
    if(c.interval && !source)throw new AnswerIssue("plan","Fetch evidence at the same cutoff for the "+c.interval+" second interval before registering this monitor.",[],"unavailable_period","interval");
    if(c.kind==="scan")throw new AnswerIssue("plan","Use next.kind=scan instead of a scan monitor.",[],"monitor_shape","monitors");
    if(!validWake(c,source,clock.now()))throw new AnswerIssue("plan","Check the monitor product, interval, source and time.",[],"monitor_condition","condition");
    if(!source)return;
    const allowed=allowedProducts(m,w,source);
    if(c.product && !allowed.includes(c.product) || c.kind==="bar" && !allowed.length)
      throw new AnswerIssue("plan","Monitor product outside the mandate.",[],"denied","product");
    return {...source.scope,products:c.product?[c.product]:allowed};
  }
  for(const [index,row] of plan.monitors.entries()) {
    const path="monitors["+index+"]";
    const prior=row.id?currentWatch(row.id,path+".id"):undefined;
    if(row.key && (row.id || row.cancel || keys.has(row.key) || m.work.some(a=>a.id===row.key)))
      throw new AnswerIssue("plan","Use a unique key only for a new monitor.",[],"monitor_shape",path+".key");
    if(row.cancel){
      if(!prior?.wake || row.condition || row.topic)
        throw new AnswerIssue("plan","Cancel by id only.",[],"monitor_shape",path+".id");
      watches.push({id:prior.id,condition:prior.wake,scope:prior.wakeScope,cancel:true});
      continue;
    }
    if(!row.condition || row.condition.kind==="none")
      throw new AnswerIssue("plan","Specify a monitor condition or explicitly cancel by id.",[],"monitor_shape",path+".condition");
    const topic=row.topic?(projected?.bindings.get(row.topic)??row.topic):prior?.topic??w.topic;
    const item=candidate(row.condition,scopeFor(row.condition),topic,prior?.id);
    if(prior?.wakeScope && (prior.wakeScope.interval!==item.scope?.interval ||
      prior.wakeScope.products.some(p=>!item.scope?.products.includes(p)) ||
      item.scope.products.some(p=>!prior.wakeScope!.products.includes(p))))
      throw new AnswerIssue("plan","Replace a monitor only within its original product and period.",[],"denied",path+".id");
    watches.push(item);
    if(row.key)keys.set(row.key,item);
  }
  let link:Work|undefined;
  let primary:MonitorCandidate|undefined;
  let next:Condition;
  if(plan.next.kind==="monitor"){
    const {ref,reason}=plan.next;
    primary=keys.get(ref)??watches.find(a=>a.id===ref);
    if(!primary)link=currentWatch(ref,"next.ref",false);
    const prior=link??(primary?.id?m.work.find(a=>a.id===primary!.id):undefined);
    const subject=prior?.topic?subjectFor(prior.topic):undefined;
    if(prior?.topicVersion!=null && subject?.version!=null && prior.topicVersion!==subject.version)
      throw monitorVersionIssue(prior,subject);
    checkQuestion(link?.question,"next.ref");
    const c=primary?.condition??link?.wake;
    if(!obs || w.riskReview || primary?.cancel || !c || !marketWake(c) ||
      link && (projected?.closing(link) || !linkableWatch(w,link,obs,subjectFor(link.topic),clock.now())))
      throw new AnswerIssue("plan","Use monitorPolicy.nextRefs or a new market watch key. Timers run independently.",[],"monitor_condition","next.ref");
    next={...c,reason};
  }else next=plan.next;
  // 现有巡查只在新事实到达时唤醒。这里不额外排队，也不产生等本人补件的工作。
  if(plan.next.kind==="scan"){
    const {reason,at,deadline,price,rule,and,direction,product}=plan.next;
    const commitment=/\b(?:recheck|review|verify|reassess|revisit|evaluate)\b.{0,40}\bnext (?:[0-9]+[mhd] )?(?:closed? )?(?:bar|candle|close)\b|(?:下[一个根]+|下根).{0,18}(?:收盘|K线).{0,20}(?:复核|复查|再查|重新评估)/i;
    if(!plan.monitors.some(m=>!m.cancel && ["bar","time"].includes(m.condition?.kind??"")) &&
      !plan.topics.some(t=>t.reviewAt) && commitment.test([reason,plan.followup,plan.claim].filter(Boolean).join("\n")))
      throw new AnswerIssue("plan","A next-close review was promised. Schedule a bar or time, or clarify that you only want new events.",
        [],"monitor_shape","next.kind");
    if(!obs || !reason.trim() || plan.next.interval || at || deadline || price || rule || and?.length || direction || product)
      throw new AnswerIssue("plan","沿用投资巡查时仅填写 kind=scan 和 reason。指定时点或条件请另设监控");
  }else if(plan.next.kind!=="none" && plan.next.kind!=="monitor") {
    const condition=plan.next;
    let topic=w.topic;
    if(!topic && condition.product){
      const product=obs?.instruments.find(i=>i.product.id===condition.product)?.product;
      const topics=projected?.topics??m.topics?.filter(t=>t.work===w.id);
      const matches=product && topics?.filter(t=>t.asset===assetKey(product) && ["active","waiting"].includes(t.status));
      if(matches?.length===1)topic=matches[0].id;
    }
    primary=candidate(condition,scopeFor(condition),topic);
    watches.push(primary);
  }
  // The runner checks the frozen plan before risk assessment and dispatch.
  function validate(at:number,committing=false){
    if((watches.length || link) && (w.tradeListRevision!==tradeListRevision ||
      !!(w.riskReview || w.observationOnly)!==!!observationOnly || w.revision!==m.revisions.at(-1)?.version))
      throw new AnswerIssue("plan","Monitor scope changed.",[],"denied","monitors");
    const checkSubject=(topic:string|undefined,version:number|undefined,question:string|undefined,field:string)=>{
      checkQuestion(question,field);
      if(!topic)return;
      const subject=committing?m.topics?.find(t=>t.id===topic):subjectFor(topic);
      if(!subject || !["active","waiting"].includes(subject.status) || subject.version!==version || subject.questionId!==question)
        throw new AnswerIssue("plan","The monitor topic changed.",[],"monitor_condition",field);
    };
    const pending=committing?watches.filter(item=>!removedHere(item)):watches;
    for(const item of pending){
      if(item.id)currentWatch(item.id,"monitors");
      if(item.cancel)continue;
      checkSubject(item.topic,item.topicVersion,item.question,"monitors.topic");
      if(JSON.stringify(item.scope)!==JSON.stringify(scopeFor(item.condition)))
        throw new AnswerIssue("plan","Monitor scope changed.",[],"denied","monitors");
    }
    if(link){
      currentWatch(link.id,"next.ref",false);
      checkSubject(link.topic,link.topicVersion,link.question,"next.ref");
      if(link.wake?.deadline!=null && link.wake.deadline<=clock.now())
        throw new AnswerIssue("plan","Select a current monitor.",[],"monitor_condition","next.ref");
    }
    const implicit=!committing && projected?m.work.flatMap(a=>a.state==="waiting" && a.wake && a.revision===w.revision &&
      !a.dependency && !a.dependencies?.length && projected.closing(a) && !watches.some(c=>c.id===a.id)
      ?[{id:a.id,condition:a.wake,cancel:true}]:[]):[];
    const policy=evaluateMonitorPolicy({mandate:m,work:w,candidates:[...pending,...implicit],nowMs:at,canReuse});
    if(!policy.allowed){
      throw new AnswerIssue("plan",policy.reasons.join("; "),[],policy.deferredReason??"monitor_policy","monitors");
    }
  }
  function apply(view:string,at:number){
    validate(at,true);
    // Project all removals first, just as in evaluateMonitorPolicy. A later cancellation
    // must not remove a watch already reused by another row of this same report.
    for(const item of watches)if(item.id && !removedHere(item))stopBranch(m,m.work.find(a=>a.id===item.id)!,"负责人调整了关注条件",undefined,clock);
    function reuse(existing:Work,main:boolean) {
      if(main && existing.original!==view && !existing.linkedViews?.includes(view))(existing.linkedViews??=[]).push(view);
      receipt(m,w,{kind:"event",action:"沿用已登记的关注条件",status:"reused",ref:existing.id},clock);
    }
    if(link)reuse(link,true);
    for(const [index,item] of watches.entries()) {
      if(item.cancel)continue;
      const {condition:c,question,topicVersion}=item;
      const existing=m.work.find(a=>reusableMonitor(m,a,w,item,at) && canReuse(a));
      if(existing){
        reuse(existing,item===primary);
        continue;
      }
      const watch=enqueue(m,"follow:"+view+":"+index,(c.kind==="input"?"等待补充 · ":"")+c.reason,
        {state:"waiting",wake:c,original:view,wakeScope:item.scope,wakeAfter:at,topic:item.topic,observationOnly,
          question,topicVersion,tradeListRevision:w.tradeListRevision},clock);
      const window=item.scope && ["bar","price","condition"].includes(c.kind)?
        (c.product??item.scope.products.join("、"))+" · "+item.scope.interval+" 秒收盘 · ":"";
      receipt(m,watch,{kind:"event",action:window+c.reason,status:"waiting",ref:view},clock);
    }
  }
  return Object.assign(apply,{validate,next});
}
