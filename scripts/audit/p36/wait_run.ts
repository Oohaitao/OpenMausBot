import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,prepare,read,replayRules,root,setup,sha,store,type Setup} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {dialog} from "./dialog.ts";
import {planningSession,report} from "./monitor_state.ts";
import {marketReview,visibleReview,waitCases} from "./wait_cases.ts";
import {trackWait,validateWait} from "../../../server/agency/wait-investigation.ts";
import {AnswerIssue,diagnose} from "../../../server/agency/correction.ts";
import {receipt} from "../../../server/agency/ledger.ts";
import {scheduleCondition} from "../../../server/agency/reasoning.ts";
import type {Work,Observation,Report} from "../../../shared/agency.ts";

const name="waits-1",path=join(root,name+".json");
const budget={calls:18,tokens:480000,output:4600,timeoutMs:180000};
const guide=replayRules+`
Make independent regular observations. Select your own question and assess the evidence, failure conditions and strongest alternative. Flat research account. No trade or order. If your conclusion would be to act now, return {"kind":"stop","reason":"English rationale","claim":"Chinese conclusion"} and end the observation. Otherwise give a report with kind="report", action="wait" or "unresolved", thesis, counter, change, invalidation, claim, uses:[{ref:"market",use:"adopt" or "reject",reason}], next={kind:"bar",reason} to review at the next full 15-minute close, or next={kind:"scan",reason} to finish the regular review sequence. Do not schedule anything else. Do not continue without a reason.
When shown.waitReview exists follow its instruction and include waitReview. Use the exact fact id as basis. Cite the numeric observation in reason. Keep a falsifiable invalidation, identify contrary evidence, and distinguish price movement from a fill. Estimate costs in bps (5 fee and 4 adverse per side base, 17 adverse conservative). A review may retire an idea with evidence. Do not invent faults, eligibility, account state or a trading requirement.`;
const initial={instruction:"Assess the current opportunity and choose your research question."};

function protocol(s:Setup){
  const files=["site.ts","frame.py","receipt.ts","dialog.ts","monitor_state.ts","wait_cases.ts","wait_run.ts","replay.py",
    "quality.json","../../../shared/agency.ts",...["ledger","planning","monitor-policy","market-wakes","correction","reasoning",
      "packet","judgment-request","runner","wait-investigation","reflection-status","work-review"].map(n=>"../../../server/agency/"+n+".ts"),
    "../../../server/agent-experience.ts","../../../server/drivers/openai-professional.ts"];
  return {name,row:"P3.6-06",route:s.site.route,lock:lock(s),policyVersion:s.frame.version,
    window:s.frame.market.start,cutoff:s.frame.market.asOf,method:"One lead, no comparison arm. Independently choose to stop, finish, or recheck at next 15m close. Investigation is driven solely by recorded events. Never count invalid or scripted waits.",
    timing:"Start minute 60. Up to seven scheduled 15m closes and two event investigations. End on resolution or stop.",
    sources:["market_klines_1m","market_flow_1m"],tools:["read_minutes"],budget,
    handling:"Up to four reads per reply. One correction in the trial. No replacement. Stop on actual refusal, ambiguous outcome, repeated error, boundary or budget failure. Keep incomplete sequence as such. Fault branches separate.",
    initial:hash(prepare(s,{guide,packet:initial,output:budget.output}).body),files:Object.fromEntries(files.map(f=>[f,sha(join(root,f))]))};
}

async function run(){
  let s=setup(0,60);
  const plan=protocol(s);
  if(process.argv[2]==="--register"){store(path,{registered:new Date().toISOString(),plan});console.log("Registered",plan.initial);return;}
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  const d=dialog(name,s,budget),a=planningSession(s),history=new Map<string,Observation>();
  const trace:object[]=[],fixes:object[]=[];
  let start=s,w=a.w,firstFollow:Setup|undefined,admitted=0,investigations=0,closed=false,reason="limit";
  function record(v?:Report){
    if(!v)return;
    return {id:v.id,at:v.at,thesis:v.thesis,change:v.change,counter:v.counter,invalidation:v.invalidation,
      review:v.waitReview,next:scheduleCondition(v.next)};
  }
  try{
    let job:Work|undefined;
    for(let step=0;step<10;step++){
      w.state="running";w.context=a.visible().scope;w.tradeList=a.w.tradeList;w.targetMarkets=a.w.targetMarkets;
      let view:Report|undefined,correction:object|undefined;
      for(;;){
        const context=visibleReview(a,w,history);
        const packet=w===a.w?initial:{instruction:w.task,prior:record(a.m.views.find(v=>v.id===w.original)),
          trigger:w.wake && scheduleCondition(w.wake),shown:{waitReview:context},correction};
        const answer=await d.ask(s,"event-"+step,guide,packet);
        receipt(a.m,w,{kind:"model",source:"api",action:"Market review",status:"received",
          input:answer.summary.request,result:answer.summary.receipt,trigger:w.trigger??w.wake?.kind},a.clock);
        if(JSON.parse(answer.text.replace(/^```(?:json)?\s*|\s*```$/g,"")).kind==="stop"){
          reason="lead_stop";break;
        }
        try{
          const p=report(answer.text);
          ensure(["bar","scan"].includes(p.next.kind) && !p.monitors.length && !p.topics.length,"Unregistered event");
          validateWait(a.m,w,p,context,a.clock);
          view=a.project(w,p)(hash(answer.text));
          view.snapshot=a.visible().id;w.snapshot=view.snapshot;
          break;
        }catch(error){
          if(!(error instanceof AnswerIssue) || fixes.length)throw error;
          const diagnosis=diagnose(error,"plan",answer.summary.receipt);
          ensure(["monitor","protocol","planning","reference"].includes(diagnosis.category),"Unsafe correction");
          fixes.push({code:diagnosis.code,field:diagnosis.field,receipt:answer.summary.receipt});
          correction={...diagnosis,original:answer.text,reason:error.message};
        }
      }
      if(!view)break;
      if(!w.investigation)admitted++;
      const investigation=trackWait(a.m,w,view,a.clock);
      const state=hash(a.m);
      ensure(!trackWait(a.m,w,view,a.clock) && hash(a.m)===state,"Duplicate investigation or settlement");
      trace.push({n:s.n,input:hash(s.frame.market),action:view.action,answer:view.id,basis:view.waitReview?hash(view.waitReview):null,
        choice:view.waitReview?.disposition,next:view.next.kind,trigger:w.investigation?.reason??w.wakeCause??"warmup",
        admissions:admitted,investigation:investigation?.id,followUp:w.investigation?.followUp,state});
      if(investigation){
        ensure(investigation.at===view.at && investigation.observationOnly && ++investigations<=2,"Unregistered investigation");
        if(investigation.investigation?.reason==="four_waits")job=investigation;
        w=investigation;continue;
      }
      if(job?.investigation?.result){
        closed=job.investigation.result===view.id && !!a.m.questions.find(q=>q.id===job!.question && q.answer===view!.id) &&
          a.m.receipts.filter(r=>r.work===job!.id && r.status==="reviewed").length===1;
        reason="settled";break;
      }
      if(view.next.kind!=="bar"){reason="lead_finished";break;}
      const next=a.m.work.find(j=>j.state==="waiting" && (j.original===view!.id || j.linkedViews?.includes(view!.id)) && j.wake?.kind==="bar");
      ensure(next,"Missing scheduled bar");
      if(s.n>=165)break;
      s=setup(0,s.n+15);firstFollow??=s;
      ensure(lock(s)===plan.lock,"Scope drift");
      a.advance(s);marketReview(a,next);w=next;
    }
    recheck(s);
    const cases=waitCases(start,firstFollow??setup(0,75));
    const result={registration:sha(path),row:plan.row,...d.evidence(),fixes,trace,cases,admitted,investigations,closed,reason};
    store(join(root,name+"-result.json"),result);
    console.log(JSON.stringify({spent:d.spent,admitted,investigations,closed,reason,fixes,tools:result.tools.length}));
  }catch(e){
    store(join(root,name+"-failure.json"),{registration:sha(path),...d.evidence(),fixes,trace});
    throw e;
  }
}
await run();
