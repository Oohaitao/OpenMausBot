/** Read-only verification. Rebuild every wire request including its tool continuations.
 * Never use dialogue() here: a missing file must fail rather than send a request. */
import {existsSync,readdirSync} from "node:fs";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,read,type Setup} from "../p36/site.ts";
import {lock,type Budget} from "../p36/receipt.ts";
import type {ProfessionalInferenceResult} from "../../../server/professional-task.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";
import type {Job} from "../../../server/agency/reasoning.ts";
import {allowedTools,checkedJob,deniedResult,directory,emptySpend,makeRequest,setup,type Prompt} from "./entry.ts";
import {retrieval,type LessonReceipt} from "./memory.ts";
import {dayOf,tradePacket,type Point,type Clock,type Scope} from "./clock.ts";

export const audit=()=>({spent:emptySpend(),providers:new Set<string>(),requests:[] as string[],
  tools:[] as string[],errors:[] as string[],repeated:0});
export type Audit=ReturnType<typeof audit>;

export async function verifyTurn(path:string,s:Setup,q:Prompt,budget:Budget,scope:{day:number;round:number;
    run:string;policy:string;asOf:number},prior:LessonReceipt[],get:(job:Job)=>Promise<unknown>,a:Audit){
  const start=read(join(path,"start.json"));
  ensure(same(start.point,scope) && start.lock===lock(s) && start.prior===hash(prior) &&
    start.at<=Date.now() && prior.every(r=>r.confirmedAt<=start.at),"Changed session");
  const memory=retrieval(scope,prior,start.at);
  const files=readdirSync(path),count=files.filter(f=>f.endsWith(".request")).length;
  ensure(count>0 && files.filter(f=>f.endsWith(".response")).length===count &&
    files.filter(f=>f.endsWith(".summary")).length===count,"Incomplete session");
  let previous:Turn[]|undefined,earliest=start.at,toolCount=0;
  const summaries=[],tools=[];
  const queries=new Set<string>();
  for(let n=0;n<count;n++){
    const file=join(path,"call-"+n);
    const r=makeRequest(s,q,budget,previous);
    const req=read(file+".request"),receipt=read(file+".response"),step=read(file+".summary");
    const reply:ProfessionalInferenceResult=receipt.reply;
    ensure(same(req.body,r.body) && req.request===hash(r.body) && step.request===req.request &&
      req.lock===start.lock && req.started>=earliest && receipt.received>=req.started &&
      receipt.received-req.started===receipt.elapsed && receipt.elapsed===step.elapsed &&
      receipt.received===step.received && hash(reply)===step.response && !reply.error && !step.error &&
      reply.actualModel===step.model && step.model===s.site.selected.model && reply.requestId &&
      step.provider===hash(reply.requestId) && !a.providers.has(step.provider) && reply.usage &&
      same(reply.usage,step.usage) && (reply.costUsd??null)===step.amount &&
      same(step.tools,reply.toolCalls?.map(t=>t.name)??[]),"Original provider receipt mismatch");
    earliest=receipt.received;
    a.providers.add(step.provider);
    summaries.push(step);
    a.requests.push(req.request);
    a.spent.calls++;
    a.spent.elapsedMs+=step.elapsed;
    a.spent.tokens+=reply.usage.input+reply.usage.output;
    a.spent.amount=a.spent.amount===null || step.amount===null?null:a.spent.amount+step.amount;
    if(!reply.toolCalls?.length){
      ensure(n===count-1 && reply.finishReason==="stop" && reply.text.trim() &&
        files.filter(f=>f.includes("-tool-")).length===toolCount,"Missing final answer or extra evidence");
      await memory.verify();
      return {data:{text:reply.text,receipt:step.response,consulted:Object.fromEntries(memory.consulted)},tools,summaries};
    }
    previous=[...r.messages,{role:"assistant",content:reply.text,tool_calls:reply.toolCalls.map(
      ({id,name,arguments:args})=>({id,type:"function",function:{name,arguments:args}}))}];
    for(const [j,call] of reply.toolCalls.entries()){
      const raw=read(file+"-tool-"+j+".json");
      const job=checkedJob(call,q.tools??allowedTools);
      const actual=job.kind==="denied"?deniedResult(job.reason):job.kind==="memory_search"?await memory.search(job.query):
        job.kind==="memory_read"?await memory.open(job.ref):await get(job);
      ensure(call.id && raw.cutoff===scope.asOf && same(job,raw.job) && same(raw.result,actual),
        "Tool evidence changed");
      if(queries.has(hash(job)))a.repeated++;
      if(job.kind==="denied")a.errors.push(job.reason);
      queries.add(hash(job));
      tools.push(job.kind);a.tools.push(job.kind);
      a.spent.tools++;toolCount++;
      previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(raw.result)});
    }
  }
  throw Error("Tool call without a final answer");
}

export async function verifyStep(h:Clock,plan:Scope,p:Point,name:string,round:number,prior:LessonReceipt[],a:Audit,
    packet:typeof tradePacket=tradePacket){
  const saved=read(join(directory(name),"decision.json"));
  const s=setup(p.frame);
  ensure(p.event && p.now===p.event.at && p.now===s.frame.market.asOf && lock(s)===plan.lock &&
    saved.input===hash(p) && saved.prior===hash(prior) && saved.round===round && saved.run===plan.run &&
    saved.attempt>=0 && saved.attempt<5,"Incorrect event");
  const origin={...a.spent};
  let correction:object|undefined;
  const point={day:dayOf(p.now),asOf:p.now,round,policy:plan.policy,run:plan.run};
  for(let k=0;k<=saved.attempt;k++){
    const path=directory(name+"-"+k);
    const {data,tools,summaries}=await verifyTurn(path,s,packet(p,correction),plan.budget,
      point,prior,job=>h.tool(p,job),a);
    const out=await h.answer(p,data);
    if(k<saved.attempt){
      const rejection=read(join(path,"rejection.json"));
      ensure(out.result.error && same(out.point,p) && rejection.reason===out.result.error &&
        rejection.rejected===data.text,"Invalid rejection");
      correction=rejection;
      a.errors.push(rejection.reason);
      continue;
    }
    ensure(!existsSync(join(path,"rejection.json")) && !out.result.error && same(saved.result,out.result) &&
      same(data,saved.data) && same(tools,saved.tools) && same(summaries,saved.steps) &&
      saved.last===summaries.length-1 && saved.spent.calls===a.spent.calls-origin.calls &&
      saved.spent.tokens===a.spent.tokens-origin.tokens && saved.spent.tools===a.spent.tools-origin.tools &&
      saved.spent.elapsedMs===a.spent.elapsedMs-origin.elapsedMs,"Decision, event or usage changed");
    return {record:out.result,next:out.point as Point};
  }
  throw Error("Missing decision");
}
