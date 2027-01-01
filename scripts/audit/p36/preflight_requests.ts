/** Rebuild the archived driver bodies with the installed request path. No inference calls. */
import {readFileSync,readdirSync,statSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,config,hash,local,minuteTool,prepare,read,replayRules,repo,root,sha,store,type Setup} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {tools as paired} from "./research_tools.ts";
import {counterexamples} from "./monitor_cases.ts";
import {planningSession,report} from "./monitor_state.ts";
import {marketReview,visibleReview,waitCases} from "./wait_cases.ts";
import {trackWait,validateWait} from "../../../server/agency/wait-investigation.ts";
import {verifyJudgment} from "../../../server/agency/judgment-request.ts";
import {receipt} from "../../../server/agency/ledger.ts";
import {modelAction} from "../../../server/agency/reasoning.ts";
import type {Observation,Work} from "../../../shared/agency.ts";

const learning=process.argv[2]==="--learning";
const registration=read(join(root,"learning-1.json")).plan;
const legacy=read(join(root,"preflight-requests.json"));
const original=execFileSync("git",["show","ab37bdaf46:scripts/audit/p36/site.ts"],{cwd:repo,encoding:"utf8"});
const previousGuide=original.match(/export const replayRules=\x60([^\x60]+)\x60;/)![1];
// Never execute historical limits. Project only the new guide and account fields
// onto verified historical envelopes to check unrelated content for drift.
const migrateGuide=(text:string)=>learning?text.replace(previousGuide,replayRules)
  .replace("entry price after slippage), stop, take, trigger,",
    "entry price after slippage), stop (required), take (optional, omit or null for no fixed target), trigger,"):text;
function projectBody(source:any,expected:any){
  if(!learning)return source;
  const body=structuredClone(source);
  body.messages[0].content=migrateGuide(body.messages[0].content);
  const packet=JSON.parse(body.messages[1].content);
  const current=JSON.parse(expected.messages[1].content);
  ensure(Object.keys(current.capital.limits).length===7,"Incomplete account");
  packet.capital=current.capital;
  body.messages[1].content=JSON.stringify(packet);
  return body;
}

const names=["preferences-1","health-1","monitors-1","waits-1","plans-1","plans-2","timing-1","plans-3","research-1","transfer-1"];
const dev=read(join(root,"calendar.json")).development.map((t:string)=>Date.parse(t)/1000);
const site=config();
const inputs=new Map<string,{index:number;n:number;request?:object}>();
function key(m:Record<string,any>,request?:object){
  const index=dev.indexOf(m.market.start),n=(m.observedAt-m.market.start)/60;
  ensure(index>=0 && n>=60 && n<=240 && Number.isInteger(n),"Not a development prefix");
  const q={index,n,request},k=hash(q);
  inputs.set(k,q);
  return k;
}
const batches=names.map(name=>{
  const dir=join(local,name),path=join(root,name+".json"),{plan,registered}=read(path),proof=read(join(root,name+"-result.json"));
  const summaries=proof.attempts??proof.requests;
  const paths=readdirSync(dir).filter(f=>f.endsWith(".request")).map(f=>join(dir,f.slice(0,-8)))
    .sort((a,b)=>read(a+".request").started-read(b+".request").started);
  ensure(proof.registration===sha(path) && same(plan.route,site.route) && paths.length===summaries.length &&
    readdirSync(dir).filter(f=>f.endsWith(".response")).length===paths.length,"Archive incomplete: "+name);
  const rows=paths.map((f,i)=>{
    const req=read(f+".request"),{reply,elapsed}=read(f+".response"),summary=read(f+".summary");
    const body=req.body,m=JSON.parse(body.messages[1].content);
    ensure(same(summary,summaries[i]) && req.started>=Date.parse(registered) && hash(body)===req.hash &&
      req.hash===summary.request && (i>0 || req.hash===plan.initial) && req.lock===plan.lock &&
      hash(reply)===summary.receipt && reply.requestId && hash(reply.requestId)===summary.ref &&
      !reply.error && reply.actualModel===site.selected.model && elapsed===summary.elapsedMs &&
      same(reply.usage,summary.usage) && summary.costUsd===(reply.costUsd??null) &&
      [".request",".response",".summary"].every(s=>(statSync(f+s).mode&0o077)===0),"Receipt mismatch: "+name);
    const k=key(m);
    for(const call of reply.toolCalls??[])if(call.name==="read_minutes")key(m,JSON.parse(call.arguments));
    return {k,body,m,reply,summary};
  });
  return {name,plan,proof,rows};
});
const keys=[...inputs.keys()];
const responses=JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",[join(root,"preflight_frames.py"),...learning?["--learning"]:[]],{
  cwd:repo,env:{...process.env,PYTHONDONTWRITEBYTECODE:"1",PYTHONPATH:"quant"},timeout:180000,maxBuffer:16*1024*1024,
  input:JSON.stringify([...inputs.values()]),encoding:"utf8",stdio:["pipe","pipe","pipe"]}));
ensure(responses.length===keys.length,"Incomplete prefix reconstruction");
const value=(k:string)=>responses[keys.indexOf(k)];
function point(k:string):Setup{
  const q=inputs.get(k);
  ensure(q && !q.request && value(k).profile.agent===site.identity.botId,"Not bound");
  return {...q,site,frame:value(k),learning};
}
const first=point(batches[0].rows[0].k),version=first.frame.version;
const ids=new Set<string>();
const reconstructed=batches.map(({name,plan,proof,rows})=>{
  let tokens=0,ms=0,reads=0;
  const signatures:string[]=[];
  for(const [i,{body,m,reply,summary,k}] of rows.entries()){
    const s=point(k);
    ensure((learning?plan.lock===legacy.lock && legacy.policyVersion===plan.policyVersion &&
        lock(s)===registration.lock && version===registration.policyVersion:
        plan.lock===lock(s) && version===plan.policyVersion) && !ids.has(summary.ref) &&
      m.observedAt===s.frame.market.asOf && Date.parse(m.now)===m.observedAt*1000 &&
      same(m.market,s.frame.market) && m.liveMode.authority==="none" && !m.liveMode.enabled,"Binding or market drift: "+name);
    ids.add(summary.ref);
    const guide=migrateGuide(body.messages[0].content.split("\nStyle: ")[0]);
    ensure(guide.startsWith(replayRules),"Unexpected instruction");
    const tools=body.tools.map(({function:fn}:{function:{name:string}})=>{
      const entry=[minuteTool,...paired].find(t=>t.name===fn.name);
      ensure(entry && plan.tools.includes(fn.name),"Tool outside registration");
      return entry;
    });
    const options={guide,tools,output:(plan.budgetPerMode??plan.budget).output};
    const envelope=prepare(s,{...options,packet:m});
    const projected=projectBody(body,envelope.body);
    const current=prepare(s,{...options,previous:projected.messages});
    ensure(same(current.body,projected) && same(envelope.body.messages.slice(0,2),projected.messages.slice(0,2)),"Current request drift: "+name);
    const calls=reply.toolCalls??[];
    if(calls.length){
      const turns=rows[i+1]?.body.messages;
      ensure(turns && same(turns.slice(0,body.messages.length),body.messages) &&
        turns.length===body.messages.length+1+calls.length && rows[i+1].k===k,"Continuation drift");
      const assistant=turns[body.messages.length];
      ensure(assistant.role==="assistant" && assistant.content===reply.text && assistant.tool_calls.length===calls.length,"Lost selection");
      for(const [j,c] of calls.entries()){
        const turn=turns[body.messages.length+1+j],item=assistant.tool_calls[j];
        ensure(item.id===c.id && item.function.name===c.name && item.function.arguments===c.arguments &&
          turn.role==="tool" && turn.tool_call_id===c.id,"Broken tool link");
        if(c.name==="read_minutes"){
          const data=value(key(m,JSON.parse(c.arguments)));
          ensure(data && same(data,JSON.parse(turn.content)) && data.asOf===m.observedAt,"Read changed");
        }else{
          const delivered=JSON.parse(turn.content);
          ensure(/^[0-9a-f]{64}$/.test(delivered.ref),"Invalid tool reference");
          const source=read(join(local,name,delivered.ref+".tool"));
          ensure(same(source.call,c) && source.evidence.reply===summary.receipt &&
            same(delivered.result,source.result.result) && source.result.as_of===m.observedAt,"Study changed");
        }
      }
    }
    tokens+=reply.usage.input+reply.usage.output;
    ms+=summary.elapsedMs;reads+=calls.length;
    signatures.push(hash([hash(current.body),summary.receipt,hash(m.market)]));
  }
  const spend=proof.spent??proof.spend;
  ensure(rows.length===spend.calls && tokens===spend.tokens,"Cost mismatch");
  return {name,calls:rows.length,tokens,ms,tools:reads,verified:hash(signatures)};
});
function reject(fn:()=>unknown){
  try{fn();}catch{return;}
  throw Error("Negative control accepted");
}
function preferences(){
  // Contract copied from the page promise and checked independently of effectiveStyle.
  const expected={
    aggressive:"Favor small probes on clear catalysts, favorable net odds and defined stops. Add on strength. No ritual waits for one more bar. State measurable reasons to pass.",
    balanced:"Balance catalyst, payoff and exposure. Trim fading signals.",
    steady:"Protect cash. Size small on independent confirmation.",
  };
  const archive=read(join(root,"preference-matrix.json"));
  const labels=Object.keys(expected) as (keyof typeof expected)[];
  const values=[...labels,null,undefined];
  const traces:string[]=[];
  let switches=0,negatives=0;
  function check(r:ReturnType<typeof prepare>,style:keyof typeof expected){
    const text=r.body.messages[0].content;
    ensure(text.includes(first.site.identity.soul) && text.split("\n").filter((l:string)=>l.startsWith("Style: ")).join("")==="Style: "+expected[style]
      && labels.every(l=>JSON.stringify(r.body.messages).split(expected[l]).length===(l===style?2:1)),"Preference lost");
  }
  for(const explicit of values)for(const fallback of values)for(const replay of [false,true]){
    const style=explicit??fallback??"aggressive",entry=replay?"replay":"ordinary";
    const original=archive.results.findIndex((x:Record<string,unknown>)=>
      x.explicit===(explicit===undefined?"absent":explicit) && x.fallback===(fallback===undefined?"absent":fallback) && x.entry===entry);
    const path=join(local,"preferences","projection-"+original+".json");
    ensure(original>=0 && archive.results[original].archive===sha(path) && archive.results[original].style===style,"Unknown projection");
    const o={guide:replay?replayRules:undefined,projection:{explicit,fallback}};
    const a=prepare(first,o),b=prepare(first,{...o,continuation:a.messages});
    const raw=read(path);
    ensure(b.messages.length===4 && b.messages[2].role==="assistant","Lost continuation");
    for(const [j,r] of [a,b].entries()){
      check(r,style);
      const prior=projectBody(raw[j],r.body);
      ensure((!replay || same(prior,r.body)) && same(prior.messages.slice(1),r.body.messages.slice(1)) &&
        same(prior.tools.map((t:any)=>t.function.name),r.body.tools.map((t:any)=>t.function.name)),"Changed scope or old style");
      const invalid=structuredClone(r.input);
      invalid.messages[0].content=invalid.messages[0].content.replace("Style: "+expected[style],"");
      for(const candidate of [invalid,{...r.input,tools:[]},{...r.input,model:"changed"},{...r.input,reasoningEffort:"high"}]){
        reject(()=>verifyJudgment(candidate,r.binding));negatives++;
      }
      traces.push(hash(r.body));
    }
  }
  for(const replay of [false,true])for(const from of labels)for(const to of labels){
    if(from===to)continue;
    const guide=replay?replayRules:undefined;
    const prior=prepare(first,{guide,projection:{explicit:undefined,fallback:from}});
    const opts={guide,projection:{explicit:undefined,fallback:to}};
    const current=prepare(first,{...opts,continuation:prior.messages});
    ensure(current.messages.length===2,"Stale continuation");
    check(current,to);
    reject(()=>prepare(first,{...opts,previous:prior.messages}));negatives++;switches++;
  }
  return {requests:traces.length,digest:hash(traces),switches,negatives};
}
function recovery(){
  const {rows,proof}=batches[1];
  const start=rows[0],end=rows.at(-1)!;
  const before=modelAction({text:start.reply.text},"investment"),after=modelAction({text:end.reply.text},"investment");
  ensure(before.kind==="report" && after.kind==="report" && before.next.kind==="time" && before.next.at===end.m.observedAt*1000 &&
    end.m.question===hash(before.next.reason) && end.m.instruction===before.next.reason && !after.targets.length &&
    same(proof.result.decisions,[hash(start.reply.text),hash(end.reply.text)]) && proof.result.recovered===1 &&
    proof.result.unknown.length===3 && proof.result.unknown.every((x:{blocked:boolean})=>x.blocked) &&
    same(proof.result.trace.map((t:{inference:string})=>t.inference),
      ["accepted","idle","rejected","rejected","invalid","received","accepted"]),"Bad health sequence");
  return hash(proof.result);
}
// The historical monitor sequence hashes its event IDs using the old namespace.
// No portfolio or risk assessment is performed by these two state-machine checks.
function eventSource(s:Setup):Setup{
  return learning?{...s,frame:{...s.frame,version:legacy.policyVersion}}:s;
}
function monitors(){
  const {rows,proof}=batches[2],s=eventSource(point(rows[0].k)),next=eventSource(point(rows[1].k));
  const [open,update,close]=rows.map(r=>r.reply.text);
  const a=planningSession(s);
  a.project(a.w,report(open))(hash(open));
  const {timer,watch}=a.opening();
  a.advance(next);a.review(timer);
  ensure(same(rows[1].m.monitorPolicy,JSON.parse(JSON.stringify(a.policy(timer)))),"Wrong initial options");
  a.amend(timer,update);
  ensure(same(rows[2].m.monitorPolicy,JSON.parse(JSON.stringify(a.policy(timer)))) && !a.policy(timer).nextRefs.length,
    "Old version offered");
  a.project(timer,report(close))(hash(close));
  ensure(proof.lead.verified && hash(a.m)===proof.lead.final && watch.state==="cancelled" &&
    same(counterexamples(s,next,open),proof.cases),"Monitor state drift");
  return {cases:Object.keys(proof.cases).length,final:hash(a.m)};
}
function investigation(){
  const {rows,proof}=batches[3],a=planningSession(eventSource(first)),history=new Map<string,Observation>();
  let w:Work=a.w;
  for(const [i,row] of rows.entries()){
    const s=eventSource(point(row.k));
    if(i>0 && !w.investigation){a.advance(s);marketReview(a,w);}
    w.state="running";w.context=a.visible().scope;w.tradeList=a.w.tradeList;w.targetMarkets=a.w.targetMarkets;
    const context=visibleReview(a,w,history);
    ensure(same(row.m.shown?.waitReview,context && JSON.parse(JSON.stringify(context))),"Wait evidence mismatch");
    receipt(a.m,w,{kind:"model",source:"api",action:"Market review",status:"received",
      input:row.summary.request,result:row.summary.receipt,trigger:w.trigger??w.wake?.kind},a.clock);
    const p=report(row.reply.text);
    validateWait(a.m,w,p,context,a.clock);
    const view=a.project(w,p)(hash(row.reply.text));
    view.snapshot=a.visible().id;w.snapshot=view.snapshot;
    const investigate=trackWait(a.m,w,view,a.clock);
    ensure(hash(a.m)===proof.trace[i].state && !trackWait(a.m,w,view,a.clock) && hash(a.m)===proof.trace[i].state &&
      !!investigate===(i===3),"Investigation transition drift");
    if(i===rows.length-1){
      ensure(w.investigation?.result===view.id && view.next.kind==="scan" && proof.closed,"Review unresolved");
    }else{
      const next=investigate??a.m.work.find(j=>j.state==="waiting" && j.original===view.id && j.wake?.kind==="bar");
      ensure(next,"Missing review");w=next;
    }
  }
  ensure(same(waitCases(eventSource(first),eventSource(point(rows[1].k))),proof.cases),"Missing case");
  return {waits:proof.admitted,investigations:proof.investigations,closed:proof.closed,trace:hash(proof.trace)};
}
function templates(){
  // Extract the public guide literal, without executing its inference entry point.
  const source=readFileSync(join(root,"projection_guide.ts"),"utf8");
  const suffix=source.match(/const guide=replayRules\+\x60([^\x60]+)\x60;/)?.[1];
  ensure(suffix && !suffix.includes("${"),"No frozen projection guide");
  const guide=replayRules+suffix;
  const trials=batches.filter(b=>b.name.startsWith("plans-"));
  const receipts=trials.map(({rows})=>{
    const opening=rows.find(row=>row.m.replay.mode==="projection")!;
    const {instrument,replay}=opening.m;
    const options={guide,packet:{instrument,replay},output:4400};
    const a=prepare(point(opening.k),options).body;
    const b=prepare(point(opening.k),structuredClone(options)).body;
    ensure(a!==b && a.messages!==b.messages && same(a,b) && same(a,projectBody(opening.body,a)) && replay.event==="warmup" &&
      replay.previous.length===0 && replay.events.length===0 && !replay.pending && !replay.position &&
      Number(replay.cash)===10000 && a.tools.length===1 && a.tools[0].function.name==="read_minutes",
      "Unequal development inputs");
    return hash(a);
  });
  // Only historical comparison available. Both sides are an observation, never a signed V2.
  const t=batches.at(-1)!;
  const original=t.rows.find(r=>r.summary.request===t.proof.attempts[2].request)!;
  const revised=t.rows.find(r=>r.summary.request===t.proof.attempts[4].request)!;
  function matches(before:any,after:any,allowed:string){
    const a=structuredClone(before),b=structuredClone(after);
    if(a.messages.length!==2 || b.messages.length!==2)return false;
    for(const x of [a,b])x.messages[1].content=JSON.parse(x.messages[1].content);
    const change=b.messages[1].content.amendment;
    if(!change || !change.instruction || !change.applies || hash(change)!==allowed || "amendment" in a.messages[1].content)return false;
    delete b.messages[1].content.amendment;
    return same(a,b);
  }
  const sealed=JSON.parse(t.rows[1].reply.text);
  const allowed=hash({instruction:sealed.instruction,applies:sealed.applies});
  const base=original.body,amended=revised.body;
  ensure(matches(base,amended,allowed) && !matches(base,base,allowed) && !matches(base,amended,hash("other")),
    "Comparison guard drift");
  const faults=[{model:"different"},{tools:[]},{max_completion_tokens:1},{reasoning_effort:"high"}];
  for(const mutation of faults)ensure(!matches(base,{...amended,...mutation},allowed),"Different settings accepted");
  for(const k of ["identity","market","observedAt","capital","scope","limits","amendment","liveMode","goal"]){
    const x=structuredClone(amended),m=JSON.parse(x.messages[1].content);
    m[k]=null;x.messages[1].content=JSON.stringify(m);
    ensure(!matches(base,x,allowed),"Changed packet accepted");
  }
  return {guide:hash(guide),tools:hash([minuteTool]),developmentControls:receipts,
    pairedObservations:[hash(base),hash(amended)],comparisonRejects:2+faults.length+9,eligibleRevision:null};
}
const controls={preferences:preferences(),health:recovery(),monitors:monitors(),wait:investigation(),templates:templates()};
ensure(inputs.size===keys.length && ids.size===70,"Receipt count drift");
recheck(first);
const results={policyVersion:version,route:site.route,lock:lock(first),prefixes:keys.length,
  batches:reconstructed,controls,newCalls:0};
store(join(root,learning?"learning-regression.json":"preflight-requests.json"),results);
console.log("Reconstructed",ids.size,"unique replies",keys.length,"prefixes and tool queries",hash(controls));
