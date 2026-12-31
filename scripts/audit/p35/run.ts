// Only the dedicated CLI entry point can send an isolated model request. Importing is read-only.
// Private receipts are append-only. Previous choices reconstruct continuity, never business state.
import {existsSync,readFileSync,writeFileSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
import {isDeepStrictEqual as same} from "node:util";
import {auditSource} from "../../../server/agency/audit-source.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {nativeTurn,requireProof as check} from "../p3/native.ts";
import {git,sha} from "../p3/register.ts";
import {archive} from "./partition.ts";
import {path,read,order,windows,plan,type Arm} from "./partition.ts";
import {original,context,contextDigest,frame,lock,memory} from "./context.ts";
import {apply,advanceTrack,parse,task,schema,type Answer,type Track} from "./decision.ts";

export const trial="diagnostic-1";
export const signature="5f12267b9d54800cea878237d06fc1232b55449699d71eb859603831fc8b5018";
export const key=(index:number)=>archive(trial+"-"+String(index+1).padStart(3,"0"));
export function append(file:string,data:unknown){
  writeFileSync(file,JSON.stringify(data)+"\n",{flag:"wx",mode:0o600,flush:true});
}
export const sources=["context.ts","partition.ts","feed.py","friction.json","decision.ts","run.ts",
  "../p3/native.ts","../p3/evidence.ts","../p3/market.py","../../../server/drivers/antigravity-professional.ts",
  "../../../server/agency/reasoning.ts","../../../server/agency/bar-evidence.ts"];
export const hashes=()=>Object.fromEntries(sources.map(p=>[p,sha(readFileSync(path(p)))]));
export const digestFile=(p:string)=>sha(readFileSync(p));
export const permits=(s:string)=>[
  "user_input","agent_response","finish","checkpoint","reasoning","thinking"
].includes(s);
const purchase=archive(trial+"-start.json");
type Identity=ReturnType<typeof original>["b"];
type Reply=Awaited<ReturnType<typeof nativeTurn>>;
export function requestHash(b:Identity,system:string,data:unknown,arm:Arm){
  return proofHash({model:b.route.model,reasoningEffort:b.route.effort,outputReserveTokens:2048,
    messages:[{role:"system",content:system},{role:"user",content:JSON.stringify({identity:b.identity,task:data})}],
    outputTokenParameter:"max_tokens",responseSchema:schema(arm)});
}
function transport(r:Reply,b:Identity){
  check(same(r.route,b.route)&&(!r.selected||r.selected===b.route.model)&&
    (!r.actualModel||r.actualModel===b.route.model)&&r.steps.every(permits)&&
    !["professional_native_tool_or_unknown_step","professional_native_config_mismatch"].includes(r.error??"")&&
    (!r.turns||(Number.isSafeInteger(r.turns)&&r.turns>0))&&
    (!r.usage?.cachedInput||(Number.isSafeInteger(r.usage.cachedInput)&&r.usage.cachedInput>0)),
    "unexpected tool, counter, model, driver or identity");
  if(!r.error)check(r.turns&&r.receipt&&r.session&&r.init&&r.selected===b.route.model&&
    r.usage&&r.usageScope==="provider_reported_request"&&sha(r.text)===r.response,"invalid original receipt");
}
export function integrity(r:Reply,b:Identity){
  transport(r,b);
  check((!r.turns||r.turns===1)&&!r.usage?.cachedInput,"unexpected multiple turns or cache");
}
// A returned ticket with a non-cold or multi-turn answer is evidence of cost only.
// Do not parse it or pass any of its data to a later request.
export function classification(o:Reply,b:Identity,arm:Arm){
  transport(o,b);
  if(o.error)return o.error;
  if(o.turns!==1)return o.usage?.cachedInput?"multiple_turns_and_cache":"multiple_turns";
  if(o.usage?.cachedInput)return "cached_input";
  integrity(o,b);
  try{parse(o.text,arm);return null;}catch{return "invalid_form";}
}

async function idle(){
  const start=Date.now();
  for(;;){
    const m=auditSource(process.env.OMB_L4_AUDIT_DB!).mandate;
    if(!m.work.some(w=>w.state==="running" && w.revision===m.revisions.at(-1)?.version))return Date.now()-start;
    await delay(12000);
  }
}

async function attempt(index:number,arm:Arm,system:string,data:ReturnType<typeof task>,b:Identity){
  const input=requestHash(b,system,data,arm),rows=[];
  for(let n=0;n<=2;n++){
    const stem=key(index)+"."+n;
    const previously=existsSync(stem+".result");
    let reply:Reply,wait=0;
    if(previously){
      const saved=read(stem+".result");
      reply=saved.reply;
      wait=saved.wait;
    }else{
      check(!existsSync(stem+".request"),"unanswered request: stop and retain ticket");
      wait=await idle();
      if(n>0)await delay(n*15000);
      const current=original();
      check(same(current.b.route,b.route)&&system===current.system,"binding drift");
      reply=await nativeTurn(current.b,system,data,schema(arm),meta=>{
        check(meta.request===input,"malformed request");
        append(stem+".request",meta);
      });
      append(stem+".result",{reply,wait});
    }
    const sent=read(stem+".request");
    check(reply.request===input&&sent.id===reply.id&&sent.started===reply.started&&sent.request===input&&
       same(sent.route,b.route),"attempt changed");
    const error=classification(reply,b,arm);
    rows.push({file:digestFile(stem+".result"),wait,error});
    if(!error)return {input,rows,answer:parse(reply.text,arm)};
    // Never discard a failed or incomplete usage record. Rate limits are a pause, not a different route.
    if(error==="professional_usage_limit"&&!previously){
      console.log("quota pause",index+1,n+1,reply.reset??null);
      throw Error("Wait for the configured route");
    }
    if(!["professional_native_timeout","professional_native_execution_failed","professional_usage_limit",
      "professional_invalid_json","invalid_form","professional_native_no_result","multiple_turns_and_cache",
      "multiple_turns","cached_input"].includes(error))break;
  }
  return {input,rows,answer:undefined};
}

function published(){
  const commit=git("rev-parse","HEAD");
  check(!git("status","--porcelain") && git("ls-remote","origin","refs/heads/main").split(/\s/)[0]===commit &&
    git("show",commit+":docs/NORTH_STAR_EXECUTION_PLAN_V3.md").includes("| ☐ | P3.5-01 |"),"not published or already closed");
  verifyRecovery();
  check(existsSync(purchase),"recovery only");
  const p=read(purchase);
  check(p.partition===signature&&p.protocol===digestFile(path("protocol.json"))&&
    git("show",p.commit+":scripts/audit/p35/protocol.json")===readFileSync(path("protocol.json"),"utf8").trim(),
    "unbound start");
}

export function verifyRecovery(){
  const patch=read(path("recovery.json")),p=read(purchase),protocol=read(path("protocol.json"));
  check(p.commit==="bfed999d2034e6d0cdaf0e6f840d69ef1030fbeb"&&p.commit===patch.base&&
    digestFile(path("partition.json"))===signature&&patch.protocol===p.protocol&&
    digestFile(path("protocol.json"))===p.protocol&&patch.original===protocol.sources["run.ts"]&&
    sha(git("show",p.commit+":scripts/audit/p35/run.ts")+"\n")===patch.original&&
    same(hashes(),{...protocol.sources,"run.ts":patch.replacement})&&
    digestFile(key(0)+".0.request")===patch.firstRequest&&digestFile(key(0)+".0.result")===patch.firstResult,
    "changed split, first ticket or protocol");
}

async function run(){
  published();
  const sessions=new Set<string>();
  for(const [i,w] of windows.entries()){
    const prev:Partial<Record<Arm,Answer>>={};
    let track:Track|undefined;
    const setup=Date.now(),{book,b,system}=original();
    const facts=context(book,w.steps[0]),lessons=await memory(book,w.steps[0]);
    const contextMs=Date.now()-setup;
    check(contextDigest(facts,lessons)===read(path("protocol.json")).contexts[i].hash,"selection drift");
    for(const [j,cutoff] of w.steps.entries()){
      const start=Date.now(),f=frame(i,j),feedMs=Date.now()-start;
      track=advanceTrack(track,f).current;
      // No next frame is constructed before all three outputs have been frozen and hashed.
      for(const [k,arm] of order(i,j).entries()){
        const index=i*9+j*3+k,stem=key(index);
        check(same(plan[index],{id:w.id,at:cutoff,arm})&&same(lock.route,b.route),"order or route");
        const started=Date.now();
        const data=task(arm,f,facts,lessons,prev[arm],arm==="D2"?track:undefined);
        const {answer,rows,input}=await attempt(index,arm,system,data,b);
        const seal={index,id:w.id,arm,cutoff,input,rows,frameDigest:proofHash(f),output:answer?proofHash(answer):null};
        for(const n of rows.keys()){
          const {reply}=read(stem+"."+n+".result");
          if(reply.session){
            check(!sessions.has(reply.session),"repeated session");
            sessions.add(reply.session);
          }
        }
        if(existsSync(stem+".seal")){
          check(same(read(stem+".seal").seal,seal),"changed sealed response");
        }else{
          append(stem+".seal",{seal,started,ended:Date.now(),sharedContextMs:j===0&&k===0?contextMs:0,
            sharedFrameMs:k===0?feedMs:0});
          console.log(index+1,"of",plan.length,w.id,arm,"at",j,"sealed",rows.length,rows.at(-1)?.error??"ok");
        }
        if(answer){
          prev[arm]=answer;
          if(arm==="D2")track=apply(track,answer,cutoff).current;
        }
      }
    }
  }
  const sealed=plan.map((_,i)=>digestFile(key(i)+".seal"));
  append(archive(trial+"-completed.json"),{at:Date.now(),root:proofHash(sealed),sessions:sessions.size});
  console.log("frozen",sealed.length,sessions.size);
}

if(import.meta.main){
  check(process.argv[2]==="--registered-development" && !existsSync(archive(trial+"-completed.json")),
    "no unregistered or duplicate calls");
  await run();
}
