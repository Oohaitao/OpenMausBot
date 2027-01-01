import {investmentMode,isReserveReview,type Bar,type Observation,type Report,type Mandate,type Work,type WaitInvestigation} from "../../shared/agency.ts";
import {current,enqueue,hostClock,receipt} from "./ledger.ts";
import {paperRef,paperSource} from "./records.ts";
import {visibleBars} from "./bar-evidence.ts";
import {AnswerIssue} from "./correction.ts";
import type {Judgment} from "./reasoning.ts";

const waits=(action:string)=>action==="wait" || action==="unresolved";
const regular=(w:Work)=>!w.once && !w.parent && !w.stage && !w.revisit && !w.scenario && !w.riskReview &&
  !isReserveReview(w) && !w.investigation && !["paper","risk","ask","research","review","attention","wait_investigation"].includes(w.trigger??"");

// Count only completed standing decisions. Use disjoint groups, never a
// permanent topic flag. An outcome, side question or old revision is not a wait.
export function waitRun(work:Work[],views:Report[],revision:number){
  const byId=new Map(work.map(w=>[w.id,w]));
  const simulated=new Set(work.filter(j=>j.stage==="nautilus_sim").map(j=>j.parent));
  const run:string[]=[];
  for(let i=views.length-1;i>=0;i--){
    const v=views[i],w=byId.get(v.work);
    if(v.revision!==revision || v.scenario || v.withdrawn || !w || w.revision!==revision || !regular(w) || w.state!=="done" ||
      simulated.has(w.id) || paperSource(w) || v.uses.some(u=>paperRef(u.ref)))continue;
    if(!waits(v.action) || v.corrections?.some(c=>c.effect!=="same"))break;
    run.push(v.id);
  }
  return run.length && run.length%4===0 && run[0]===views.at(-1)?.id?run.slice(0,4).reverse():[];
}

type Sample={at:number;cost?:number};
type Fact={id:string;at:number;field:string;value:number;change?:number};
export function waitEvidence(w:Work,before:Sample,now:Sample,bars:Bar[],product=w.hit?.product??""){
  const facts:Fact[]=[];
  const skip=new Set<string>();
  if(w.wake?.kind==="price")skip.add("close");
  if(w.wake?.kind==="condition")for(const r of [w.wake.rule,...w.wake.and??[]]){
    if(!r)continue;
    if(r.metric==="volume_ratio")skip.add("volume");
    else if(r.metric==="taker_buy_ratio")skip.add("delta");
    else if(r.metric==="range_pct")skip.add("range");
    else skip.add("close");
  }
  const add=(field:string,value:number,at:number,change?:number)=>{
    if(!skip.has(field) && Number.isFinite(value))
      facts.push({id:[product,at,field].join("@"),at,field,value,change});
  };
  if(now.at<=before.at)return facts;
  const latest=visibleBars(bars,Math.floor(now.at/1000)).filter(r=>r.close_at*1000>before.at)
    .sort((a,b)=>b.close_at-a.close_at)[0];
  if(latest){
    add("close",latest.c,latest.close_at);
    add("volume",latest.v,latest.close_at);
    add("range",latest.h-latest.l,latest.close_at);
    if(latest.taker_buy_volume!=null && latest.taker_sell_volume!=null)
      add("delta",latest.taker_buy_volume-latest.taker_sell_volume,latest.close_at);
  }
  if(before.cost!=null && now.cost!=null && before.cost>=0 && now.cost>=0 &&
      Number.isFinite(before.cost) && now.cost!==before.cost)
    add("cost",now.cost,Math.floor(now.at/1000),now.cost-before.cost);
  return facts;
}

function cost(obs:Observation|undefined,product:string){
  const row=obs?.instruments.find(i=>i.product.id===product)?.study_costs;
  if(!row || !obs || row.as_of>obs.as_of || !Number.isFinite(row.feeBps) || row.feeBps<0 ||
    !Number.isFinite(row.slippageBps) || row.slippageBps<0)return;
  return 2*(row.feeBps+row.slippageBps);
}
const hit=(w:Work)=>w.wakeCause==="market" && !!w.hit;
const involved=(w:Work)=>hit(w) || !!w.investigation || !!w.checkInvestigations?.length;
export function waitContext(m:Mandate,w:Work,obs:Observation,load:(key:string)=>Observation,settingsError?:string){
  if(!involved(w) || w.once || w.revisit || w.scenario || w.trigger==="paper" || w.riskReview || w.trigger==="risk")return;
  const {version,profile}=current(m);
  const linked=(w.checkInvestigations??[]).flatMap(id=>m.views.filter(v=>v.work===id).map(v=>v.id));
  const ids=w.investigation?.views??[...new Set([...w.original?[w.original]:[],...linked])];
  const previous=ids.flatMap(id=>m.views.filter(v=>v.id===id && !v.withdrawn && !v.scenario && v.revision===version &&
    !v.uses.some(u=>paperRef(u.ref)) && !m.work.some(j=>j.parent===v.work && j.stage==="nautilus_sim") &&
    v.at<=obs.as_of*1000+999 && !v.corrections?.some(c=>c.effect!=="same")));
  const first=previous[0];
  let prior:Observation|undefined;
  if(first?.snapshot){
    try{prior=load(first.snapshot);}catch{prior=undefined;}
    if(prior && (prior.scope.pool!==obs.scope.pool || prior.scope.interval!==obs.scope.interval || prior.as_of>obs.as_of))prior=undefined;
  }
  const rows=obs.instruments.filter(i=>obs.scope.products.includes(i.product.id) && (!w.hit || i.product.id===w.hit.product));
  const facts=rows.flatMap(({product:p,data})=>waitEvidence(w,{at:first?.at??w.wakeAfter??w.at,cost:cost(prior,p.id)},
    {at:obs.as_of*1000,cost:cost(obs,p.id)},data.bars??[],p.id));
  const mode=investmentMode(profile,m.status,obs.accountGrant,w,settingsError,obs.as_of*1000);
  const references=new Set(previous.map(v=>v.work));
  const earlier=w.investigation?.previous && m.work.find(j=>j.id===w.investigation?.previous);
  if(earlier && earlier.investigation)for(const v of m.views)if(earlier.investigation.views.includes(v.id))references.add(v.work);
  const pending=m.receipts.filter(r=>references.has(r.work) && r.kind==="memory" && r.reflectionReason &&
    ["reflection_unconfirmed","reflection_pending","reflection_failed","reflection_rejected"].includes(r.status));
  return {investigation:w.investigation?.reason,followUp:w.checkInvestigations,trigger:hit(w)?"confirmed":"review",
    priorInvestigation:earlier?{id:earlier.id,settled:!!earlier.investigation?.result}:undefined,
    judgments:previous.map(v=>({id:v.id,at:v.at,action:v.action,thesis:v.thesis,counter:v.counter,
      invalidation:v.invalidation,change:v.change,review:v.waitReview})),
    facts,roundTripBps:rows.map(i=>({product:i.product.id,estimate:cost(obs,i.product.id)??null})),
    eligible:mode.eligible,authorized:mode.authorized,restricted:mode.restricted,readOnly:!!w.observationOnly,
    gaps:{scan:!!m.scan?.error,probe:!!w.probeGap,prior:!!first?.snapshot && !prior,
      settings:!!settingsError,data:rows.some(i=>!!i.gaps || !!i.error || !!i.missing.length),
      unconfirmed:pending.map(r=>({id:r.id,reason:r.reflectionReason}))},
    instruction:"After a hit, justify wait/unresolved with a fresh facts.id beyond the trigger, invalidation and next. For an investigation or follow-up compare the prior thesis to counterevidence, cost, eligibility and system gaps. Report waitReview:{basis:exact facts.id,reason,disposition:retain|revise|retire|defer,cost,eligibility,system} in English. Costs are estimated round-trip bps. If no basis use unresolved, basis=missing, defer and schedule a concrete check. Retire only with evidence. Never trade to end waiting."};
}

type Review=Pick<Report,"action"|"invalidation"|"counter"|"change"|"waitReview"> & {next:Judgment["next"]|Report["next"]};
export function waitProblem(w:Work,v:Review,facts:Fact[]){
  if(!involved(w) || !waits(v.action) && !w.investigation && !w.checkInvestigations?.length)return;
  const r=v.waitReview,diagnosis=!!w.investigation || !!w.checkInvestigations?.length;
  const missing=v.action==="unresolved" && !facts.length && r?.basis==="missing" && r.disposition==="defer";
  if(!r?.reason.trim() || !missing && !facts.some(f=>f.id===r.basis))
    return "Cite an exact new waitReview.facts id beyond the hit or a verified cost change. Diagnose any gap.";
  if(!v.invalidation.trim() || !v.change.trim() || !v.counter.trim() || v.next.kind==="none" || !v.next.reason.trim())
    return "Give the change, counterevidence, invalidation and a concrete next step.";
  if(diagnosis && (!r.cost?.trim() || !r.eligibility?.trim() || !r.system?.trim()))
    return "Separate costs, eligibility and system limitations in waitReview.";
  if((diagnosis || missing) && r.disposition!=="retire" && !["time","price","bar","condition","monitor"].includes(v.next.kind))
    return "Schedule a specific follow-up or justify retirement.";
}

export function validateWait(m:Mandate,w:Work,p:Judgment,context:ReturnType<typeof waitContext>,clock=hostClock){
  if(!involved(w) || w.once || w.revisit || w.scenario || w.trigger==="paper" || w.trigger==="risk" || w.riskReview)return;
  if(w.investigation && (p.action==="propose" || p.targets.length || p.action==="hold"))throw new AnswerIssue("plan","Investigation is read-only.",[],"denied","targets");
  if(w.investigation && w.question && (p.disposition || p.changes.some(c=>c.question_id===w.question)))
    throw new AnswerIssue("plan","Leave the investigation question open for verified follow-up.",[],"plan","waitReview");
  const problem=waitProblem(w,p,context?.facts??[]);
  if(!problem)return;
  // An unsupported answer never becomes a wait. Re-open the same work in
  // diagnostic mode, preserving the attempted receipt and its question.
  if(!w.investigation){
    w.investigation={reason:"unsupported_wait",views:w.original?[w.original]:[]};
    w.observationOnly=true;
    receipt(m,w,{kind:"event",status:"investigating",action:"等待依据不足，核查原条件",ref:w.original},clock);
  }
  throw new AnswerIssue("plan",problem,[],"plan","waitReview");
}

export function trackWait(m:Mandate,w:Work,v:Report,clock=hostClock){
  const revision=current(m).version;
  if(m.status!=="active" || m.domain!=="investment" || v.revision!==revision || w.revision!==revision ||
    v.work!==w.id || w.state!=="done" || v.withdrawn || v.scenario || w.once || w.revisit || w.scenario ||
    w.parent || w.stage || w.trigger==="paper" || isReserveReview(w))return;
  const add=(job:Work,action:string,status:string,ref:string)=>{
    if(!m.receipts.some(r=>r.work===job.id && r.kind==="event" && r.action===action && r.ref===ref))
      receipt(m,job,{kind:"event",action,status,ref},clock);
  };
  const settle=(job:Work)=>{
    const info=job.investigation;
    if(!info || info.result || !v.waitReview)return;
    const q=m.questions.find(q=>q.event===job.event && q.id===job.question);
    if(job===w && info.followUp)return;
    const follow=m.work.find(j=>j.state==="waiting" && j.revision===revision && j.wake &&
      (j.original===v.id || j.linkedViews?.includes(v.id)));
    if(v.waitReview.disposition!=="retire" && (job===w || v.waitReview.disposition==="defer")){
      if(!follow){
        add(job,"调查后续条件未确认","unconfirmed",v.id);
        return;
      }
      info.followUp=follow.id;
      follow.checkInvestigations=[...new Set([...follow.checkInvestigations??[],job.id])];
      if(q)q.state="waiting";
      add(job,"调查已登记后续核查","linked",follow.id);
      return;
    }
    info.result=v.id;
    if(q)Object.assign(q,{state:"answered",answer:v.id,disposition:v.waitReview.reason});
    add(job,"等待调查已复核","reviewed",v.id);
  };
  for(const id of w.checkInvestigations??[]){
    const job=m.work.find(j=>j.id===id && j.revision===revision && j.investigation?.followUp===w.id);
    if(job)settle(job);
  }
  if(w.investigation){settle(w);return;}
  if(!regular(w) || !waits(v.action) || m.views.at(-1)?.id!==v.id)return;
  const group=waitRun(m.work,m.views,revision);
  const refuted=v.assessments?.filter(a=>a.result==="refuted").map(a=>a.ref)??[];
  if(!group.length && !refuted.length)return;
  const event=["wait-investigation",revision,v.id].join(":");
  if(m.work.some(j=>j.event===event))return;
  const unconfirmed=new Set(m.receipts.filter(r=>r.kind==="memory" && ["reflection_pending","reflection_unconfirmed",
    "reflection_failed","reflection_rejected"].includes(r.status)).map(r=>r.work));
  const outstanding=new Set(m.views.filter(v=>unconfirmed.has(v.work)).map(v=>v.id));
  const previous=m.work.findLast(j=>j.revision===revision && j.investigation &&
    (!j.investigation.result || j.investigation.views.some(id=>outstanding.has(id))));
  const reason=group.length?"four_waits":"counterevidence";
  const investigation:WaitInvestigation={reason,views:group.length?group:[...new Set([
    ...refuted.map(k=>m.questions.find(q=>q.id===k)?.view??k),v.id])],previous:previous?.id};
  const task="Investigate this wait now. Test the original thesis against counterevidence, costs, eligibility and service gaps. Decide whether to revise, retain, retire or defer it. No orders.";
  const job=enqueue(m,event,task,{trigger:"wait_investigation",investigation,original:v.id,
    observationOnly:true,requestScope:w.requestScope??w.context,tradeListRevision:w.tradeListRevision,replyTo:w.replyTo},clock);
  const question={id:clock.id(),at:clock.now(),event,text:task,view:v.id,state:"investigating" as const};
  job.question=question.id;m.questions.push(question);
  add(w,group.length?"连续四次等待，启动调查":"反证后仍等待，启动调查","investigating",job.id);
  return job;
}
