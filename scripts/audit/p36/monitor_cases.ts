/** Program counterexamples only. These actions never enter a model prompt. */
import {ensure,hash,setup,type Setup} from "./site.ts";
import {planningSession,report} from "./monitor_state.ts";
import {currentMarketWatch} from "../../../server/agency/monitor-policy.ts";
import {monitorOptions} from "../../../server/agency/planning.ts";
import {enqueue} from "../../../server/agency/ledger.ts";
import {AnswerIssue,diagnose} from "../../../server/agency/correction.ts";

export function counterexamples(s:Setup,next:Setup,original:string){
  const initial=report(original);
  const result:Record<string,unknown>={};
  for(const choice of ["progress","changed","replace","cancel","expire","protected","separate"]){
    const a=planningSession(s);
    a.project(a.w,initial)(hash(original));
    const {timer,watch,topic}=a.opening();
    a.advance(next);
    a.review(timer);
    const scope=watch.wakeScope,version=timer.tradeListRevision;
    const independent=enqueue(a.m,"separate","Independent timer",{state:"waiting",wake:{kind:"time",at:next.frame.end*1000-60000,reason:"Review"},
      trigger:"review",observationOnly:true,tradeListRevision:version},a.clock);
    const before=hash(independent);
    const access=a.policy(timer);
    ensure(access.nextRefs.length===1 && access.nextRefs[0]===watch.id,"Expected one original option");
    const base={kind:"report",action:"wait",claim:"核实监控状态",thesis:"Scope check",counter:"Stale reference",
      change:"Test transition",invalidation:"Wrong subject",uses:[{ref:"market",use:"adopt",reason:"Check original scope"}]};
    const keep={kind:"monitor",ref:watch.id,reason:"Revisit after the next condition"};
    const bar={kind:"bar",reason:"Observe a new close"};
    const edit={id:topic.id,asset:topic.asset,question:topic.question,status:topic.status,reason:"Check version",refs:["market"]};
    const progress={...edit,revision:"progress"};
    const changed={...edit,revision:"changed",hypothesis:"Revised engineering case"};
    const plan=(values:object)=>a.project(timer,report(JSON.stringify({...base,...values})));
    const reject=(values:object,code:string)=>{
      const resume=hash(a.m);
      try{plan(values);}catch(error){
        ensure(error instanceof AnswerIssue && error.code===code && hash(a.m)===resume,"Wrong rejection or partial write");
        return error;
      }
      throw Error("Expected rejection");
    };
    if(choice==="progress"){
      plan({topics:[progress],next:keep})("progress");
      ensure(a.m.topics![0].version===1 && a.m.topics![0].questionId===topic.questionId &&
        watch.linkedViews?.length===1 && watch.linkedViews[0]==="progress" &&
        a.m.receipts.filter(r=>r.ref===watch.id && r.status==="reused").length===1,"Progress did not reuse exactly once");
    }
    if(choice==="changed"){
      const issue=reject({topics:[changed],next:keep},"monitor_condition");
      const d=diagnose(issue,"plan");
      ensure(d.monitorConflict?.from===1 && d.monitorConflict.to===2 && d.field==="next.ref" &&
        monitorOptions(a.m.work,access,d.monitorConflict).nextRefs.length===0,"Stale options leaked");
      plan({topics:[changed],next:bar})("revised");
      const replacement=a.m.work.filter(row=>row.state==="waiting" && row.topic===topic.id);
      ensure(watch.state==="cancelled" && !currentMarketWatch(a.m.topics,watch) &&
        replacement.length===1 && replacement[0].topicVersion===2 && replacement[0].question!==watch.question &&
        currentMarketWatch(a.m.topics,replacement[0]),"Stale wake or duplicate");
    }
    if(choice==="replace"){
      plan({monitors:[{id:watch.id,condition:{...bar,product:scope!.products[0]}}],next:keep})("replaced");
      ensure(watch.state==="cancelled" && a.m.work.filter(row=>row.state==="waiting" && row.topic===topic.id).length===1,
        "Replacement incorrect");
    }
    if(choice==="cancel"){
      reject({monitors:[{id:watch.id,cancel:true}],next:keep},"monitor_condition");
      plan({monitors:[{id:watch.id,cancel:true}],next:{kind:"scan",reason:"Monitor new evidence"}})("cancelled");
      ensure(watch.state==="cancelled" && !a.policy(timer).nextRefs.length,"Recall after cancellation");
    }
    if(choice==="expire"){
      watch.wake={...watch.wake!,deadline:a.clock.now()};
      ensure(!a.policy(timer).nextRefs.length,"Expired reference offered");
      reject({next:keep},"monitor_condition");
    }
    if(choice==="protected"){
      enqueue(a.m,"obligation","Independent review",{trigger:"risk",parent:watch.id,observationOnly:true},a.clock);
      const after=a.policy(timer);
      ensure(!after.editIds.includes(watch.id) && after.nextRefs.includes(watch.id),"Read-only reference gained edits");
      reject({monitors:[{id:watch.id,cancel:true}],next:bar},"denied");
      plan({topics:[changed],next:bar})("changed");
      ensure(watch.state==="waiting" && !currentMarketWatch(a.m.topics,watch) && a.m.work.find(j=>j.event==="obligation")?.state==="ready",
        "Dropped protection or reactivated old watch");
    }
    if(choice==="separate"){
      a.amend(timer,JSON.stringify({kind:"plan",reason:"Check version",topics:[changed]}));
      const options=a.policy(timer);
      ensure(!options.nextRefs.length && options.superseded?.[0]?.from===1 && options.superseded[0].to===2 &&
        options.superseded[0].ref===watch.id && watch.state==="cancelled","Plan update lost warning");
    }
    ensure(hash(independent)===before,"Independent work changed");
    result[choice]={old:watch.state,topic:a.m.topics![0].version,independent:"preserved",outcome:hash(a.m)};
  }
  return result;
}
if(import.meta.main){
  const s=setup(0,60),n=setup(0,61);
  const original=JSON.stringify({kind:"report",action:"wait",thesis:"Watch continuity",counter:"Stale",
    change:"First review",invalidation:"Invalid version",claim:"核对下一条件",uses:[{ref:"market",use:"adopt",reason:"Cutoff"}],
    topics:[{key:"subject",asset:"CRYPTO/BTC",question:"Can the monitor continue?",status:"waiting",reason:"Engineering case",
      reviewAt:new Date(n.frame.market.asOf*1000).toISOString()}],
    monitors:[{key:"watch",topic:"subject",condition:{kind:"bar",reason:"New close"}}],
    next:{kind:"monitor",ref:"watch",reason:"Review"}});
  console.log("Program-only branches",Object.keys(counterexamples(s,n,original)));
}
