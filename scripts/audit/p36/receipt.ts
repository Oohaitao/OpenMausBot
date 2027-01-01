/** Local, append-only evidence for a registered replay request. Never book usage to the live mandate. */
import {closeSync,fsyncSync,openSync,writeFileSync,existsSync} from "node:fs";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,privateFolder,read,send,setup,store,type Setup,prepare} from "./site.ts";
import {verifyJudgment} from "../../../server/agency/judgment-request.ts";
import {professionalBody} from "../../../server/drivers/openai-professional.ts";
import type {ProfessionalInferenceResult} from "../../../server/professional-task.ts";

export type Budget={calls:number;tokens:number;output:number;timeoutMs:number};
export type Spend={calls:number;tokens:number};
export const lock=(s:Setup)=>hash([s.site.route,s.frame.profile,s.frame.revision,s.frame.products,
  s.frame.interval,s.frame.version,s.frame.risk,s.frame.state]);
export function recheck(s:Setup){
  const next=setup(s.index,s.n,s.learning);
  ensure(lock(next)===lock(s) && same(next.frame.market,s.frame.market),"Scope or input changed");
}
export function claim(file:string,data:unknown){
  const fd=openSync(file,"wx",0o600);
  try{writeFileSync(fd,JSON.stringify(data));fsyncSync(fd);}finally{closeSync(fd);}
}
export async function invoke(name:string,key:string,s:Setup,r:ReturnType<typeof prepare>,budget:Budget,spent:Spend){
  ensure(/^[a-z0-9-]+$/.test(key),"Bad attempt key");
  const dir=privateFolder(name),path=join(dir,key);
  verifyJudgment(r.input,r.binding);
  ensure(same(r.body,JSON.parse(JSON.stringify(professionalBody(r.input,{})))) &&
    r.input.outputReserveTokens===budget.output && r.binding.replayGuide && r.binding.profile.style===(s.frame.profile.style??undefined)
    && same(r.binding.saved,s.site.saved),"Request drift");
  const inputHash=hash(r.body);
  const upper=Buffer.byteLength(JSON.stringify(r.body))+2048+budget.output;
  ensure(spent.calls<budget.calls && spent.tokens+upper<=budget.tokens,"Budget exhausted");
  let reply:ProfessionalInferenceResult,elapsed:number;
  if(existsSync(path+".response")){
    const prior=read(path+".request");
    ensure(prior.hash===inputHash && prior.lock===lock(s) && same(prior.body,r.body),"Attempt conflict");
    ({reply,elapsed}=read(path+".response"));
  }else{
    ensure(!existsSync(path+".request"),"Uncertain outcome, no resubmission");
    recheck(s);
    const started=Date.now();
    claim(path+".request",{started,hash:inputHash,lock:lock(s),body:r.body});
    reply=await send(r.input,s.site.route,budget.timeoutMs);
    elapsed=Date.now()-started;
    claim(path+".response",{reply,elapsed});
    recheck(s);
  }
  spent.calls++;
  spent.tokens+=reply.usage?reply.usage.input+reply.usage.output:upper;
  const summary={request:inputHash,receipt:hash(reply),reportedModel:reply.actualModel,
    ref:reply.requestId?hash(reply.requestId):undefined,usage:reply.usage,costUsd:reply.costUsd??null,elapsedMs:elapsed,
    error:reply.error??null,finish:reply.finishReason,tools:reply.toolCalls?.map(t=>t.name)??[]};
  store(path+".summary",summary);
  ensure(spent.tokens<=budget.tokens,"Reported budget exceeded");
  return {reply,summary};
}
