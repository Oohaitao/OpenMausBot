import {validateWait,trackWait,type waitContext} from "./wait-investigation.ts";
import {judgmentTransitions} from "./judgment-health.ts";
import {recordComparison} from "./quality-comparison.ts";
import {paperWork} from "./records.ts";
import {reportEvidenceDomain} from "./evidence-domain.ts";
import {recordMethods} from "./method-proof.ts";
import {checkReviewWindows} from "./feedback.ts";
import {offerReview,recordFeedback} from "./work-review.ts";
import {statedInConversation} from "../memory-capture.ts";
import {isEnglishMemory} from "../memory-language.ts";
import { investmentMode, canRun, investmentDestination, isReserveReview, type Delivery } from "../../shared/agency.ts";
import type { Mandate, Observation, Report, Work } from "../../shared/agency.ts";
import { digest, noticeTime, requiresBinding, reserveReview, reviewDue, watchReserves } from "../life/commitments.ts";
import type { Host } from "./host.ts";
import { capitalGap, type KnowledgeBase } from "./knowledge.ts";
import { appliedFeedback, authoredDecision, ownerInput, priorCounterexample, reviewOpportunity, attendStall, stallEvidence } from "./continuity.ts";
import { cancelActive, current, enqueue, id, latest, question, receipt, topicFocus, type Ledger } from "./ledger.ts";
import type { Judgment } from "./reasoning.ts";
import type { Repairs } from "./repair.ts";
import { prepareMonitors, preparePlan, stopBranch } from "./planning.ts";
import { recordUsage, routineWork, triggerOf } from "./efficiency.ts";
import { collaboratorsFor,departmentMember,packets,type DepartmentHooks } from "./packet.ts";
import { createInferenceBreaker, InferenceBreakerError, type InferenceBreaker } from "./inference-breaker.ts";
import { fingerprint, interruptReads, ready, researchJobs, shortError } from "./research-jobs.ts";
import { AnswerIssue, checkRefs, conflictingExample, diagnose, queueCorrection, type FailureStage } from "./correction.ts";
import { checkReportReferences } from "./references.ts";
import { readDirectory, sameCutoff } from "./evidence-access.ts";
import { executeProposal, formalWork, liveReceipts, recoverDispatch } from "./live.ts";
import {currentMarketWatch} from "./monitor-policy.ts";
import { marketWakes } from "./market-wakes.ts";
import { signalWindow } from "./outcome.ts";
import { observationService } from "./observation.ts";
import { authorizedLead } from "./role-bindings.ts";
import { INTENT_PROTOCOL, canonicalTargets } from "./intent.ts";
import { linkPositionReview, reviewScopeValid } from "./position-review.ts";
import {atDecision,opportunityContext,type reviewIdeas} from "./opportunities.ts";

type IdleInput={
  trigger:string;hasOpenPosition:boolean;hasUnreadNews:boolean;hasDueReview:boolean;
  currentPrice?:number|null;priorPrice?:number|null;currentOi?:number|null;priorOi?:number|null;
  currentFunding?:number|null;priorFunding?:number|null;takerBuyRatio?:number|null;
};
export interface InvestmentHooks extends DepartmentHooks {
  shouldSkipIdleScan?:(input:IdleInput)=>{skip:boolean;reason:string;deltas:Record<string,number|null|undefined>};
  // The connector owns lightweight model selection and parsing. It receives no account details.
  marketScout?:(evidence:Record<string,unknown>,infer?:Host["infer"])=>Promise<{verdict:"quiet"|"escalate";summaryEn:string;
    escalationReason?:string;citedRefs:string[];modelTier:"lightweight"}>;
}

// No hook, missing facts, a due review or an earlier model turn: continue normally.
// Only a fresh routine scan can be closed without synthesizing a judgment.
type Triage = {outcome:"bypass"|"idle"|"quiet"|"escalate"|"error";reason:string};
export async function quietScan(m:Mandate,w:Work,obs:Observation,hooks:InvestmentHooks,
  trace?:{record:(entry:Triage)=>void;infer:Host["infer"]}){
  const record=(outcome:Triage["outcome"],reason:string)=>{trace?.record({outcome,reason});};
  const bypass=(reason:string)=>record("bypass",reason);
  if(m.views?.some(v=>v.opportunities?.length)&&opportunityContext(m,w,obs)?.pending.length)
    return bypass("open_opportunity");
  // observation.scan records its own question before enqueueing the work.
  // Only this exact synthetic question may be closed by a quiet verdict.
  const own=w.question && m.questions.find(q=>q.id===w.question && q.event===w.event &&
    w.event.startsWith("scan:") && q.text===w.task && q.view===w.original && !q.disposition);
  if(!hooks.shouldSkipIdleScan && !hooks.marketScout)return bypass("disabled");
  if(!routineWork(m,w) || triggerOf(w)!=="scan" || w.wake || w.hit || w.question && !own || w.anchors?.length ||
     w.alsoTriggered?.length || w.topic || w.evidenceProducts?.length || w.manualRetry ||
     w.correction || w.expanded || w.recall || m.receipts.some(r=>r.work===w.id && r.kind==="model"))return bypass("non_routine");
  if(obs.portfolio?.status!=="AVAILABLE")return bypass("portfolio_unknown");
  if(obs.portfolio.positions?.length!==0 || obs.portfolio.orders?.length!==0)return bypass("exposure_or_orders");
  if(w.probeGap || m.scan?.error || obs.discovery?.gaps?.length)return bypass("gap");
  if(obs.discovery?.events.some(e=>e.kind==="news" || e.severity==="HIGH") ||
     w.scanEvents?.some(e=>e.kind!=="market" || e.severity==="HIGH" || e.revision))return bypass("news_or_event");
  if(m.questions.some(q=>q!==own && !q.disposition && (q.view || q.event.startsWith("plan:"))))return bypass("due_review");
  if(obs.instruments.length!==1)return bypass("instrument_count");
  const [i]=obs.instruments;
  const [last,now]=i.data.bars?.slice(-2)??[];
  const [a,b]=(i.data.derivatives?.slice(-2)??[]) as {source:string;available_at:number;open_interest:number;funding_rate:number}[];
  if(!now || !last || !a || !b || i.gaps || i.error || i.missing?.length || !a.source || a.source!==b.source ||
    !now.source || now.source!==last.source || now.close_at-last.close_at!==obs.scope.interval ||
    now.flow_available_at==null || now.taker_buy_ratio==null ||
    !(last.close_at<=last.available_at && last.available_at<=obs.as_of &&
      now.close_at<=now.available_at && now.available_at<=obs.as_of && now.close_at<=now.flow_available_at && now.flow_available_at<=obs.as_of &&
      a.available_at<b.available_at && b.available_at<=obs.as_of &&
      obs.as_of-now.close_at<=obs.scope.interval && obs.as_of-b.available_at<=obs.scope.interval))return bypass("missing_or_stale");
  const input={trigger:"scan",hasOpenPosition:false,hasUnreadNews:false,hasDueReview:false,
    currentPrice:now.c,priorPrice:last.c,currentOi:b.open_interest,priorOi:a.open_interest,
    currentFunding:b.funding_rate,priorFunding:a.funding_rate,takerBuyRatio:now.taker_buy_ratio};
  if(![now.c,last.c,b.open_interest,a.open_interest,b.funding_rate,a.funding_rate,now.taker_buy_ratio].every(Number.isFinite) ||
    Math.min(now.c,last.c,a.open_interest,b.open_interest)<=0 || now.taker_buy_ratio<0 || now.taker_buy_ratio>1)return bypass("invalid_values");
  try{
    const idle=hooks.shouldSkipIdleScan?.(input);
    if(idle?.skip){
      record("idle","deterministic");
      return {kind:"idle",reason:idle.reason,deltas:idle.deltas};
    }
    if(!hooks.marketScout)return record("escalate","chief_required");
    const evidence={product:i.product,as_of:obs.as_of,interval:obs.scope.interval,
      refs:["0.bars","0.derivatives"],input,source:{
        bars:now.source,derivatives:b.source,close_at:now.close_at,available_at:now.available_at,
        flow_available_at:now.flow_available_at,derivatives_at:b.available_at}};
    const scout=await (trace?hooks.marketScout(evidence,trace.infer):hooks.marketScout(evidence));
    if(scout?.modelTier==="lightweight" && scout.verdict==="quiet" && scout.summaryEn.trim() &&
       /^[\x20-\x7E\n]+$/.test(scout.summaryEn) && scout.summaryEn.split("\n").length<=3 && scout.citedRefs.length &&
       scout.citedRefs.every(ref=>["0.bars","0.derivatives"].includes(ref))){
      record("quiet","scout");
      return {kind:"scout",...scout};
    }
    if(scout?.verdict!=="escalate")return record("error","invalid_verdict");
    record("escalate",["no_lightweight_model_available","scout_identity_unavailable"].includes(scout.escalationReason??"")?
      scout.escalationReason!:"chief_required");
  }catch{record("error","triage_unavailable");}
}

export function runner(ledger:Ledger,host:Host,memory:KnowledgeBase,repair:Repairs,breaker:InferenceBreaker=createInferenceBreaker(),
  hooks:InvestmentHooks={}) {
  const startedAt=Date.now();
  breaker.restore(ledger.all().flatMap(m=>m.receipts));
  const active=new Set<string>(),checking=new Set<string>();
  const checkWakes=marketWakes(ledger,host);
  const jobs=researchJobs(ledger,host,memory);
  const packet=packets(ledger,host,memory,jobs,breaker,hooks);
  const checkLive=liveReceipts(ledger,host,memory);
  const observations=observationService(ledger,host,jobs,memory);
  let timer:NodeJS.Timeout|undefined;

  function requireLead(m:Mandate,w:Work){
    const agent=current(m).profile.agent;
    const actor=host.agents().find(a=>a.id===agent);
    const member=actor && departmentMember(actor,hooks);
    if(!authorizedLead(host,agent) || !member || !hooks.canMutateInvestmentPortfolio?.(member))
      throw new AnswerIssue("plan","Only the authorized investment lead can propose targets or change monitors.",[],"denied","agent");
    if((host.defaults?.()?.tradeListRevision??0)!==(w.tradeListRevision??0))
      throw new AnswerIssue("plan","The trade list changed. Recheck the current scope.",[],"denied","tradeListRevision");
  }

  function effectiveSelection(m:Mandate,w?:Work){
    const p=current(m).profile;
    const saved=host.defaults?.();
    const agent=host.agents?.().find(a=>a.id===p.agent);
    return w?.override ?? (saved?.agent===p.agent?saved.model:undefined) ?? agent?.model;
  }

  function finishPaper(m:Mandate,w:Work,decision:Judgment) {
    if(!jobs.simulationAccess(m,w))throw new Error("模拟权限已变化，保留原回执");
    if(!["wait","hold","unresolved"].includes(decision.action) || decision.targets.length || decision.monitors.length ||
      decision.next.kind!=="none" || decision.topics.length || decision.changes.length || decision.assessments?.length ||
      decision.followup || decision.paperExperiment || decision.experience || decision.ownerCorrection || decision.retireSkills?.length ||
      decision.learning || decision.disposition || decision.reviewBars || decision.expiresAt || decision.researchQuestion)
      throw new AnswerIssue("plan","Finish this paper study without changing the standing mandate. Use next.kind=none.");
    if(decision.action!=="unresolved" && !decision.uses.some(u=>u.ref==="paper.change" || u.ref.startsWith("paper/") ||
        m.work.some(j=>j.id===u.ref && j.parent===w.id && j.stage==="nautilus_sim" && j.state==="done" && j.artifact)))
      throw new AnswerIssue("reference","Cite a paper observation or mark the result unresolved.");
    const {action,thesis,claim,counter,change,invalidation,uses,next,finding,notify}=decision;
    const view:Report={id:id(),work:w.id,revision:w.revision,at:Date.now(),reviewed:w.original,
      action,thesis,claim,counter,change,invalidation,uses,next,finding,notify};
    m.views.push(view);
    w.state="done";w.finished=view.at;w.artifact=ledger.artifact(view);
    receipt(m,w,{kind:"event",action:"Paper review",status:"recorded",ref:view.id,result:w.artifact});
    const channel=w.replyTo??current(m).profile.delivery;
    if(notify && channel && channel.chat>0)
      schedule(m,{view:view.id,state:"scheduled",id:"mandate-"+view.id,at:noticeTime(current(m).profile,view),channel});
    ledger.save(m);
  }

  async function finish(m:Mandate,w:Work,decision:Judgment,obs:Observation|undefined,known:Set<string>,reserve:unknown,
    enter:(stage:FailureStage)=>void,directory:string[],shown:Record<string,unknown>,memoryRefs?:string[],applicationQuestion?:string,reviewQuestion?:string,
    ideas?:ReturnType<typeof reviewIdeas>) {
    const action=decision.action;
    checkReportReferences(m,w,decision,known,directory,memoryRefs);
    if(w.trigger==="paper")return finishPaper(m,w,decision);
    if(obs)validateWait(m,w,decision,shown.waitReview as ReturnType<typeof waitContext>);
    if(obs)checkReviewWindows(m,decision.assessments,obs,reviewQuestion,shown);
    if(w.scanEvents?.some(e=>e.kind==="signal" && e.trigger_value?.wake) &&
      !decision.uses.some(u=>u.ref==="trigger" && u.use!=="cite" && u.reason.trim()))
      throw new AnswerIssue("reference","Adopt or reject trigger in uses. Explain its window and counterevidence.",["trigger"],"trigger_evidence","uses");
    if(known.has("trigger.news") && w.scanEvents?.some(e=>e.kind==="news" && e.source==="情报负责人") &&
      !decision.uses.some(u=>u.ref==="trigger.news" && u.reason.trim()))
      throw new AnswerIssue("reference","Address trigger.news separately in uses. Explain its impact or why it is background.",["trigger.news"],"trigger_evidence","uses");
    // A one-off observation can conclude "wait" without subscribing the owner.
    if(!w.once && !w.revisit && !w.scenario && decision.next.kind==="none" && ["wait","unresolved"].includes(action))
      throw new AnswerIssue("format","等待时需要下次核查条件");
    const retired=decision.retireSkills?.map(item=>{
      checkRefs(item.refs,known,"retireSkills.refs",directory,memoryRefs);
      const entry=jobs.skills(m).find(({skill:s})=>s.name===item.name && s.version===item.version && s.status==="available");
      if(!entry || !obs || w.revisit || w.scenario || !current(m).profile.memory)
        throw new AnswerIssue("reference","只能暂停已登记并可用的当前研究技能");
      return {...entry,item};
    });
    const mutates=!!obs && (action==="propose" || !!ideas?.rows.length || decision.monitors.length>0 || decision.topics.length>0 ||
      decision.changes.length>0 || !["none","scan"].includes(decision.next.kind));
    const applyPlan=preparePlan(m,w,decision,known,obs,directory,memoryRefs,{read:ledger.read,reviewQuestion,shown});
    const requiresLead=()=>mutates || m.domain==="investment" && applyPlan.changesWork();
    const checkAuthority=()=>{if(requiresLead())requireLead(m,w);};
    checkAuthority();
    const watch=w.once || w.revisit || w.scenario ? undefined : prepareMonitors(m,w,decision,obs,(w.evidence??[]).map(hash=>ledger.read<Observation>(hash)).filter(o=>obs && sameCutoff(obs,o)),applyPlan);
    const next=watch?.next??decision.next;
    if(next.kind==="monitor")throw new AnswerIssue("plan","A one-off or historical report cannot link a monitor.",[],"monitor_condition","next.ref");
    const view:Report={
      id:id(),previous:latest(m)?.id,reviewed:w.original,scenario:w.scenario,work:w.id,revision:w.revision,at:Date.now(),snapshot:w.snapshot,
      thesis:decision.thesis,claim:decision.claim,counter:decision.counter,change:decision.change,invalidation:decision.invalidation,
      uses:decision.uses,action,next,waitReview:decision.waitReview,learning:decision.learning,finding:decision.finding,notify:decision.notify,assessments:decision.assessments,
      ...(ideas?.errors.length?{opportunityIssues:ideas.errors}:{}),
    };
    if(ideas?.rows.length)view.opportunities=ideas.rows.map(row=>atDecision(row,view.at));
    const urgent=!!w.riskReview || w.trigger==="risk" || !!w.hit && !!w.probeGap ||
      view.assessments?.some(a=>a.positionInvalidated) ||
      w.scanEvents?.some(e=>e.kind==="portfolio" || e.kind==="news" && e.severity==="HIGH" && !e.upcoming);
    let deferred:AnswerIssue|undefined;
    const validateWatch=()=>{
      if(!watch || deferred)return;
      try{watch.validate(view.at);}
      catch(error){
        // Only an otherwise valid redundant follow-up may be separated from
        // urgent work. Every target has already passed the signed-lot checks.
        const protective=view.intent?.targets.every(t=>["close","reduce","protect"].includes(t.intent??""));
        if(!(error instanceof AnswerIssue) || !["monitor_cooldown","monitor_duplicate"].includes(error.code) ||
          !(view.intent?protective:urgent || decision.notify===true))throw error;
        deferred=error;
      }
    };
    if(obs) {
      const {pool,interval,products,include}=obs.scope;
      const bars=decision.reviewBars??1;
      if(bars && !w.once && !w.scenario && !w.revisit && products.length && include.includes("bars")){
        const until=(Math.floor(Math.max(obs.as_of,view.at/1000)/interval)+bars)*interval;
        view.reviewWindow={pool,products:[...products],interval,bars,until};
      }
      view.signalReview=signalWindow(w,view,obs);
      if(["deliver","learn"].includes(action))throw new AnswerIssue("format","等待明确的投资判断");
      if(!decision.uses.length && action!=="unresolved")throw new AnswerIssue("format","缺少可追溯的投资依据");
      if(action==="propose"){
        if(w.revisit)throw new Error("历史样本仅供复看，请用最新事实单独评估敞口");
        if(!decision.targets.length || !decision.expiresAt)throw new AnswerIssue("format","需给出具体目标和意图有效期");
        const basis=ledger.read<Observation>(jobs.riskInput(w,decision.targets));
        const targets=canonicalTargets(basis,decision.targets).map(row=>row.target);
        if(w.riskReview && (targets.length!==1 || targets[0].product!==w.riskReview.product ||
          !["close","reduce","protect"].includes(targets[0].intent)))
          throw new AnswerIssue("plan","Only reduce, close or protect the reviewed position.",[],"plan","targets");
        view.intent={id:id(),pool:obs.scope.pool,targets,protocol:INTENT_PROTOCOL,expiresAt:decision.expiresAt,
          accounts:obs.portfolio.accounts.map(a=>a.id)};
      }
      validateWatch();
      enter("risk");
      view.risk=await jobs.assess(m,w,view.intent?.targets??[],view.intent?.expiresAt);
      if(!ready(m,w))return;
      const conflict=view.intent && view.risk.conflicts?.find(code=>code.startsWith("INTENT_") &&
        !["INTENT_EXPIRED","INTENT_OR_SNAPSHOT_STALE","INTENT_PROTOCOL_REQUIRED"].includes(code));
      if(conflict && !m.receipts.some(r=>r.work===w.id && r.action==="实盘派单")){
        enter("plan");
        throw new AnswerIssue("plan","Quant rejected "+conflict+". Reconsider the original objective. Never renew the deadline.",[],"plan","targets");
      }
      view.risk.modeState=investmentMode(current(m).profile,m.status,view.risk.accountGrant,w,host.settingsError?.());
      const checkMemory=()=>{
        const revoked=w.recall?.items.filter(i=>view.uses.some(u=>u.ref===i.ref) && !memory.visibleRef(m,i.ref,w));
        if(w.correctionVersion && w.correctionVersion!==host.experiences?.correctionVersion?.(current(m).profile.agent))
          throw new AnswerIssue("reference","Owner corrections changed.",[],"revoked","memory");
        if(revoked?.length || view.uses.some(u=>w.experienceRefs?.includes(u.ref) && !host.experiences?.visible(current(m).profile.agent,u.ref)))throw new AnswerIssue("reference","Memory was withdrawn during risk checks.",[],"revoked","memory");
      };
      checkMemory();
      checkAuthority();
      validateWatch();
      enter("execution");
      if(view.intent)await executeProposal(m,w,view,obs,jobs,host,ledger,checkMemory,reserve);

      if(!ready(m,w)){
        if(view.execution){m.views.push(view);ledger.save(m);}
        return;
      }
    } else if(decision.targets.length || ["propose","hold"].includes(action))throw new Error("个人事项没有投资授权");
    else validateWatch();
    enter("commit");
    try{checkAuthority();}catch(error){
      // Never lose the venue receipt even if the original role changed in flight.
      if(view.execution){m.views.push(view);ledger.save(m);}
      throw error;
    }
    const p=current(m).profile;
    const previous=m.views.find(v=>v.id===w.original);
    const rejected=view.execution?.status==="REJECTED" && view.execution.reason;
    const reasons=[...new Set([...view.risk?.conflicts??[],...(rejected?[rejected,...view.risk?.missing??[]]:[])])];
    const newConflict=view.intent && reasons.some(k=>k!==previous?.execution?.reason &&
      !previous?.risk?.conflicts?.includes(k) && !previous?.risk?.missing?.includes(k));
    const formal=formalWork(m,w);
    applyPlan(view.id);
    if(!w.once && !w.revisit && !w.scenario){
      const focus=topicFocus(m,w,obs).topic;
      const subjects=m.topics?.filter(t=>t.work===w.id || t.id===focus?.id);
      if(subjects?.length)view.subjects=subjects.map(({id,version,work,owner,questionId})=>({id,version,work,owner,questionId}));
    }
    for(const {skill,owner,item} of retired??[]){
      skill.status="suspended";skill.lastFailure=item.reason;
      for(const k of owner.knowledge)if(k.evidence?.sources.includes(skill.work))k.reviewRequired=view.id;
      receipt(m,w,{kind:"event",action:"停用技能 · "+skill.name+" "+skill.version,status:"suspended",
        ref:skill.work,result:ledger.artifact(item)});
      if(owner!==m)ledger.save(owner);
    }
    m.views.push(view);
    w.state="done";w.finished=Date.now();w.artifact=ledger.artifact(view);
    receipt(m,w,{kind:"event",action:"保存判断",status:"recorded",ref:view.id,result:w.artifact});
    if(obs){
      recordFeedback(m,w,view,obs,ledger);
      recordMethods(ledger,m,view);
      recordComparison(ledger,m,w,view,obs);
    }
    const simulation=paperWork(m,w.id);
    if(decision.paperExperiment && m.domain==="investment"){
      const experiment=jobs.requestExperiment(m,w,view,decision.paperExperiment);
      receipt(m,w,{kind:"event",action:"Paper experiment",status:experiment?"queued":"unavailable",ref:experiment?.id});
    }
    const canLearn=!simulation && (m.domain!=="investment" || reportEvidenceDomain(m,view,undefined,ledger.all())==="live");
    const invalidation=!!obs && !simulation && linkPositionReview(m,w,view,obs,ledger,
      canLearn && host.investmentOwner?.()===m.owner && authorizedLead(host,p.agent));
    if(canLearn && host.experiences && !decision.experience && !decision.ownerCorrection)offerReview(m,w,view);
    if(!w.scenario && !w.revisit) {
      if(w.once) {
        // 长期委托的一次追问不接管主线，也不取消原先的唤醒。
        if(w.trigger!=="ask" && !isReserveReview(w))m.status="paused";
      } else if(newConflict && !invalidation && !w.event.startsWith("risk:")) {
        const retry=enqueue(m,"risk:"+view.id,"Proposal rejected. Recheck capital and market data, revise or wait. "+reasons.join(", "),
          {original:view.id,override:w.override,context:w.requestScope,replyTo:w.replyTo,trigger:"risk",
            observationOnly:!formal || rejected==="CASH_RESERVE_CHANGED"});
        question(m,retry,retry.task,view.id);
      } else if(!deferred){
        try{watch?.(view.id,view.at);}
        catch(error){
          // A watch may change during preflight or dispatch. Never reopen the
          // order path or lose its receipt to retry a stale follow-up.
          if(!(error instanceof AnswerIssue))throw error;
          deferred=error;
        }
      }
      if(deferred){
        const original=m.receipts.findLast(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake");
        const diagnosis=diagnose(deferred,"monitor",original?.id);
        const pending={id:id(),event:"monitor:deferred:"+view.id,at:Date.now(),view:view.id,
          text:"Recheck the deferred monitor request against the original decision and current scope.",state:"investigating" as const};
        m.questions.push(pending);
        const event=receipt(m,w,{kind:"event",action:"Monitor change deferred",status:"deferred",ref:view.id,
          input:original?.result,result:ledger.artifact({diagnosis,question:pending.id,next:decision.next,monitors:decision.monitors})});
        Object.assign(event,{diagnosis});
      }
      if(!w.once && m.domain==="investment" && decision.followup){
        const q=applyPlan.additions.find(q=>q.text===decision.followup);
        if(q){
          const next=m.work.find(a=>(a.original===view.id || a.linkedViews?.includes(view.id)) && a.state==="waiting" && a.wake);
          if(next){
            next.anchors=[...new Set([...next.anchors??[],q.id])];
            q.state="waiting";
            const saved=m.questions.find(item=>item.id===q.id);
            if(saved)saved.state="waiting";
            receipt(m,next,{kind:"event",action:"Scheduled follow-up",status:"linked",ref:q.id});
          }else if(decision.next.kind==="none"){
            const next=enqueue(m,"followup:"+q.id,q.text,{trigger:"research",question:q.id,original:view.id,
              observationOnly:w.observationOnly,tradeListRevision:w.tradeListRevision});
            receipt(m,next,{kind:"event",action:"Research follow-up",status:"linked",ref:q.id});
          }
        }
      }
      const channel=w.replyTo??(w.once && w.trigger==="ask"?undefined:p.delivery);
      const assigned=w.once || w.replyTo || ["ask","revise","resume","owner"].includes(w.trigger??"") ||
        !w.trigger && !w.wake && !!w.question && !w.original;
      const important=invalidation || urgent || !!view.intent || newConflict || view.execution && view.execution.status!=="OBSERVATION";
      const notify=m.domain!=="investment"?decision.notify!==false:decision.notify===true || important;
      if(channel && (assigned || notify))schedule(m,{view:view.id,state:"scheduled",id:"mandate-"+view.id,at:noticeTime(p,view),channel});
      else if(m.domain==="investment" && channel)receipt(m,w,{kind:"event",action:"保留在决策记录",status:"silent",ref:view.id});
    }
    if(obs && !simulation)trackWait(m,w,view);
    ledger.save(m);
    if(view.execution)void checkLive().catch(()=>{});
    const change=decision.experience,correction=decision.ownerCorrection;
    const destination=w.replyTo??p.delivery;
    const personal=!simulation && host.experiences && p.memory && !w.once && !w.revisit && !w.scenario &&
      (!destination || destination.chat>0)?host.experiences:undefined;
    if(correction && personal && ownerInput(m,w) &&
       (!correction.replaces || w.experienceRefs?.includes(correction.replaces) && known.has(correction.replaces)) &&
       statedInConversation({kind:"decision",aboutUser:false,text:correction.lesson,evidence:correction.quote},
         [{person:w.task,bot:""}],false)){
      const result=await personal.add(p.agent,{kind:"correction",at:w.at,text:correction.lesson,replaces:correction.replaces,
        quote:correction.quote,source:"work/"+w.id+"/owner/v"+w.revision}).catch(()=>undefined);
      receipt(m,w,{kind:"memory",action:"本人纠正",ref:result?.ref??view.id,status:result?.status??"unverified"});
      ledger.save(m);
    }
    if(canLearn && change && personal && obs && !capitalGap(view)){
      const refuted=decision.assessments?.find(a=>{
        if(a.result!=="refuted" || !change.refs.includes(a.ref))return false;
        const id=m.questions.find(q=>q.id===a.ref)?.view??a.ref;
        const prior=m.views.find(v=>v.id===id);
        return prior && authoredDecision(m,p.agent,prior) && prior.at<view.at &&
          (prior.outcome?.evidence && prior.outcome.assessedAt<=obs.as_of*1000 ||
           prior.signalReview?.evidence && prior.signalReview.to<=obs.as_of);
      });
      const earlier=w.feedbackRef && change.refs.includes(w.feedbackRef)?priorCounterexample(m,w,obs):undefined;
      const earlierRef=earlier && !capitalGap(earlier.prior) && !capitalGap(earlier.view)?earlier.ref:undefined;
      const review=applicationQuestion && change.refs.includes(applicationQuestion) &&
        decision.assessments?.some(a=>a.ref===applicationQuestion && a.refs.includes("reviewResult"))
        ?m.questions.find(q=>q.id===applicationQuestion):undefined;
      const assessed=review && m.views.find(v=>v.id===review.view);
      const application=assessed && !capitalGap(assessed)?appliedFeedback(m,p.agent,assessed,obs.as_of*1000):undefined;
      const appliedRef=application && change.reason && change.invalidIf?review?.id:undefined;
      const source=refuted?.ref??earlierRef??appliedRef??change.refs.find(ref=>m.work.some(job=>job.parent===w.id && job.id===ref &&
        job.state==="done" && job.artifact && ["research","skill","program","intelligence"].includes(job.stage??"")));
      // Keep the original assessment and its account details in the report. Only a scoped lesson goes into the subject.
      const text=["Previous view: "+change.before,"Revised view: "+change.after,
        change.reason && "Reason: "+change.reason,"Scope: "+change.boundary,
        change.invalidIf && "Invalid if: "+change.invalidIf,
        refuted || earlierRef?"A counterexample, not a general rule.":"Provisional until independently tested."].filter(Boolean).join("\n");
      const result=source && change.refs.every(ref=>known.has(ref)) && isEnglishMemory(text) &&
        await personal.add(p.agent,{kind:"revision",at:view.at,text,category:refuted || earlierRef?"incident":"method",
          application:source===review?.id?application?.source:undefined,
          source:source===earlierRef?earlierRef:"work/"+w.id+"/view/"+view.id+"/v"+w.revision+"/"+source}).catch(()=>undefined);
      if(result && result.status==="committed" && refuted && change.supersedes && w.experienceRefs?.includes(change.supersedes) && known.has(change.supersedes))
        personal.retireMethod(p.agent,change.supersedes,view.id+"/"+refuted.ref);
      receipt(m,w,{kind:"memory",action:"个人认识修订",ref:result?result.ref:view.id,status:result?result.status:"unverified"});
      ledger.save(m);
    }
    if(canLearn && obs && p.memory && !w.revisit && !w.scenario && memory.state()==="ready")
      await memory.learn(m,view,obs).catch(()=>undefined);
    if(canLearn && p.memory && !w.revisit && !w.scenario){
      memory.reportCited?.(m,w,view.uses);
      const expRefs=view.uses.filter(u=>u.use!=="reject" && w.experienceRefs?.includes(u.ref)).map(u=>u.ref);
      if(expRefs.length)host.experiences?.reportCited?.(p.agent,"work:"+w.id,expRefs);
    }
    if(canLearn && view.finding && obs && !w.revisit && !w.scenario && p.memory && memory.state()==="ready" &&
      !capitalGap(view) && view.uses.length && view.action!=="unresolved" && view.risk && !view.risk.conflicts?.length &&
      ["NO_INTENT","OBSERVATION_WITHIN_LIMITS","OBSERVATION_WITH_WARNINGS"].includes(view.risk.status))
      await memory.finding(m,w,view,obs).catch(()=>undefined);
  }

  async function triage(m:Mandate,w:Work,obs:Observation){
    let summary:Triage={outcome:"error",reason:"unknown"};
    let failed=false;
    const quiet=await quietScan(m,w,obs,hooks,{
      record:value=>{summary=value;},
      infer:async(agent,selection,input)=>{
        const row=receipt(m,w,{kind:"event",action:"盘面初筛调用",status:"requested",trigger:"scout",source:"api",model:selection});
        ledger.save(m);
        try{
          const result=await host.infer(agent,selection,input,{mandate:m.id,work:w.id,question:w.question,
            event:w.event,trigger:"scout",receipt:row.id});
          recordUsage(row,result.usage,row.at);
          failed=!!result.error || !result.text?.trim();
          Object.assign(row,{status:failed?"unavailable":"received",request:result.requestId,actualModel:result.actualModel});
          return result;
        }catch(e){
          failed=true;
          row.status="unavailable";recordUsage(row,undefined,row.at);
          throw e;
        }
      },
    });
    if(failed)summary={outcome:"error",reason:"scout_unavailable"};
    const row=receipt(m,w,{kind:"event",action:"常规巡查初筛",trigger:"triage",
      status:quiet && !failed?"quiet":summary.outcome,result:quiet && !failed?ledger.artifact(quiet):undefined});
    Object.assign(row,{triage:summary});
    return failed?undefined:quiet;
  }

  // A change to the cash floor calls for a balance check only. Keep model actions, memory,
  // order intent, monitoring and the owner's existing delivery queue out of this path.
  async function checkReserve(m:Mandate,w:Work){
    const p=current(m).profile;
    const bound=()=>m.owner && host.investmentOwner?.()===m.owner && authorizedLead(host,p.agent) &&
      current(m).profile===p && (!p.until || p.until>Date.now());
    if(!p.market || !bound())throw new Error("现金预留复核的委托或账户绑定已变化");
    w.once=true;w.observationOnly=true;w.trigger="reserve";
    const {pool,interval}=p.market;
    const obs=await jobs.tool<Observation>(m,w,"snapshot",{pool,interval,products:[],target_products:[],lookback:1,include:[],required:[]});
    if(!ready(m,w))return;
    if(!bound() || !obs.id || obs.scope.pool!==pool || obs.portfolio.pool!==pool)
      throw new Error("现金预留复核未能核实同一资金池");
    w.snapshot=ledger.artifact(obs);
    const risk=await jobs.assess(m,w,[]);
    if(!ready(m,w))return;
    if(!bound())throw new Error("现金预留复核的账户绑定已变化");
    const at=Date.now();
    const result=reserveReview(risk,pool,obs.id,jobs.funds(m,w),at);
    const view:Report={id:id(),work:w.id,revision:w.revision,at,snapshot:w.snapshot,...result,
      counter:"This is a point-in-time cash check only.",change:"Effective reserve changed.",
      invalidation:"The balance, binding or effective reserve changes.",
      uses:[{ref:"capital",use:result.action==="unresolved"?"reject":"adopt",reason:"Cash coverage at the balance cutoff."}],
      next:{kind:"none",reason:"The standing mandate retains its schedule."},notify:false,
      risk:{...risk,modeState:investmentMode(p,m.status,risk.accountGrant,w)}};
    w.artifact=ledger.artifact(view);
    m.views.push(view);
    w.state="done";w.finished=at;
    const legacy=m.questions.find(q=>q.id===w.question && q.event===w.event && !q.disposition);
    if(legacy && result.action!=="unresolved")Object.assign(legacy,{answer:view.id,state:"answered",disposition:"Cash floor checked."});
    receipt(m,w,{kind:"event",action:"Cash reserve check",status:"silent",ref:view.id,result:w.artifact});
  }

  function recordJudgments(m:Mandate,now:number){
    if(m.domain!=="investment" || m.status!=="active")return false;
    const events=judgmentTransitions(m,current(m).version,now);
    for(const event of events)m.receipts.push({...event,id:id(),at:now});
    return events.length>0;
  }

  async function step(m:Mandate,w:Work) {
    if(w.revision!==current(m).version){stopBranch(m,w,"委托已修订");ledger.save(m);return;}
    if(w.wakeCause && !w.stage && !currentMarketWatch(m.topics,w) && !w.savedReport && !w.dependencies?.length &&
      !m.receipts.some(r=>r.work===w.id && r.kind==="model")){
      w.state="cancelled";w.finished=Date.now();
      receipt(m,w,{kind:"event",status:"cancelled",action:"原条件对应的课题版本已失效",ref:w.topic});
      ledger.save(m);return;
    }
    if(w.topic && !w.stage && w.event.startsWith("research-feedback:") &&
       !m.topics?.some(t=>t.id===w.topic && t.version===w.topicVersion)){
      stopBranch(m,w,"原假设已更新，旧版本不再另行复审");ledger.save(m);return;
    }
    if(w.topic && !w.stage && !m.topics?.some(t=>t.id===w.topic && ["waiting","active"].includes(t.status))){
      stopBranch(m,w,"原课题已暂停或结束");ledger.save(m);return;
    }
    w.state="running";delete w.problem;ledger.save(m);
    let directory:string[]=[];
    let stage:FailureStage=w.stage?"tool":"prepare";
    try {
      if(w.stage)return await jobs.run(m,w);
      if(m.domain==="investment" && isReserveReview(w))return await checkReserve(m,w);
      if(w.trigger!=="paper" && !w.savedReport && repair.requestHostRepair?.(m,w))return;
      const obs=await observations.obtain(m,w);
      if(!ready(m,w))return;
      if(w.riskReview && !w.riskReview.verifiedAt){
        const verified=!!obs && reviewScopeValid(m,w,obs) && m.owner===host.investmentOwner?.() &&
          authorizedLead(host,current(m).profile.agent);
        if(verified)w.riskReview.verifiedAt=Date.now();
        if(!verified || !investmentMode(current(m).profile,m.status,obs?.accountGrant,w,host.settingsError?.()).eligible)
          w.observationOnly=true;
        receipt(m,w,{kind:"event",action:"Position review scope",ref:w.riskReview.discovery,
          status:verified?"verified":"unverified",result:w.snapshot});
        ledger.save(m);
      }
      if(obs && w.evidenceProducts?.length && !m.work.some(a=>a.parent===w.id && a.stage==="evidence")) {
        return jobs.handoff(m,w,[{kind:"evidence",purpose:"Owner-requested related evidence",products:w.evidenceProducts}],{});
      }
      if(obs && !w.savedReport && triggerOf(w)==="scan" && !m.receipts.some(r=>r.work===w.id &&
        (r.trigger==="triage" || r.trigger==="scout" || r.kind==="model"))){
        const quiet=await triage(m,w,obs);
        if(!ready(m,w))return;
        if(quiet){
          const question=m.questions.find(q=>q.id===w.question && q.event===w.event);
          if(question)question.disposition="Routine scan cleared by triage.";
          w.state="done";w.finished=Date.now();return;
        }
      }
      stage="infer";
      if(!w.savedReport)await packet.ask(m,w,obs);
      if(!ready(m,w))return;
      stage="parse";
      const {action,shown,available,access,allowRepair,answer,reserve,ideas}=await packet.recover(m,w);
      stage="reference";
      if(!ready(m,w))return;
      directory=available;
      const known=new Set(Object.keys(shown));
      const report=w.savedReport;
      delete w.savedReport;
      if(w.trigger==="paper" && (action.kind==="plan" || action.kind==="repair"))
        throw new AnswerIssue("plan","A paper study cannot change the standing plan or request repairs.");
      if(action.kind==="read") {
        const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="tool");
        const refs=readDirectory(action.refs,available);
        if(last?.status==="read" && last.ref===refs.join(","))throw new AnswerIssue("repeat","原件已展开，请使用已读取的证据作答或调查新问题",refs);
        w.expanded=[...new Set([...(w.expanded??[]),...refs])];w.activeRead=refs;
        receipt(m,w,{kind:"tool",action:action.reason,status:"read",ref:refs.join(",")});
        w.state="ready";
      } else if(action.kind==="report"){
        w.savedReport=report;
        const review=shown.reviewResult as {question?:string;application?:unknown;readBeforeAssessment?:string}|undefined;
        stage="plan";
        await finish(m,w,action,obs,known,reserve,value=>{stage=value;},directory,shown,access?.memory,review?.application?review.question:undefined,review?.question,ideas);
        delete w.savedReport;
      } else if(action.kind==="repair") {
        if(!allowRepair)throw new Error("本次范围不支持正式修复");
        checkRefs(action.refs,known,"refs",available,access?.memory);
        repair.request(m,w,action);
      } else if(action.kind==="plan") {
        if(obs)requireLead(m,w);
        preparePlan(m,w,action,known,obs,available,access?.memory,{read:ledger.read})();
        receipt(m,w,{kind:"event",action:"计划变更",status:"recorded",ref:fingerprint(action),result:answer});
        w.state="ready";
      } else {
        const requested=action.kind==="parallel"?action.jobs:[action];
        if(hooks.filterAllowedCollaborators && requested.some(j=>j.kind==="delegate")){
          const allowed=collaboratorsFor(host,current(m).profile.agent,hooks);
          if(requested.some(j=>j.kind==="delegate" && !allowed.some(a=>a.id===j.agent)))
            throw new AnswerIssue("reference","Choose a reachable collaborator.");
        }
        jobs.handoff(m,w,requested,shown,access,available);
      }
    } catch(error) {
      if(ready(m,w)) {
        if(error instanceof AnswerIssue && queueCorrection(m,w,error,directory,ledger,stage))return;
        if(error instanceof InferenceBreakerError) {
          w.state="ready";
          w.retryAfter=error.retryAfter??Date.now()+300_000;
          const open=error.reason==="circuit_open";
          w.problem=error.model+" · "+error.lastError+" · "+(open?"熔断中":"退避中")+"，到期由一项有效工作尝试恢复";
          receipt(m,w,{kind:"event",action:w.problem,status:open?"circuit_open":"backoff",ref:m.receipts.findLast(r=>r.work===w.id)?.id});
          if(error.shouldNotify){
            const key="inference-breaker-"+(w.override?.instanceId??"")+"-"+error.model+"-"+error.trippedAt;
            const alert="推理暂时中断 · "+w.problem+"。保留原问题和原模型，持仓保护继续运行。";
            const notice=host.liveNotice?.(key,m.id,alert,undefined,current(m).profile.delivery);
            receipt(m,w,{kind:"message",action:"推理中断告警",ref:key,status:notice?.status??"absent",channel:notice?.channel});
          }
          return;
        }
        const message=error instanceof Error?error.message:"";
        const failedRead=message.match(/投资工具未返回结果 · (snapshot|risk|catalog) · 502$/);
        if(!w.stage && !isReserveReview(w) && failedRead) {
          const problem="投资读取接口未完成 · "+failedRead[1];
          const failure=receipt(m,w,{kind:"event",action:problem,status:"service_error",ref:m.receipts.findLast(r=>r.work===w.id)?.id});
          if(repair.serviceFailure(m,w,"workflow",failure.id,problem))return;
        }
        const origin=m.receipts.findLast(r=>r.work===w.id && (r.kind==="model" || r.kind==="tool") &&
          (!(error instanceof AnswerIssue) || r.kind==="model"));
        const diagnosis=diagnose(error,stage,origin?.id);
        const problem=shortError(error);
        const failure=receipt(m,w,{kind:"event",action:problem,status:"blocked",ref:origin?.id,
          input:origin?.result,result:ledger.artifact(diagnosis)});
        Object.assign(failure,{diagnosis,stallEvidence:stallEvidence(m,w)});
        if(diagnosis.code==="report_action" && origin?.input && origin.result && !w.once && !w.revisit && !w.scenario &&
          !w.stage && m.domain==="investment" && !m.receipts.some(r=>r.action==="沿用原答复" && r.ref===origin.id)){
          const guide=ledger.read<{messages:{role:string;content:string}[]}>(origin.input).messages.find(t=>t.role==="system");
          if(guide && conflictingExample(guide.content,ledger.read(origin.result),diagnosis)){
            try{
              repair.request(m,w,{kind:"repair",service:"openmausbot.service",refs:[failure.id,origin.id],
                problem:"投资指引给出了校验器拒绝的交付动作",scope:"核对投资动作示例和本地校验，保留账户权限与原问题",
                impact:"原判断未交付，需由原负责人核实恢复",interruption:"经本人批准后按需更新宿主服务",
                check:{source:"workflow",field:"investment_report_action"}});
              return;
            }catch{receipt(m,w,{kind:"event",action:"修复请求未受理，保留原问题",status:"deferred",ref:failure.id});}
          }
        }
        w.state="blocked";w.problem=problem;
      }
    } finally {
      if(w.stage && !["ready","running","waiting"].includes(w.state))jobs.settle(m,w);
      if(!w.stage)recordJudgments(m,Date.now());
      ledger.save(m);
    }
  }

  async function pump(m:Mandate) {
    if(active.has(m.id) || !timer || !host.available())return;
    active.add(m.id);
    try {
      while(m.status!=="closed" && timer && host.available()) {
        const now=Date.now();
        const children=m.work.filter(a=>a.state==="ready" && canRun(m,a) && a.stage && a.stage!=="repair" && (a.retryAfter??0)<=now);
        if(children.length) {
          await Promise.all(children.map(w=>step(m,w)));
          continue;
        }
        const candidates=m.work.filter(a=>a.state==="ready" && canRun(m,a) && !a.stage && !a.dependency && !a.dependencies?.length &&
          (a.manualRetry || a.savedReport || (a.retryAfter??0)<=now && (isReserveReview(a) || (breaker.deferUntil(effectiveSelection(m,a))??0)<=now)));
        const w=candidates.find(a=>a.riskReview)??candidates[0];
        if(!w)break;
        await step(m,w);
      }
    } finally {active.delete(m.id);}
    deliver(m);
  }

  const sending=(d:Delivery)=>["scheduled","pending","sending"].includes(d.state);
  function schedule(m:Mandate,d:Delivery) {
    if(m.delivery && sending(m.delivery))(m.pendingDeliveries??=[]).push(m.delivery);
    m.delivery=d;
  }
  function deliver(m:Mandate) {
    if(!host.available())return;
    if(m.delivery)send(m,m.delivery);
    if(m.pendingDeliveries?.length) {
      for(const d of m.pendingDeliveries)send(m,d);
      const remaining=m.pendingDeliveries.filter(sending);
      if(remaining.length!==m.pendingDeliveries.length) {
        m.pendingDeliveries=remaining;
        ledger.save(m);
      }
    }
  }
  function send(m:Mandate,d:Delivery) {
    if(!sending(d))return;
    const v=m.views.find(v=>v.id===d.view);
    const w=v && m.work.find(row=>row.id===v.work && row.revision===v.revision);
    if(!v || !w){
      d.state=d.state==="scheduled"?"cancelled":"unknown";
      ledger.save(m);
      return;
    }
    const {profile,version}=current(m);
    const now=Date.now();
    let line:string|undefined;
    if(d.state==="scheduled"){
      const prior=m.receipts.findLast(r=>r.kind==="message" && r.action==="Telegram" && r.ref===v.id && r.work===w.id);
      if(v.withdrawn || v.revision!==version || m.status==="closed" || m.status==="paused" && !w.once ||
        profile.until!==undefined && profile.until<=now || requiresBinding(m) && (!m.owner || host.investmentOwner?.()!==m.owner)){
        d.state="cancelled";
        receipt(m,w,{kind:"event",action:"Unsent reminder cancelled",status:"cancelled",ref:v.id});
        ledger.save(m);
        return;
      }
      if(prior && prior.status!=="failed"){
        d.state=prior.channel && ["sent","sending","pending"].includes(prior.status)?prior.status:"unknown";
        if(prior.channel)d.channel=prior.channel;
        d.message=prior.message;
        ledger.save(m);
        if(!sending(d))return;
      }else{
        if(d.at>now)return;
        const original=d.channel;
        if(m.domain==="investment" && d.channel.chat>0)
          d.channel=investmentDestination(host.channels(),profile.agent,d.channel)!;
        line=digest(m,v,d.channel.chat<=0);
        // Freeze the exact sender before crossing the outbox boundary. A restart can only query it.
        d.state="sending";
        receipt(m,w,{kind:"message",action:"Telegram",status:"sending",ref:v.id,channel:d.channel});
        try{ledger.save(m);}catch(error){
          m.receipts.pop();d.state="scheduled";d.channel=original;
          throw error;
        }
      }
    }
    const result=host.notify(d.channel,d.id,m.id+"/"+v.id,line);
    const status=result?.status==="sent" && (!result.message || !Number.isSafeInteger(result.message) || result.message<1)
      ?"unknown":result?.status??"unknown";
    if (status===d.state) return;
    d.state=status; d.message=status==="sent"?result?.message:undefined;
    const row=receipt(m,w,{kind:"message",action:"Telegram",status,ref:v.id,channel:d.channel,message:d.message});
    if(status==="failed" && host.channels().some(t=>t.account===d.channel.account && t.chat===d.channel.chat && t.topic===d.channel.topic))
      repair.serviceFailure(m,w,"telegram",row.id,"绑定会话的投资回执投递失败");
    ledger.save(m);
  }

  function watchReserve(source:Mandate,command:string,next?:string,at=Date.now()){
    if(source.domain!=="life" || !next && !current(source).profile.sharedWith)return;
    const changed=watchReserves(source,ledger.all(),next,at);
    return ()=>{
      for(const target of changed(ledger.all(),command)){
        ledger.save(target);
        void pump(target);
      }
    };
  }

  function expireReserve(m:Mandate,now:number){
    const {profile:p,version}=current(m);
    if(m.status!=="active" || m.domain!=="investment" && m.domain!=="life")return;
    const end=Math.min(p.reserveUntil??Infinity,m.domain==="life" && p.sharedWith?p.until??Infinity:Infinity);
    const event="reserve-expired:"+version;
    if(end>now || m.work.some(w=>w.event===event))return;
    const entries=ledger.all();
    const changed=watchReserves(m,entries,undefined,end-1)(entries,event,end);
    for(const target of changed)if(target!==m)ledger.save(target);
    enqueue(m,event,"Cash reserve expired.",{trigger:"reserve",once:true,observationOnly:true,state:"done",finished:now});
    ledger.save(m);
  }

  async function tick(m:Mandate) {
    const now=Date.now(), p=current(m).profile;
    if (!host.available()) return;
    if(m.delivery && sending(m.delivery) || m.pendingDeliveries?.length)deliver(m);
    if (m.status==="closed") return;
    expireReserve(m,now);
    if (p.until && p.until<=now) {
      if(m.status==="active") {
        cancelActive(m);m.status="closed";ledger.save(m);
      }
      return;
    }
    // 暂停期间仅处理本人明确发起的这一次提问和它的子任务，不启动原委托。
    const once=m.work.some(w=>w.once && w.trigger!=="ask" && !isReserveReview(w) && !["done","cancelled"].includes(w.state));
    if(m.status==="paused" || once) {
      if(active.has(m.id))return;
      for(const w of m.work)if(w.stage!=="repair" && w.state==="waiting" && w.native && canRun(m,w) &&
        !w.dependency && !w.dependencies?.length && ["accepted","running"].includes(w.native.status))w.state="ready";
      if(m.work.some(w=>w.state==="ready" && canRun(m,w)))await pump(m);
      return;
    }
    if(recordJudgments(m,now))ledger.save(m);
    if (active.has(m.id))return observations.scan(m,now,true);
    for(const w of m.work)if(w.stage!=="repair" && w.state==="waiting" && w.native &&
      !w.dependency && !w.dependencies?.length && ["accepted","running"].includes(w.native.status))w.state="ready";
    await checkWakes(m,now);
    if(recordJudgments(m,now))ledger.save(m);
    if(m.status!=="active" || current(m).profile!==p || p.until && p.until<=Date.now())return;
    if(reviewDue(m,now))ledger.save(m);
    await jobs.checkPaper(m).catch(()=>console.warn("Paper state unavailable",m.id));
    const firstNew=m.questions.length;
    await observations.scan(m,now);
    if(m.questions.length>firstNew && !host.settingsError?.() && reviewOpportunity(m,firstNew,now))ledger.save(m);
    if(!host.settingsError?.() && !breaker.deferUntil(effectiveSelection(m)) && attendStall(m,now,startedAt))ledger.save(m);
    // 推理期间保留信号游标检查。工作仍由同一 pump 串行提交。
    void pump(m).catch(()=>console.warn("Mandate work failed",m.id));
  }

  function start() {
    if (timer) return;
    const sweep=()=>{
      repair.tick();
      void checkLive().catch(()=>console.warn("实盘回执核对暂未完成"));
      for(const m of ledger.all()) {
        if(checking.has(m.id))continue;
        checking.add(m.id);
        void tick(m).catch(()=>console.warn("Mandate wake failed",m.id)).finally(()=>checking.delete(m.id));
      }
    };
    timer=setInterval(sweep,10_000);timer.unref();
    for(const m of ledger.all()) {
      for(const w of m.work.filter(w=>w.state==="running" && w.stage!=="repair" && !active.has(m.id))) {
        if(recoverDispatch(m,w,ledger))continue;
        interruptReads(m,w);
        const pending=m.receipts.findLast(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake");
        // Native tasks have persistent send ids. Recover them by id. A paid
        // request with an unknown outcome must never be silently submitted twice.
        if(w.stage || !pending)w.state="ready";
        else if(!packet.reusable(m,w,pending)){
          delete w.savedReport;
          w.state="blocked";w.problem="原答复引用的记忆已撤回或无法核实，请核对后续做";
        } else if(pending.status==="received" && pending.result && pending.input) {
          w.savedReport=pending.id;w.state="ready";
        } else {
          w.state="blocked";w.problem="推理在交接时中断，已保留请求与成果，请核对后续做";
        }
        ledger.save(m);
      }
    }
    sweep();
  }
  function stop() {clearInterval(timer);timer=undefined;}
  return {start,stop,pump,watchReserve,deliver,scopeChanged:observations.scopeChanged};
}
