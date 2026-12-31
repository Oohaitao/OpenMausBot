// Read-only experiment transport. Importing never sends a request.
import {existsSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
import {isDeepStrictEqual as same} from "node:util";
import {z} from "zod";
import {auditSource} from "../../../server/agency/audit-source.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import type {ProfessionalInferenceInput} from "../../../server/professional-task.ts";
import {nativeTurn,requireProof as check} from "../p3/native.ts";
import {git,sha} from "../p3/register.ts";
import {original} from "./context.ts";
import {archive,path,read} from "./partition.ts";
import {append,classification,digestFile,integrity,verifyRecovery} from "./run.ts";
import {verifyArchive} from "./archive-source.ts";

type Binding=ReturnType<typeof original>["b"];
type Reply=Awaited<ReturnType<typeof nativeTurn>>;
export const jsonSchema=(shape:z.ZodType)=>{
  const {$schema:_,...json}=z.toJSONSchema(shape,{target:"draft-7"});
  return JSON.parse(JSON.stringify(json)) as ProfessionalInferenceInput["responseSchema"];
};

export function requestDigest(b:Binding,system:string,data:unknown,schema:ProfessionalInferenceInput["responseSchema"]){
  return proofHash({model:b.route.model,reasoningEffort:b.route.effort,outputReserveTokens:2048,
    messages:[{role:"system",content:system},{role:"user",content:JSON.stringify({identity:b.identity,task:data})}],
    outputTokenParameter:"max_tokens",responseSchema:schema});
}

export function openRound(name:string,row:string,files:string[],send:boolean){
  check(/^[a-z0-9-]+$/.test(name),"invalid study");
  const file=path(name+".json"),fixed=read(file),digest=digestFile(file);
  const start=archive(name+"-start.json"),end=archive(name+"-completed.json");
  verifyRecovery();
  check(fixed.name===name&&fixed.row===row&&same(Object.keys(fixed.files),files),"changed study");
  if(send){
    check(same(fixed.files,sourceDigests(files)),"changed study sources");
    const commit=git("rev-parse","HEAD");
    check(!existsSync(end)&&!git("status","--porcelain")&&
      git("ls-remote","origin","refs/heads/main").split(/\s/)[0]===commit&&
      git("show",commit+":docs/NORTH_STAR_EXECUTION_PLAN_V3.md").split("\n").find(v=>v.startsWith("| ☐ |"))?.startsWith("| ☐ | "+row+" |"),
      "not published or already complete");
    if(!existsSync(start))append(start,{at:Date.now(),commit,digest});
  }
  const receipt=read(start);
  check(receipt.at>Date.parse(fixed.registered)&&receipt.digest===digest&&
    sha(git("show",receipt.commit+":scripts/audit/p35/"+name+".json")+"\n")===digest,"unregistered study");
  if(!send){
    check(existsSync(end),"cannot read an incomplete study");
    verifyArchive(receipt.commit,fixed.files);
  }
  return {start:receipt,end,fixed};
}
export const sourceDigests=(files:string[])=>Object.fromEntries(files.map(file=>[file,digestFile(path(file))]));

export function settle<T extends z.ZodType>(reply:Reply,b:Binding,shape:T):{error:string|null;value?:z.infer<T>}{
  // Use the original transport checks. Rejected responses are never parsed for decisions.
  if(reply.error||reply.turns!==1||reply.usage?.cachedInput){
    const error=classification(reply,b,"D0");
    check(error,"unclassified attempt");
    return {error};
  }
  integrity(reply,b);
  try{return {error:null,value:shape.parse(JSON.parse(reply.text)) as z.infer<T>};}
  catch{return {error:"invalid_form"};}
}
async function waitForHost(){
  const before=Date.now();
  for(;;){
    const m=auditSource(process.env.OMB_L4_AUDIT_DB!).mandate;
    if(!m.work.some(w=>w.state==="running"&&w.revision===m.revisions.at(-1)?.version))return Date.now()-before;
    await delay(12000);
  }
}
export async function cold<T extends z.ZodType>(key:string,data:unknown,shape:T,system:string,b:Binding,
  used:Set<string>,send:boolean,after:number){
  const schema=jsonSchema(shape),input=requestDigest(b,system,data,schema),attempts=[];
  let last=after;
  for(let n=0;n<=2;n++){
    const stem=key+"."+n,previous=existsSync(stem+".result");
    if(!previous){
      check(send&&!existsSync(stem+".request")&&!existsSync(key+".seal"),"unanswered or frozen slot");
      if(n)await delay(n*15000);
      const wait=await waitForHost(),current=original();
      check(same(current.b.route,b.route)&&system===current.system,"binding drift");
      const reply=await nativeTurn(current.b,system,data,schema,meta=>{
        check(meta.request===input,"request drift");append(stem+".request",meta);
      });
      append(stem+".result",{reply,wait});
    }
    const sent=read(stem+".request");
    const {reply,wait}=read(stem+".result") as {reply:Reply;wait:number};
    check(same(sent.route,b.route)&&sent.request===input&&reply.request===input&&sent.id===reply.id&&
      sent.started===reply.started&&reply.started>=last&&reply.ended>=reply.started&&sha(reply.text)===reply.response,
      "changed or overlapping attempt");
    last=reply.ended;
    if(reply.session){
      check(!used.has(reply.session),"session reused");
      used.add(reply.session);
    }
    const {error,value}=settle(reply,b,shape);
    attempts.push({sent:digestFile(stem+".request"),file:digestFile(stem+".result"),error,wait,
      start:reply.started,end:reply.ended,elapsedMs:last-reply.started,usage:reply.usage,usd:reply.usd,
      turns:reply.turns??null,model:reply.selected??null,actualModel:reply.actualModel??null,
      receipt:reply.receipt??null,response:reply.response,session:reply.session??null});
    if(!error)return {input,attempts,value};
    if(error==="professional_usage_limit"&&!previous){
      console.log("quota pause",n+1,reply.reset??null);throw Error("wait for quota");
    }
    if(!["professional_native_timeout","professional_native_execution_failed","professional_usage_limit",
      "professional_invalid_json","invalid_form","professional_native_no_result","multiple_turns_and_cache",
      "multiple_turns","cached_input"].includes(error))break;
  }
  return {input,attempts,value:undefined};
}
export function freeze(key:string,content:unknown,send:boolean){
  const filename=key+".seal";
  if(!existsSync(filename)&&send)append(filename,{content,at:Date.now()});
  const r=read(filename);
  check(same(r.content,JSON.parse(JSON.stringify(content))),"changed evidence");
  return {digest:digestFile(filename),at:r.at as number};
}
