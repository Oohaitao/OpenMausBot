// Keep the locked earlier transport sources intact. Use only the pre-page-change binding.
import {existsSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
import {isDeepStrictEqual as same} from "node:util";
import {auditSource} from "../../../server/agency/audit-source.ts";
import {nativeTurn,requireProof as check} from "../p3/native.ts";
import {sha} from "../p3/register.ts";
import {jsonSchema,requestDigest,settle} from "./blind-attempt.ts";
import {fixedRoute} from "./fixed-route.ts";
import {form} from "./prospect.ts";
import {read} from "./partition.ts";
import {append,digestFile} from "./run.ts";

type Binding=ReturnType<typeof fixedRoute>;
type Reply=Awaited<ReturnType<typeof nativeTurn>>;
const retryable=new Set(["professional_native_timeout","professional_native_execution_failed",
  "professional_usage_limit","professional_invalid_json","invalid_form","professional_native_no_result",
  "multiple_turns_and_cache","multiple_turns","cached_input"]);
export function accept(r:Reply,b:Binding["b"]){
  if(!r.error&&r.turns===1)check(r.usage?.cachedInput!=null,"missing cache counter");
  const v=settle(r,b,form);
  if(!v.error)check(r.turns===1&&r.usage?.cachedInput===0,"missing zero-cache proof");
  return v;
}
async function idle(){
  const start=Date.now();
  for(;;){
    const m=auditSource(process.env.OMB_L4_AUDIT_DB!).mandate;
    if(!m.work.some(w=>w.state==="running"&&w.revision===m.revisions.at(-1)?.version))return Date.now()-start;
    await delay(12000);
  }
}

export async function receive(key:string,data:unknown,{b,system}:Binding,used:Set<string>,send:boolean,after:number){
  const schema=jsonSchema(form),input=requestDigest(b,system,data,schema),attempts=[];
  for(let n=0;n<=2;n++){
    const stem=key+"."+n,saved=existsSync(stem+".result");
    if(!saved){
      check(send&&!existsSync(stem+".request")&&!existsSync(key+".seal"),"unknown request or sealed decision");
      if(n)await delay(15000*n);
      const wait=await idle(),current=fixedRoute();
      check(same(current.b.route,b.route)&&current.system===system,"route changed");
      const reply=await nativeTurn(current.b,system,data,schema,meta=>{
        check(meta.request===input,"request mismatch");
        append(stem+".request",meta);
      });
      append(stem+".result",{reply,wait});
    }
    const sent=read(stem+".request"),{reply,wait}=read(stem+".result") as {reply:Reply;wait:number};
    check(same(sent.route,b.route)&&sent.request===input&&reply.request===input&&sent.id===reply.id&&
      sent.started===reply.started&&reply.started>=after&&reply.ended>=reply.started&&sha(reply.text)===reply.response,
      "wrong or overlapping reply");
    after=reply.ended;
    if(reply.session){
      check(!used.has(reply.session),"session reused");
      used.add(reply.session);
    }
    const {error,value}=accept(reply,b);
    attempts.push({sent:digestFile(stem+".request"),file:digestFile(stem+".result"),error,wait,
      start:reply.started,end:reply.ended,elapsedMs:reply.ended-reply.started,usage:reply.usage,usd:reply.usd,
      turns:reply.turns??null,model:reply.selected??null,actualModel:reply.actualModel??null,
      receipt:reply.receipt??null,response:reply.response,session:reply.session??null});
    if(value)return {input,attempts,value};
    if(error==="professional_usage_limit"&&!saved){
      console.log("quota pause",n+1,reply.reset??null);throw Error("wait for same route");
    }
    if(!error||!retryable.has(error))break;
  }
  return {input,attempts,value:undefined};
}
