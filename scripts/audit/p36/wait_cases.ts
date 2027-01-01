/** Counterexamples stay on a separate in-memory event history. No injected
 * model text, fault or subsequent outcome is exposed to the lead. */
import {ensure,hash,setup,type Setup} from "./site.ts";
import {planningSession,report} from "./monitor_state.ts";
import {trackWait,validateWait,waitContext,waitEvidence} from "../../../server/agency/wait-investigation.ts";
import {reflectionResult,reconcileReflection} from "../../../server/agency/reflection-status.ts";
import {AnswerIssue} from "../../../server/agency/correction.ts";
import {enqueue,receipt} from "../../../server/agency/ledger.ts";
import type {Work,Observation} from "../../../shared/agency.ts";
import {validMarketHit} from "../../../server/agency/market-wakes.ts";

export function marketReview(a:ReturnType<typeof planningSession>,w:Work){
  const obs=a.visible(),item=obs.instruments[0],bar=item.data.bars!.at(-1)!;
  const hit={product:item.product.id,close_at:bar.close_at,available_at:bar.available_at,observed:bar.c,source:"binance",
    version:hash(bar),evidence:hash([obs.id,bar])};
  ensure(w.state==="waiting" && w.wake?.kind==="bar" && (w.wakeAfter??0)<bar.close_at*1000 &&
    w.wakeScope && bar.close_at===obs.as_of && validMarketHit(w,w.wakeScope,hit,a.clock.now()),"Not a new close");
  Object.assign(w,{state:"running",wakeCause:"market",context:obs.scope,hit,tradeList:a.w.tradeList,targetMarkets:a.w.targetMarkets});
  receipt(a.m,w,{kind:"event",action:"Closed bar",status:"triggered",ref:w.original,result:hit.evidence},a.clock);
}

export function visibleReview(a:ReturnType<typeof planningSession>,job:Work,history:Map<string,Observation>){
  const source=a.visible();
  const obs={...source,instruments:source.instruments.map(row=>({...row,study_costs:{step:"replay",
    feeBps:5,slippageBps:4,fee_source:"P3.6",slippage_source:"base",realized:false as const,as_of:source.as_of}}))};
  history.set(obs.id,obs);
  return waitContext(a.m,job,obs,key=>{const prior=history.get(key);ensure(prior,"Missing original");return prior;});
}

export function waitCases(s:Setup,next:Setup){
  const a=planningSession(s),original=a.w,history=new Map<string,Observation>();
  const base=report(JSON.stringify({kind:"report",action:"wait",thesis:"Observe",counter:"Reversal",change:"Updated",
    invalidation:"Signal reversed",claim:"核对收盘",uses:[{ref:"market",use:"adopt",reason:"Observation"}],
    next:{kind:"bar",reason:"Check next close"}}));
  const first=a.project(original,base)("first");
  first.snapshot=a.visible().id;
  visibleReview(a,original,history);
  const follow=a.m.work.find(j=>j.wake)!;
  a.advance(next);marketReview(a,follow);
  const snapshot=visibleReview(a,follow,history);
  ensure(snapshot?.facts.length && snapshot.eligible===false && snapshot.readOnly && !snapshot.gaps.data &&
    snapshot.roundTripBps[0].estimate===18,"Missing eligibility, costs or evidence");
  const count=a.m.views.length;
  let rejected=false;
  try{validateWait(a.m,follow,base,snapshot,a.clock);}catch(e){rejected=e instanceof AnswerIssue && e.field==="waitReview";}
  ensure(rejected && a.m.views.length===count && follow.investigation?.reason==="unsupported_wait" && follow.observationOnly,
    "Unsupported wait counted");
  const current=a.clock.now(),earlier={at:first.at,cost:18};
  const frozen=waitEvidence(follow,earlier,{at:current,cost:18},[]);
  const changed=waitEvidence(follow,earlier,{at:current,cost:44},[]);
  ensure(!frozen.length && changed.length===1 && changed[0].change===26,"Uncomputed cost claim");
  const fail=visibleReview(a,{...follow,probeGap:"UNAVAILABLE"},history);
  ensure(fail?.gaps.probe && !fail.gaps.data && !fail.eligible,"Service failure conflated with market facts");
  const b=planningSession(s),episodes:Work[]=[];
  for(let i=0;i<8;i++){
    const job=i===0?b.w:enqueue(b.m,"program-"+i,"Review",{observationOnly:true,state:"running"},b.clock);
    const v=b.project(job,{...base,action:i%2?"unresolved":"wait"})("program-"+i);
    const output=trackWait(b.m,job,v,b.clock);
    ensure(!!output===(i===3 || i===7),"Wrong wait trigger");
    if(output){
      ensure(output.observationOnly && output.at===v.at && output.investigation?.views.length===4 &&
        b.m.questions.some(q=>q.id===output.question && !q.disposition),"Missing immediate investigation");
      episodes.push(output);
      ensure(!trackWait(b.m,job,v,b.clock),"Duplicate investigation");
      if(i===3)receipt(b.m,job,{kind:"memory",ref:"business/research/"+job.id,action:"Review",...reflectionResult(undefined)},b.clock);
    }
  }
  const pending=b.m.receipts.find(r=>r.kind==="memory")!;
  const unresolved=visibleReview(b,episodes[1],new Map());
  ensure(episodes[1].investigation?.previous===episodes[0].id && unresolved?.gaps.unconfirmed[0]?.reason==="no_receipt" &&
    pending.status==="reflection_unconfirmed","Lost unresolved receipt");
  ensure(!reconcileReflection(pending,{source:"wrong",status:"committed"}) &&
    reconcileReflection(pending,{source:pending.ref!,status:"committed"}) && pending.priorReflectionReason==="no_receipt" &&
    !reconcileReflection(pending,{source:pending.ref!,status:"committed"}),"Bad source reconciliation");
  const c=planningSession(s);
  const v=c.project(c.w,base)("counter");
  v.assessments=[{ref:"earlier",result:"refuted",refs:["market"],reason:"Observation refutes premise"}];
  ensure(trackWait(c.m,c.w,v,c.clock)?.investigation?.reason==="counterevidence","Counterevidence skipped");
  return {episodes:episodes.length,waits:[4,8],unsupportedSaved:0,estimatedCostChangeBps:26,
    counterevidence:true,probeGap:true,eligibility:false,missingReceipt:"no_receipt",reconciled:1,duplicate:0,hash:hash([a.m,b.m,c.m])};
}
if(import.meta.main)console.log(waitCases(setup(0,60),setup(0,75)));
