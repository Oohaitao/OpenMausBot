/** Real scheduled lead judgments with process-only fault branches. No host scheduler or ledger. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {frame,ensure,hash,prepare,read,replayRules,root,setup,sha,store,type Setup} from "./site.ts";
import {invoke,lock,recheck} from "./receipt.ts";
import {judgmentText,type Work,type Report,type Receipt} from "../../../shared/agency.ts";
import {judgmentAvailable,judgmentHealth,judgmentTransitions,requestBarrier,requestSignature} from "../../../server/agency/judgment-health.ts";
import {isRetryableInferenceError} from "../../../server/agency/inference-breaker.ts";
import {modelAction,validWake} from "../../../server/agency/reasoning.ts";
import {checkReportReferences} from "../../../server/agency/references.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";

const name="health-1",path=join(root,name+".json");
const budget={calls:6,tokens:180000,output:4200,timeoutMs:180000};
const guide=replayRules+`
Independently assess the market for the owner's objective. This is a scheduled observation review. Choose your question, stance and next review time. No positions, proposal, subscription or orders. Return one report:
{"kind":"report","action":"wait" or "unresolved","thesis":"English assessment","counter":"strongest counterevidence","change":"what changed","invalidation":"how to refute","uses":[{"ref":"market","use":"adopt" or "reject","reason":"why"}],"next":{"kind":"time","at":"future exact UTC minute in ISO 8601 with Z, strictly before windowEnd","reason":"what to review"},"claim":"conclusion in Simplified Chinese"}
Use only these fields. The prior assessment if supplied was made earlier in this replay. Answer its original open question on the new closed data. Do not invent events.`;
const settings={guide,output:budget.output};
const workAt=(s:Setup,id:string,task:string):Work=>({id,at:s.frame.market.asOf*1000,task,event:id,
  question:hash(task),state:"running",observationOnly:true,revision:s.frame.revision});
const seed=(s:Setup)=>workAt(s,"initial","Assess the market independently and choose the next review.");
function request(s:Setup,w:Work,prior?:Report,previous?:Turn[]){
  return prepare(s,{...settings,packet:{instruction:w.task,question:w.question,prior},previous});
}
type Request=ReturnType<typeof request>;
const sign=(s:Setup,r:Request)=>({signature:requestSignature(s.site.selected,r.input),
  requestContract:requestSignature(s.site.selected,{...r.input,messages:r.input.messages.slice(0,1)})});
function protocol(s:Setup){
  const files=["site.ts","frame.py","receipt.ts","health_check.ts","replay.py","quality.json","../../../shared/agency.ts",
    ...["judgment-health","judgment-request","inference-breaker","ledger","packet","runner","reasoning","references"]
      .map(n=>"../../../server/agency/"+n+".ts"),"../../../server/drivers/openai-professional.ts"];
  return {name,row:"P3.6-04",route:s.site.route,lock:lock(s),policyVersion:s.frame.version,
    window:s.frame.market.start,cutoff:s.frame.market.asOf,method:"Observation only. First decision at warmup. Resume at the lead's own next timestamp and question. No competing arm.",
    cases:["wait","due despite scanning","two HTTP 400 refusals","duplicate","timeout","unresolved handover","invalid answer","corrected contract","verified report","restart"],
    sources:["market_klines_1m","market_flow_1m"],tools:["read_minutes"],budget,
    handling:"Process-only faults, never transmit. Continue requested tools up to 4 per response. No replacement, retry or correction of real replies. Stop at any provider, content, budget or scope failure.",
    initial:hash(request(s,seed(s)).body),files:Object.fromEntries(files.map(f=>[f,sha(join(root,f))]))};
}
function validate(text:string,w:Work,s:Setup,prior?:Report):Report{
  const parsed=modelAction({text},"investment");
  ensure(parsed.kind==="report" && ["wait","unresolved"].includes(parsed.action) && !parsed.targets.length &&
    !parsed.monitors.length && !parsed.changes.length && !parsed.topics.length && parsed.next.kind==="time","Invalid review");
  const now=s.frame.market.asOf*1000;
  ensure(parsed.next.at && validWake(parsed.next,undefined,now) && parsed.next.at%60000===0 &&
    parsed.next.at<s.frame.end*1000 && parsed.next.reason.trim(),"Invalid next condition");
  checkReportReferences({views:prior?[prior]:[],questions:[]},w,parsed,new Set(["market"]));
  ensure(parsed.uses.some(u=>u.ref==="market" && u.reason.trim()) && /[\u4e00-\u9fff]/.test(parsed.claim) &&
    [parsed.thesis,parsed.counter,parsed.change,parsed.invalidation,parsed.next.reason].every(v=>v?.trim() && !/[\u4e00-\u9fff]/.test(v)),
    "Missing decision basis");
  const {action,thesis,counter,change,invalidation,next,claim,uses}=parsed;
  return {at:now,action,thesis,counter,change,invalidation,next,claim,uses,work:w.id,revision:w.revision,id:hash(text)};
}
const spent={calls:0,tokens:0};
const attempts:Awaited<ReturnType<typeof invoke>>["summary"][]=[],tools:string[]=[];
async function judge(s:Setup,w:Work,receipts:Receipt[],prior?:Report){
  let previous:Turn[]|undefined;
  while(spent.calls<budget.calls){
    const r=request(s,w,prior,previous),key=sign(s,r);
    ensure(!requestBarrier(receipts,w,key.signature,key.requestContract),"Submission stopped");
    const {reply,summary}=await invoke(name,w.id+"-"+spent.calls,s,r,budget,spent);
    attempts.push(summary);
    receipts.push({work:w.id,kind:"model",status:reply.error??"received",action:"Review",source:"api",id:summary.receipt,
      at:s.frame.market.asOf*1000,input:summary.request,result:summary.receipt,...key});
    ensure(!reply.error && reply.actualModel===s.site.selected.model && reply.requestId && reply.usage,"Unverified response");
    if(!reply.toolCalls?.length)return validate(reply.text,w,s,prior);
    ensure(reply.toolCalls.length<=4 && new Set(reply.toolCalls.map(c=>c.id)).size===reply.toolCalls.length,"Repeated or excess tools");
    previous=[...r.messages,{role:"assistant",content:reply.text,tool_calls:reply.toolCalls.map(
      ({id,name,arguments:args})=>({id,type:"function",function:{name,arguments:args}}))}];
    for(const call of reply.toolCalls){
      ensure(call.name==="read_minutes" && call.id,"Not a visible source");
      const out=frame(s.index,s.n,JSON.parse(call.arguments));
      tools.push(hash([call,out]));
      previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(out)});
    }
  }
  throw Error("Budget exhausted");
}

async function run(){
  const s=setup(0,60),plan=protocol(s);
  if(process.argv[2]==="--register"){
    store(path,{registered:new Date().toISOString(),plan});
    console.log("Registered",plan.initial);return;
  }
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  const initial=seed(s),receipts:Receipt[]=[],first=await judge(s,initial,receipts);
  initial.state="done";
  const at=first.next.at!,n=(at/1000-s.frame.market.start)/60;
  const w:Work={...workAt(s,"review",first.next.reason),state:"waiting",wake:first.next,original:first.id};
  const evidence={work:[initial,w],receipts,views:[first]};
  const revision=w.revision,scan="持续巡查中",status=(now:number)=>judgmentHealth(evidence,revision,now);
  const trace:object[]=[];
  const record=(now:number)=>{
    const events=judgmentTransitions(evidence,revision,now);
    for(const e of events)receipts.push({...e,at:now,id:hash(e)});
    const j=status(now);
    trace.push({at:now/1000,state:j.state,inference:j.inference,healthy:judgmentAvailable(scan,j),
      events:events.map(e=>e.status),ownerText:hash(judgmentText(j))});
    ensure(!judgmentTransitions(evidence,revision,now).length,"Repeated transition");
    return j;
  };
  ensure(record(first.at).state==="waiting" && judgmentAvailable(scan,status(at-1)),"Early fault");
  const next=setup(0,n);
  ensure(lock(next)===lock(s) && next.frame.market.asOf*1000===at && next.frame.market.last,"Wrong time or changed account");
  const due=record(at);
  ensure(due.state==="blocked" && due.due===at && due.inference==="idle" && !judgmentAvailable(scan,due) &&
    judgmentText(due).includes("判断受阻") && receipts.at(-1)?.status==="judgment_blocked","Missed deadline masked");
  w.state="ready";w.wakeCause="time";
  const valid=request(next,w,first),fixed=sign(next,valid);
  const probe=(status:string,seq:number):Receipt=>{
    // These protocol mutations exist ONLY for the local rejection classifier.
    const input={...valid.input,outputReserveTokens:-1,messages:[...valid.input.messages,{role:"user",content:String(seq)}]};
    return {work:w.id,at,id:hash([status,seq]),kind:"model",source:"api",action:"Replay branch",status,
      signature:requestSignature(next.site.selected,input),
      requestContract:requestSignature(next.site.selected,{...input,messages:input.messages.slice(0,1)})};
  };
  const unknown=["professional_provider_timeout","requested","professional_provider_unknown"].map(code=>{
    const r=probe(code,0),rows=[...receipts,r];
    const j=judgmentHealth({...evidence,receipts:rows},revision,at);
    ensure(!isRetryableInferenceError(code) && j.state==="blocked" && j.inference==="unknown" &&
      requestBarrier(structuredClone(rows),w,fixed.signature,fixed.requestContract)==="unknown" &&
      judgmentText(j).includes("禁止重送"),"Ambiguous resubmission");
    return {code,blocked:true};
  });
  const code="professional_provider_http_400";
  for(let i=1;i<=2;i++){
    const r=probe(code,i);
    ensure(!requestBarrier(receipts,w,r.signature,r.requestContract),"Unexpected refusal");
    receipts.push(r);
    ensure(record(at).inference==="rejected" && requestBarrier(receipts,w,r.signature,r.requestContract)==="rejected" &&
      judgmentText(status(at)).includes("HTTP 400") && !isRetryableInferenceError(code),"Rejected request resent");
  }
  const third=probe(code,3);
  ensure(requestBarrier(receipts,w,third.signature,third.requestContract)==="rejected","Recurring invalid contract escaped");
  const invalid=probe("received",4);
  receipts.push(invalid);
  let refused=false;
  try{validate('{"kind":"report","action":"wait","claim":"等待","next":{"kind":"none","reason":""}}',w,next,first);}
  catch{refused=true;}
  ensure(refused,"Invalid reply accepted");
  receipts.push({kind:"event",action:"Invalid reply",status:"correcting",ref:invalid.id,work:w.id,id:hash(invalid),at});
  ensure(record(at).inference==="invalid" && !judgmentAvailable(scan,status(at)) && status(at).accepted===first.at,"Premature success");
  ensure(w.question===hash(first.next.reason) && w.original===first.id && !requestBarrier(receipts,w,fixed.signature,fixed.requestContract),
    "Wrong recovery binding");
  w.state="running";
  const decision=await judge(next,w,receipts,first);
  ensure(record(at).state==="blocked" && !judgmentAvailable(scan,status(at)),"Receipt alone restored health");
  evidence.views.push(decision);w.state="done";
  const complete=record(at);
  ensure(complete.state==="current" && judgmentAvailable(scan,complete) && complete.accepted===at &&
    receipts.filter(r=>r.status==="judgment_recovered" && r.work===w.id && r.ref===decision.id).length===1 &&
    !judgmentTransitions(JSON.parse(JSON.stringify(evidence)),revision,at).length,"Recovery not unique");
  recheck(next);recheck(s);
  return {inputs:[hash(s.frame.market),hash(next.frame.market)],question:w.question,decisions:[first.id,decision.id],
    trace,unknown,processOnly:{http400:2,duplicatesStopped:2,recurrenceStopped:1,invalid:1},recovered:1};
}
try{
  const result=await run();
  if(result){
    const proof={row:"P3.6-04",registration:sha(path),attempts,tools,spent,result};
    store(join(root,name+"-result.json"),proof);
    console.log(JSON.stringify(proof));
  }
}catch(error){
  if(attempts.length)store(join(root,name+"-failure.json"),{registration:sha(path),attempts,tools,spent});
  throw error;
}
