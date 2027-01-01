import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,prepare,read,replayRules,root,setup,sha,store,type Setup} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {dialog} from "./dialog.ts";
import {planningSession,report} from "./monitor_state.ts";
import {counterexamples} from "./monitor_cases.ts";
import {currentMarketWatch} from "../../../server/agency/monitor-policy.ts";
import {AnswerIssue,diagnose} from "../../../server/agency/correction.ts";

const name="monitors-1",path=join(root,name+".json");
const budget={calls:9,tokens:260000,output:4600,timeoutMs:180000};
const guide=replayRules+`
Choose your own investment research question, hypothesis, direction, evidence, counterexample and response. Observations and research watches only, no portfolio action. The replay uses the configured 900-second market period. A clock review is independent of a market condition. All scheduled times are ISO UTC strings ending in Z.
Report format: kind="report", action="wait" or "unresolved", thesis, counter, change, invalidation, claim, uses:[{ref:"market",use:"adopt" or "reject",reason}], next. A market condition is {kind:"bar",reason} for a new completed bar or {kind:"price",product:full tradeList ID,price:number,direction:"above" or "below",reason} for a closing threshold. A keyed monitor may be primary via next={kind:"monitor",ref:key,reason}. Only current monitorPolicy.nextRefs can be reused as existing references.
Follow the current phase. The owner has not selected any hypothesis or signal. Never infer a desired result from the review schedule.`;
const open={phase:"first observation",instruction:`Return a report. Open one testable topic. Include topics:[{key,asset:"CRYPTO/BTC",question,hypothesis,counter,invalidation,reason,status:"waiting",refs:["market"],reviewAt}]. Choose an exact UTC minute strictly between now and the next 15-minute close to reevaluate using newly closed minutes. Include one market watch monitors:[{key,topic:the topic key,condition:your market condition}]. Use this watch as next via its key. No extra fields.`};
const review={phase:"timed reassessment",instruction:`Inspect your prior hypothesis against the newly closed evidence. Return a plan, not a report, with kind="plan", reason, topics:[{id:existing topic ID,asset:"CRYPTO/BTC",question,hypothesis,counter,invalidation,reason,status:"waiting" or "closed",refs:["market"],revision:"progress" or "changed"}]. Retain progress if the thesis and invalidation still stand. Use changed for a materially revised hypothesis or invalidation. You may retire the topic with evidence. Decide solely from the available data. No scheduling edits in this phase.`};
const finish={phase:"complete timed review",instruction:`Produce the report for your submitted decision. Reconcile next with the current policy and explain the evidence and continuity choice. You may reuse a legal market reference, supply a market condition directly as next, or end monitoring with an evidence-based reason in next={kind:"scan",reason}. Topic changes are already recorded. Omit topics, monitors and all extra fields.`};

function protocol(s:Setup){
  const files=["site.ts","frame.py","receipt.ts","dialog.ts","monitor_run.ts","monitor_cases.ts","monitor_state.ts","replay.py",
    "quality.json","../../../shared/agency.ts",...["ledger","planning","monitor-policy","market-wakes","correction","reasoning",
      "packet","judgment-request","runner"].map(n=>"../../../server/agency/"+n+".ts"),"../../../server/drivers/openai-professional.ts"];
  return {name,row:"P3.6-05",route:s.site.route,lock:lock(s),style:prepare(s,{guide}).style,policyVersion:s.frame.version,
    window:s.frame.market.start,cutoff:s.frame.market.asOf,method:"Single observation session. Lead opens one topic and watch, schedules an independent review before first watch close, updates the topic, then reconciles the existing watch. No manual thesis or filtering.",
    phases:hash([open,review,finish]),sources:["market_klines_1m","market_flow_1m"],tools:["read_minutes"],budget,
    handling:"Up to four reads per response. One format or reference self-correction across all phases. Stop on repeated error, transport, boundary, scope, budget or missing evidence. No selection or retries. Program mutations stay separate.",
    initial:hash(prepare(s,{guide,packet:open,output:budget.output}).body),files:Object.fromEntries(files.map(f=>[f,sha(join(root,f))]))};
}
async function run(){
  const s=setup(0,60),plan=protocol(s);
  if(process.argv[2]==="--register"){
    store(path,{registered:new Date().toISOString(),plan});console.log("Registered",plan.initial);return;
  }
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  const d=dialog(name,s,budget),a=planningSession(s);
  const fixes:object[]=[];
  async function phase<T>(f:Setup,key:string,packet:Record<string,unknown>,validate:(text:string)=>T){
    let input=packet;
    for(;;){
      const answer=await d.ask(f,key,guide,input);
      try{return {result:validate(answer.text),text:answer.text};}
      catch(error){
        if(!(error instanceof AnswerIssue) || fixes.length)throw error;
        const diagnosis=diagnose(error,"plan",answer.summary.receipt);
        ensure(["monitor","protocol","planning","reference"].includes(diagnosis.category),"Unsafe correction");
        fixes.push({code:diagnosis.code,field:diagnosis.field,receipt:answer.summary.receipt});
        input={...packet,original:answer.text,correction:{...diagnosis,reason:error.message}};
      }
    }
  }
  try{
    const first=await phase(s,"open",open,text=>{
      const p=report(text);
      ensure(p.topics.length===1 && p.topics[0].hypothesis && p.topics[0].invalidation && p.topics[0].refs.includes("market") &&
        p.monitors.length===1 && p.next.kind==="monitor" && p.monitors[0].key===p.next.ref,"No signed market condition");
      return a.project(a.w,p)(hash(text));
    });
    const {timer,watch,topic}=a.opening(),due=timer.wake!.at!;
    const next=setup(0,(due/1000-s.frame.market.start)/60);
    ensure(lock(s)===lock(next) && next.frame.market.asOf===due/1000,"Wrong continuation");
    a.advance(next);a.review(timer);
    const previous=a.describe(timer);
    ensure(previous.monitorPolicy.nextRefs.length===1 && previous.monitorPolicy.nextRefs[0]===watch.id,"No unique carry");
    const update=await phase(next,"review",{...review,...previous,prior:first.result},text=>a.amend(timer,text));
    const current=a.describe(timer);
    const final=await phase(next,"finish",{...finish,...current,prior:first.result,update:JSON.parse(update.text)},text=>{
      const p=report(text);
      ensure(!p.topics.length && !p.monitors.length,"Unrequested topic mutation");
      return a.project(timer,p)(hash(text));
    });
    const registered=a.m.work.filter(j=>j.state==="waiting" && j.wake && currentMarketWatch(a.m.topics,j));
    const ending=final.result.next.kind==="scan";
    const conflict=current.monitorPolicy.superseded?.[0];
    const changed=topic.hypothesis!==a.m.topics![0].hypothesis || topic.invalidation!==a.m.topics![0].invalidation;
    const verified=conflict?.ref===watch.id && conflict.from===1 && conflict.to===2 && !current.monitorPolicy.nextRefs.length &&
      update.result.topics[0].revision==="changed" && changed && watch.state==="cancelled" && !currentMarketWatch(a.m.topics,watch) &&
      final.result.next.reason.trim().length>0 && (ending?registered.length===0:registered.length===1 &&
        registered[0].topicVersion===2 && registered[0].question!==watch.question && registered[0].original===final.result.id);
    const cases=counterexamples(s,next,first.text);
    recheck(next);
    const evidence={registration:sha(path),row:plan.row,...d.evidence(),fixes,
      inputs:[hash(s.frame.market),hash(next.frame.market)],due:due/1000,lead:{first:hash(first.text),plan:hash(update.text),
        report:hash(final.text),before:previous.monitorPolicy.nextRefs.length,after:current.monitorPolicy.nextRefs.length,
        previousVersion:topic.version,submittedVersion:a.m.topics![0].version,updated:changed,notice:conflict?hash(conflict):null,
        original:watch.state,registered:registered.length,next:final.result.next.kind,final:hash(a.m),verified},cases};
    store(join(root,name+"-result.json"),evidence);
    console.log(JSON.stringify({usage:d.spent,due:evidence.due,lead:evidence.lead,fixes,branches:Object.keys(cases)}));
  }catch(e){
    store(join(root,name+"-failure.json"),{registration:sha(path),...d.evidence(),fixes});
    throw e;
  }
}
await run();
