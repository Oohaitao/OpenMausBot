import {offerReview} from "./work-review.ts";
import {statedInConversation} from "../memory-capture.ts";
import {isEnglishMemory} from "../memory-language.ts";
import { investmentMode, canRun, investmentDestination, type Delivery } from "../../shared/agency.ts";
import type { Mandate, Observation, Report, Work } from "../../shared/agency.ts";
import { digest, householdReserve, noticeTime } from "../life/commitments.ts";
import type { Host } from "./host.ts";
import { capitalGap, type KnowledgeBase } from "./knowledge.ts";
import { appliedFeedback, authoredDecision, priorCounterexample, reviewOpportunity, attendStall } from "./continuity.ts";
import { cancelActive, current, enqueue, id, latest, question, receipt, topicFocus, type Ledger } from "./ledger.ts";
import type { Judgment } from "./reasoning.ts";
import type { Repairs } from "./repair.ts";
import { prepareMonitors, preparePlan, stopBranch } from "./planning.ts";
import { packets } from "./packet.ts";
import { createInferenceBreaker, InferenceBreakerError, type InferenceBreaker } from "./inference-breaker.ts";
import { fingerprint, ready, researchJobs, shortError } from "./research-jobs.ts";
import { AnswerIssue, checkRefs, queueCorrection } from "./correction.ts";
import { executeProposal, formalWork, liveReceipts } from "./live.ts";
import { marketWakes } from "./market-wakes.ts";
import { signalWindow } from "./outcome.ts";
import { observationService } from "./observation.ts";

export function runner(ledger:Ledger,host:Host,memory:KnowledgeBase,repair:Repairs,breaker:InferenceBreaker=createInferenceBreaker()) {
  const startedAt=Date.now();
  breaker.restore(ledger.all().flatMap(m=>m.receipts));
  const active=new Set<string>(),checking=new Set<string>();
  const checkWakes=marketWakes(ledger,host);
  const jobs=researchJobs(ledger,host,memory);
  const packet=packets(ledger,host,memory,jobs,breaker);
  const checkLive=liveReceipts(ledger,host,memory);
  const observations=observationService(ledger,host,jobs,memory);
  let timer:NodeJS.Timeout|undefined;

  function effectiveSelection(m:Mandate,w?:Work){
    const p=current(m).profile;
    const saved=host.defaults?.();
    const agent=host.agents?.().find(a=>a.id===p.agent);
    return w?.override ?? (saved?.agent===p.agent?saved.model:undefined) ?? agent?.model;
  }

  async function finish(m:Mandate,w:Work,decision:Judgment,obs:Observation|undefined,known:Set<string>,applicationQuestion?:string) {
    const action=decision.action;
    checkRefs(decision.uses.map(item=>item.ref),known);
    for(const u of decision.uses)if((w.experienceRefs?.includes(u.ref) || w.recall?.items.some(i=>i.ref===u.ref)) && (u.use==="cite" || !u.reason.trim()))
      throw new AnswerIssue("reference","请说明影响判断的记忆为何采纳或拒绝，纯背景无需列出",[u.ref]);
    if(w.scanEvents?.some(e=>e.kind==="signal" && e.trigger_value?.wake) &&
      !decision.uses.some(u=>u.ref==="trigger" && u.use!=="cite" && u.reason.trim()))
      throw new AnswerIssue("reference","请在 uses 中对 trigger 明确采纳或拒绝，并说明触发窗口与反证",["trigger"]);
    if(known.has("trigger.news") && w.scanEvents?.some(e=>e.kind==="news" && e.source==="情报负责人") &&
      !decision.uses.some(u=>u.ref==="trigger.news" && u.reason.trim()))
      throw new AnswerIssue("reference","请单列 trigger.news，说明哪项情报影响了判断或仅作背景。行情和历史信号另列依据",["trigger.news"]);
    // A one-off observation can conclude "wait" without subscribing the owner.
    if(!w.once && !w.revisit && !w.scenario && decision.next.kind==="none" && ["wait","unresolved"].includes(action))
      throw new AnswerIssue("format","等待时需要下次核查条件");
    for(const a of decision.assessments??[]){
      checkRefs([a.ref,...a.refs],known);
      const ref=m.questions.find(q=>q.id===a.ref)?.view??a.ref;
      const prior=m.views.find(v=>v.id===ref && !v.withdrawn && !v.scenario);
      if(!prior || !prior.outcome && !prior.corrections && !prior.signalReview ||
          a.result!=="inconclusive" && (prior.outcome?.status!=="MARKET_ONLY" && prior.signalReview?.status!=="observed" ||
          !a.refs.some(r=>r!==a.ref && r!==ref)))
        throw new AnswerIssue("reference","复盘需引用已读的到期判断及独立结果，缺口请标 inconclusive",[a.ref]);
    }
    const retired=decision.retireSkills?.map(item=>{
      checkRefs(item.refs,known);
      const entry=jobs.skills(m).find(({skill:s})=>s.name===item.name && s.version===item.version && s.status==="available");
      if(!entry || !obs || w.revisit || w.scenario || !current(m).profile.memory)
        throw new AnswerIssue("reference","只能暂停已登记并可用的当前研究技能");
      return {...entry,item};
    });
    const applyPlan=preparePlan(m,w,decision,known,obs);
    const watch=w.once || w.revisit || w.scenario ? undefined : prepareMonitors(m,w,decision,obs,(w.evidence??[]).map(hash=>ledger.read<Observation>(hash)),applyPlan.bindings);
    const view:Report={
      id:id(),previous:latest(m)?.id,reviewed:w.original,scenario:w.scenario,work:w.id,revision:w.revision,at:Date.now(),snapshot:w.snapshot,
      claim:decision.claim,counter:decision.counter,change:decision.change,invalidation:decision.invalidation,
      uses:decision.uses,action,next:decision.next,learning:decision.learning,finding:decision.finding,notify:decision.notify,assessments:decision.assessments,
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
        view.intent={id:id(),pool:obs.scope.pool,targets:decision.targets,expiresAt:decision.expiresAt,
          accounts:obs.portfolio.accounts.map(a=>a.id)};
      }
      view.risk=await jobs.assess(m,w,view.intent?.targets??[],view.intent?.expiresAt);
      if(!ready(m,w))return;
      view.risk.modeState=investmentMode(current(m).profile,m.status,view.risk.accountGrant,w,host.settingsError?.());
      const checkMemory=()=>{
        const revoked=w.recall?.items.filter(i=>view.uses.some(u=>u.ref===i.ref) && !memory.visibleRef(m,i.ref,w));
        if(w.correctionVersion && w.correctionVersion!==host.experiences?.correctionVersion?.(current(m).profile.agent))
          throw new AnswerIssue("reference","本人已更新长期纠正，请重新依据有效经历判断");
        if(revoked?.length || view.uses.some(u=>w.experienceRefs?.includes(u.ref) && !host.experiences?.visible(current(m).profile.agent,u.ref)))throw new AnswerIssue("reference","核算期间记忆已撤回或变更，请依据仍然有效的材料更新判断");
      };
      checkMemory();
      if(view.intent)await executeProposal(m,w,view,obs,jobs,host,ledger,checkMemory);

      if(!ready(m,w)){
        if(view.execution){m.views.push(view);ledger.save(m);}
        return;
      }
    } else if(decision.targets.length || ["propose","hold"].includes(action))throw new Error("个人事项没有投资授权");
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
    if(host.experiences && !decision.experience && !decision.ownerCorrection)offerReview(m,w,view);
    if(!w.scenario && !w.revisit) {
      if(w.once) {
        // 长期委托的一次追问不接管主线，也不取消原先的唤醒。
        if(w.trigger!=="ask")m.status="paused";
      } else if(newConflict && !w.event.startsWith("risk:")) {
        const retry=enqueue(m,"risk:"+view.id,"提案未通过，请核对最新资金与行情，重议目标或决定等待。"+reasons.join("、"),
          {original:view.id,override:w.override,context:w.requestScope,replyTo:w.replyTo,trigger:"risk",observationOnly:!formal});
        question(m,retry,retry.task,view.id);
      } else watch?.(view.id,view.at);
      const channel=w.replyTo??(w.once && w.trigger==="ask"?undefined:p.delivery);
      const assigned=w.once || w.replyTo || ["ask","revise","resume","owner"].includes(w.trigger??"") ||
        !w.trigger && !w.wake && !!w.question && !w.original;
      const important=!!view.intent || !!w.hit && !!w.probeGap || newConflict || view.execution && view.execution.status!=="OBSERVATION" ||
        w.scanEvents?.some(e=>e.kind==="portfolio" || e.kind==="news" && e.severity==="HIGH" && !e.upcoming) || w.trigger==="risk";
      const notify=m.domain!=="investment"?decision.notify!==false:decision.notify===true || important;
      if(channel && (assigned || notify))schedule(m,{view:view.id,state:"scheduled",id:"mandate-"+view.id,at:noticeTime(p,view),channel});
      else if(m.domain==="investment" && channel)receipt(m,w,{kind:"event",action:"保留在决策记录",status:"silent",ref:view.id});
    }
    ledger.save(m);
    if(view.execution)void checkLive().catch(()=>{});
    const change=decision.experience,correction=decision.ownerCorrection;
    const destination=w.replyTo??p.delivery;
    const personal=host.experiences && p.memory && !w.once && !w.revisit && !w.scenario &&
      (!destination || destination.chat>0)?host.experiences:undefined;
    if(correction && personal && w.trigger==="ask" &&
       (!correction.replaces || w.experienceRefs?.includes(correction.replaces) && known.has(correction.replaces)) &&
       statedInConversation({kind:"decision",aboutUser:false,text:correction.lesson,evidence:correction.quote},
         [{person:w.task,bot:""}],false)){
      const result=await personal.add(p.agent,{kind:"correction",at:w.at,text:correction.lesson,replaces:correction.replaces,
        quote:correction.quote,source:"work/"+w.id+"/owner/v"+w.revision}).catch(()=>undefined);
      receipt(m,w,{kind:"memory",action:"本人纠正",ref:result?.ref??view.id,status:result?.status??"unverified"});
      ledger.save(m);
    }
    if(change && personal && obs && !capitalGap(view)){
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
    if(obs && p.memory && !w.revisit && !w.scenario && memory.state()==="ready")
      await memory.learn(m,view,obs).catch(()=>undefined);
    if(p.memory && !w.revisit && !w.scenario){
      memory.reportCited?.(m,w,view.uses);
      const expRefs=view.uses.filter(u=>u.use!=="reject" && w.experienceRefs?.includes(u.ref)).map(u=>u.ref);
      if(expRefs.length)host.experiences?.reportCited?.(p.agent,"work:"+w.id,expRefs);
    }
    if(view.finding && obs && !w.revisit && !w.scenario && p.memory && memory.state()==="ready" &&
      !capitalGap(view) && view.uses.length && view.action!=="unresolved" && view.risk && !view.risk.conflicts?.length &&
      ["NO_INTENT","OBSERVATION_WITHIN_LIMITS","OBSERVATION_WITH_WARNINGS"].includes(view.risk.status))
      await memory.finding(m,w,view,obs).catch(()=>undefined);
  }

  async function step(m:Mandate,w:Work) {
    if(w.revision!==current(m).version){stopBranch(m,w,"委托已修订");ledger.save(m);return;}
    if(w.topic && !w.stage && w.event.startsWith("research-feedback:") &&
       !m.topics?.some(t=>t.id===w.topic && t.version===w.topicVersion)){
      stopBranch(m,w,"原假设已更新，旧版本不再另行复审");ledger.save(m);return;
    }
    if(w.topic && !w.stage && !m.topics?.some(t=>t.id===w.topic && ["waiting","active"].includes(t.status))){
      stopBranch(m,w,"原课题已暂停或结束");ledger.save(m);return;
    }
    w.state="running";delete w.problem;ledger.save(m);
    let directory:string[]=[];
    try {
      if(w.stage)return await jobs.run(m,w);
      if(!w.savedReport && repair.requestHostRepair?.(m,w))return;
      const obs=await observations.obtain(m,w);
      if(!ready(m,w))return;
      if(obs && w.evidenceProducts?.length && !m.work.some(a=>a.parent===w.id && a.stage==="evidence")) {
        return jobs.handoff(m,w,[{kind:"evidence",purpose:"本人指定的关联证据",products:w.evidenceProducts}],{});
      }
      if(!w.savedReport)await packet.ask(m,w,obs);
      if(!ready(m,w))return;
      const {action,shown,available,allowRepair,answer}=await packet.recover(m,w);
      if(!ready(m,w))return;
      directory=available;
      const known=new Set(Object.keys(shown));
      const report=w.savedReport;
      delete w.savedReport;
      if(action.kind==="read") {
        const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="tool");
        const refs=[...new Set(action.refs.filter(k=>available.includes(k)))];
        if(last?.status==="read" && last.ref===refs.join(","))throw new AnswerIssue("repeat","原件已展开，请使用已读取的证据作答或调查新问题",refs);
        if(!refs.length)throw new AnswerIssue("reference","请从 available 选择可用原件");
        w.expanded=[...new Set([...(w.expanded??[]),...refs])];w.activeRead=refs;
        receipt(m,w,{kind:"tool",action:action.reason,status:"read",ref:refs.join(",")});
        w.state="ready";
      } else if(action.kind==="report"){
        w.savedReport=report;
        const review=shown.reviewResult as {question?:string;application?:unknown}|undefined;
        await finish(m,w,action,obs,known,review?.application?review.question:undefined);
        delete w.savedReport;
      } else if(action.kind==="repair") {
        if(!allowRepair)throw new Error("本次范围不支持正式修复");
        checkRefs(action.refs,known);
        repair.request(m,w,action);
      } else if(action.kind==="plan") {
        preparePlan(m,w,action,known,obs)();
        receipt(m,w,{kind:"event",action:"计划变更",status:"recorded",ref:fingerprint(action),result:answer});
        w.state="ready";
      } else jobs.handoff(m,w,action.kind==="parallel"?action.jobs:[action],shown);
    } catch(error) {
      if(ready(m,w)) {
        if(error instanceof AnswerIssue && queueCorrection(m,w,error,directory,ledger))return;
        if(error instanceof InferenceBreakerError) {
          w.state="ready";
          w.retryAfter=error.retryAfter??Date.now()+300_000;
          const open=error.reason==="circuit_open";
          w.problem=error.model+" · "+error.lastError+" · "+(open?"熔断中":"退避中")+"，到期由一项有效工作尝试恢复";
          receipt(m,w,{kind:"event",action:w.problem,status:open?"circuit_open":"backoff",ref:m.receipts.findLast(r=>r.work===w.id)?.id});
          if(error.shouldNotify){
            const key="inference-breaker-"+(w.override?.instanceId??"")+"-"+error.model+"-"+error.trippedAt;
            const alert="推理暂时中断 · "+w.problem+"。保留原问题和原模型，持仓保护继续运行。";
            const delivery=current(m).profile.delivery;
            if(!host.liveNotice?.(key,m.id,alert) && delivery)host.notify?.(delivery,key,m.id,alert);
          }
          return;
        }
        const message=error instanceof Error?error.message:"";
        const failedRead=message.match(/投资工具未返回结果 · (snapshot|risk|catalog) · 502$/);
        if(!w.stage && failedRead) {
          const problem="投资读取接口未完成 · "+failedRead[1];
          const failure=receipt(m,w,{kind:"event",action:problem,status:"service_error",ref:m.receipts.findLast(r=>r.work===w.id)?.id});
          if(repair.serviceFailure(m,w,"workflow",failure.id,problem))return;
        }
        w.state="blocked";w.problem=shortError(error);
        receipt(m,w,{kind:"event",action:w.problem,status:"blocked"});
      }
    } finally {
      if(w.stage && !["ready","running","waiting"].includes(w.state))jobs.settle(m,w);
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
        const w=m.work.find(a=>a.state==="ready" && canRun(m,a) && !a.stage && !a.dependency && !a.dependencies?.length &&
          (a.manualRetry || a.savedReport || (a.retryAfter??0)<=now && (breaker.deferUntil(effectiveSelection(m,a))??0)<=now));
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
    if (d.at>Date.now() || !sending(d)) return;
    const v=m.views.find(v=>v.id===d.view)!;
    const w=m.work.find(row=>row.id===v.work)!;
    const reference=m.id+"/"+v.id;
    // Resolve only before the first send. A pending delivery belongs to
    // its original bot, including after a restart or a new binding.
    if(d.state==="scheduled" && m.domain==="investment" && d.channel.chat>0)
      d.channel=investmentDestination(host.channels(),current(m).profile.agent,d.channel)!;
    const result=host.notify(d.channel,d.id,reference,d.state==="scheduled"?digest(m,v,d.channel.chat<0):undefined);
    const status=result?.status ?? "unknown";
    if (status===d.state) return;
    d.state=status; d.message=result?.message;
    const row=receipt(m,w,{kind:"message",action:"Telegram",status,ref:v.id,channel:d.channel,message:d.message});
    if(status==="failed" && host.channels().some(t=>t.account===d.channel.account && t.chat===d.channel.chat && t.topic===d.channel.topic))
      repair.serviceFailure(m,w,"telegram",row.id,"绑定会话的投资回执投递失败");
    ledger.save(m);
  }

  function changedReserve(source: Mandate, targetId?: string) {
    if (source.domain!=="life" || !targetId) return;
    const target=ledger.get(targetId);
    if (!target || target.domain!=="investment" || target.owner!==source.owner || target.status!=="active") return;
    const reserve = householdReserve(target,ledger.all(),Date.now());
    const event="reserve:"+source.id+":"+current(source).version+":"+source.status+":"+JSON.stringify(reserve);
    if (target.work.some(w=>w.event===event)) return;
    cancelActive(target);
    const w=enqueue(target,event,"家庭现金预留约束变化。核算缺口并重议，不代替用户出售资产。");
    question(target,w,w.task,latest(target)?.id);
    ledger.save(target);
    void pump(target);
  }

  async function tick(m:Mandate) {
    const now=Date.now(), p=current(m).profile;
    if (!host.available()) return;
    if(m.delivery && sending(m.delivery) || m.pendingDeliveries?.length)deliver(m);
    if (m.status==="closed") return;
    if (p.until && p.until<=now) {
      if(m.status==="active") {
        cancelActive(m);m.status="closed";ledger.save(m);changedReserve(m,p.sharedWith);
      }
      return;
    }
    // 暂停期间仅处理本人明确发起的这一次提问和它的子任务，不启动原委托。
    const once=m.work.some(w=>w.once && w.trigger!=="ask" && !["done","cancelled"].includes(w.state));
    if(m.status==="paused" || once) {
      if(active.has(m.id))return;
      for(const w of m.work)if(w.stage!=="repair" && w.state==="waiting" && w.native && canRun(m,w) &&
        !w.dependency && !w.dependencies?.length && ["accepted","running"].includes(w.native.status))w.state="ready";
      if(m.work.some(w=>w.state==="ready" && canRun(m,w)))await pump(m);
      return;
    }
    if (active.has(m.id))return observations.scan(m,now,true);
    if (p.reserveUntil && p.reserveUntil<=now && !(m.work.some(w=>w.event==="reserve-expired:"+current(m).version))) {
      const next=enqueue(m,"reserve-expired:"+current(m).version,"现金预留期限结束，请复核剩余约束");
      if (m.domain==="life") {next.state="done";next.finished=now;}
      ledger.save(m);changedReserve(m,p.sharedWith);
    }
    if (p.due && p.due<=now && !m.work.some(w=>w.event==="due:"+current(m).version) && latest(m)?.next.kind!=="none") {
      const planned=m.work.findLast(w=>w.wake && w.state==="waiting" && !w.dependency && !w.dependencies?.length);
      enqueue(m,"due:"+current(m).version,"承诺已经到期，核对交付情况与缺口",
        {original:planned?.original,wakeScope:planned?.wakeScope});
      ledger.save(m);
    }
    for(const w of m.work)if(w.stage!=="repair" && w.state==="waiting" && w.native &&
      !w.dependency && !w.dependencies?.length && ["accepted","running"].includes(w.native.status))w.state="ready";
    await checkWakes(m,now);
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
        const pending=m.receipts.findLast(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake");
        // Native tasks have persistent send ids. Recover them by id. A paid
        // request with an unknown outcome must never be silently submitted twice.
        if(w.stage || !pending)w.state="ready";
        else if(pending.status==="received" && pending.result && pending.input) {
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
  return {start,stop,pump,changedReserve,deliver,scopeChanged:observations.scopeChanged};
}
