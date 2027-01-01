import {fixedRoute} from "./fixed-route.ts";
// P3.5-06 development attribution, never a substitute for unseen paired returns.
// No owner text or raw replies are written to the published audit.
import {existsSync,readdirSync,writeFileSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {z} from "zod";
import {proofHash} from "../../../server/agency/independence.ts";
import {requireProof as check} from "../p3/native.ts";
import {git} from "../p3/register.ts";
import {cold,freeze,openRound,sourceDigests,jsonSchema,requestDigest} from "./blind-attempt.ts";
import {context,contextDigest,frame,memory,original,fixedGuide} from "./context.ts";
import {apply,advanceTrack,task,diagnostics,schema,parse,type Answer,type Track} from "./decision.ts";
import {archive,path,privateRoot,read,windows} from "./partition.ts";
import {key,append,digestFile,verifyRecovery,requestHash} from "./run.ts";
import {type RecordRow,rollup} from "./receipts.ts";
import {summary} from "./contest.ts";

type Book=ReturnType<typeof original>["book"];
const name="goal-1",hash="1afcfe8108f6504e32ae5415e6063d0ac02c5f21db9e95b989ff76a4e2c5349c";
const files=["goal.ts","blind-attempt.ts","archive-source.ts","contest.ts","receipts.ts","context.ts",
  "partition.ts","partition.json","protocol.json","recovery.json","decision.ts","results.json","run.ts",
  "feed.py","promotion.json","../p3/native.ts","../../../server/agency/reasoning.ts","../../../server/agency/packet.ts"];
export const form=z.fromJSONSchema(schema("D2") as Parameters<typeof z.fromJSONSchema>[0]);
export function actualGoal(b:Book){
  const r=b.m.revisions.find(p=>proofHash(p.profile.goal)===hash);
  check(r&&r.version===13&&r.profile.agent===b.bot,"owner goal not active");
  return {at:r.at,goal:r.profile.goal,hash};
}
export function goalAt(b:Book,at:number){
  const r=b.m.revisions.findLast(p=>p.at<=at*1000);
  check(r&&r.profile.agent===b.bot&&proofHash(r.profile.goal)===hash,"wrong date or owner");
  return r.profile.goal;
}
export function eligible(b:Book){
  const selected=windows.flatMap((w,i)=>w.steps[0]*1000>=actualGoal(b).at?[i]:[]);
  check(same(selected,[9,10,11]),"changed development windows");
  for(const i of selected)for(const t of windows[i].steps)goalAt(b,t);
  return selected;
}
export function sourceEvidence(b:Book){
  const {m}=b,goal=actualGoal(b).goal;
  const rows=[];
  for(const [index,v] of m.views.slice(0,462).entries()){
    const w=m.work.find(w=>w.id===v.work);
    if(!w||m.revisions.find(r=>r.version===w.revision)?.profile.goal!==goal)continue;
    const r=m.receipts.find(r=>r.work===v.work&&r.kind==="model"&&r.trigger!=="intake"&&r.input&&!r.recallSuppressed);
    if(!r?.input)continue;
    const item=b.source.original<{model:string;messages:{role:string;content:string}[]}>(r.input);
    const packet=item.messages.flatMap(t=>{
      try{const o=JSON.parse(t.content);return o?.goal===goal?[o]:[];}catch{return [];}
    })[0];
    const mode=packet?.liveMode;
    rows.push({i:index+1,matched:!!packet,model:item.model,action:v.action,
      eligible:mode?.eligible??null,authorized:mode?.authorized??null,input:r.input});
  }
  const gem=rows.filter(x=>x.model==="gemini-helium");
  const count=(xs:typeof gem)=>({n:xs.length,wait:xs.filter(x=>x.action==="wait").length,
    propose:xs.filter(x=>x.action==="propose").length,eligible:xs.filter(x=>x.eligible).length,
    explicitlyClosed:xs.filter(x=>x.eligible===false&&x.authorized===false).length});
  return {...count(rows),sameGoal:rows.filter(x=>x.matched).length,gemini:count(gem),
    versions:rows.filter(x=>x.action==="propose").map(x=>x.i),root:proofHash(rows)};
}

export function previousControl(i:number,j:number){
  check([9,10,11].includes(i)&&[0,1,2].includes(j),"outside exposed set");
  const file=path("results.json");
  check(digestFile(file)==="6b7bf50669536d56c0ebc65cc93141e9271160bb915256d210bac2155a2c4d49","baseline changed");
  const meta=(read(file).records as RecordRow[]).find(x=>x.arm==="D2"&&x.id===windows[i].id&&x.at===windows[i].steps[j]);
  check(meta&&meta.attempts.length===1&&meta.attempts[0].error===null,"not a valid paired reference");
  const prefix=key(meta.slot-1),base=prefix+".0",a=meta.attempts[0];
  const reply=read(base+".result").reply;
  check(meta.seal===digestFile(prefix+".seal")&&a.resultFile===digestFile(base+".result")&&
    a.requestFile===digestFile(base+".request")&&read(base+".request").request===meta.input&&
    reply.request===meta.input&&reply.turns===1&&reply.usage.cachedInput===0&&same(a.usage,reply.usage),
    "historical control drift");
  const answer=parse(reply.text,"D2");
  check(proofHash(answer)===meta.output,"changed control result");
  return {meta,answer};
}
function manifest(book:Book){
  const g=actualGoal(book);
  const records=eligible(book).flatMap(i=>windows[i].steps.map((_,j)=>previousControl(i,j).meta));
  check(same(jsonSchema(form),schema("D2")),"form drift");
  return {goalHash:g.hash,firstVisible:g.at,versions:[13,14],onlineToVersion462:sourceEvidence(book),
    originalCosts:rollup(records.flatMap(x=>x.attempts)),originalSlots:records.map(r=>r.slot),
    slots:eligible(book).map(i=>({i,id:windows[i].id,at:windows[i].steps}))};
}
function register(){
  verifyRecovery();
  const {book,b,system}=original();
  check(!system.includes(actualGoal(book).goal),"goal already in system");
  const spec={name,row:"P3.5-06",registered:new Date().toISOString(),base:git("rev-parse","HEAD"),
    route:b.route,system:fixedGuide,files:sourceDigests(files),evidence:manifest(book),
    question:"Does restoring the active owner investment objective change the lead's judgement under the same hypothetical eligibility? Development only, not a promotion comparison or V1. Retain previous controls exactly, never request them again.",
    design:"All three previously seen D2 windows beginning after that objective became effective. Three steps each. Verify historical requests in a separate evaluator. Treatment appends only the active original goal field to the unmodified D2 request. Static guide, cut-specific facts, schema, available lessons, eligibility, six-state measurement and 2048 reserve unchanged. Earlier replies and pending terms are exclusive to their arm. First-step comparison isolates input difference, follow-ups can diverge. Separate dates and sampling noise preclude sole causal attribution. No private content in published files.",
    measure:"Count each valid immediate proposal, advance choice, wait, identified side, review change, invalid or missing record; keep errors. Never reinterpret a watch as an order. No positive criterion, trade quota, net performance, holding, paper or live claim. No replacement for missing choices. Only actual paired results may support descriptive differences.",
    stop:"Nine positions in chronological order. Same transport and clock, no tools or shared history. Single turn, explicit zero cached input, at most two unchanged technical retries. Stop at an unknown request, isolation breach, model, source or permission change. Pause and verify the same route on quota. No business writes, calls to dispatchers, external notices or grants."};
  writeFileSync(path(name+".json"),JSON.stringify(spec,null,2)+"\n",{flag:"wx",flush:true});
}
function describe(value?:Answer){
  return value?{action:value.action,bias:value.bias,idea:value.idea,primary:value.primary,
    advance:value.advance!.instruction,next:value.next.test,terms:proofHash([value.advance,value.proposal])}:null;
}
export async function run(send:boolean){
  const filesNow=new Set(readdirSync(privateRoot));
  check(!send||![...filesNow].some(x=>x.endsWith(".request")&&!filesNow.has(x.replace(/\.request$/,".result"))),"in flight");
  const {start,end,fixed}=openRound(name,"P3.5-06",files,send);
  const {book,b,system}=(send?original():fixedRoute());
  check(same(fixed.evidence,manifest(book))&&same(fixed.route,b.route)&&fixed.system===fixedGuide,"source changed");
  const sessions=new Set<string>(),rows=[];
  let after=start.at;
  for(const i of eligible(book)){
    const before=Date.now(),w=windows[i],policy=context(book,w.steps[0]);
    const lessons=await memory(book,w.steps[0]);
    check(contextDigest(policy,lessons)===read(path("protocol.json")).contexts[i].hash,"control context drift");
    let previous:Answer|undefined,track:Track|undefined;
    let evaluatorPrevious:Answer|undefined,evaluatorTrack:Track|undefined;
    const prepMs=Date.now()-before;
    for(const [j,at] of w.steps.entries()){
      const begin=Date.now(),f=frame(i,j),feedMs=Date.now()-begin;
      const changed=advanceTrack(track,f);
      track=changed.current;
      const treatment={...task("D2",f,policy,lessons,previous,track),goal:goalAt(book,at)};
      const fingerprint=requestDigest(b,system,treatment,jsonSchema(form));
      // The original response is used by the evaluator only after the new input is final.
      const t=Date.now();
      evaluatorTrack=advanceTrack(evaluatorTrack,f).current;
      const {meta,answer}=previousControl(i,j);
      const control=task("D2",f,policy,lessons,evaluatorPrevious,evaluatorTrack);
      const {goal:_,...without}=treatment;
      check(meta.frame===proofHash(f)&&meta.input===requestHash(b,system,control,"D2")&&
        fingerprint!==meta.input&&(j!==0||same(control,without)),"unmatched initial comparison");
      evaluatorTrack=apply(evaluatorTrack,answer,at).current;
      evaluatorPrevious=answer;
      const stem=archive(name+"-"+w.id+"-"+j);
      if(send&&!existsSync(stem+".clock"))append(stem+".clock",{prepMs:j?0:prepMs,feedMs,controlMs:Date.now()-t});
      const clock=read(stem+".clock"),r=await cold(stem,treatment,form,system,b,sessions,send,after);
      const a=r.attempts.at(-1)!;
      check(fingerprint===r.input&&(!r.value||a.turns===1&&a.usage?.cachedInput===0),"changed request");
      const value=r.value?parse(JSON.stringify(r.value),"D2"):undefined;
      const errors=value?diagnostics(value,true):["missing"];
      const newPlan=value?apply(track,value,at):undefined;
      if(newPlan?.error)errors.push(newPlan.error);
      if(value)previous=value;
      if(newPlan)track=newPlan.current;
      const content={id:w.id,j,at,clock,arm:"goal",controlSlot:meta.slot,control:describe(answer),
        frame:meta.frame,original:meta.input,input:fingerprint,attempts:r.attempts,answer:value?proofHash(value):null,
        decision:describe(value),errors,states:[...changed.states,...newPlan?.states??[]]};
      const seal=freeze(stem,content,send);
      check(seal.at>=a.end,"late request");
      rows.push({...content,sealed:seal.at,seal:seal.digest});
      after=seal.at;
      if(send)console.log("sealed",rows.length,r.attempts.length);
    }
  }
  const root=proofHash(rows.map(r=>r.seal));
  if(send)append(end,{at:Date.now(),root,sessions:sessions.size});
  const completed=read(end);
  check(completed.at>=after&&completed.root===root&&completed.sessions===sessions.size,"changed batch");
  return {start,completed,route:b.route,total:summary(rows),rows};
}
if(import.meta.main){
  const mode=process.argv[2];
  if(mode==="--register")register();
  else if(mode==="--send")await run(true);
  else if(mode==="--audit"){
    const result=await run(false),out=path(name+"-results.json");
    if(!existsSync(out))writeFileSync(out,JSON.stringify(result,null,2)+"\n",{flag:"wx",flush:true});
    check(same(read(out),JSON.parse(JSON.stringify(result))),"changed audit");
    console.log(result.completed,result.total);
  }else throw Error("explicit mode required");
}
