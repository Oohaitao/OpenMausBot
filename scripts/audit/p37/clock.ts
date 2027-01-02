import {spawn} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {existsSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,repo,read,store,type Setup} from "../p36/site.ts";
import {lock,type Budget} from "../p36/receipt.ts";
import {dialogue,directory,emptySpend,intro,python,pythonEnv,root,setup} from "./entry.ts";
import type {LessonReceipt} from "./memory.ts";

export const trading=intro+`
Choose for yourself what to investigate, when to act and when to wait. Use the latest available evidence and supplement it only where needed. Protect open risk first. liveMode is disabled. In replay.mode projection you alone can sign hypothetical instructions for in-memory arithmetic. No account receives them. Current capital.limits bind on the worst and actual entry, using max_leverage for the estimate. Quote the actual stop risk separately from a hoped-for early exit on new exposure. Fee 0.05% and adverse slippage 0.04% each way. Funding unknown. If both protections touch the same minute assume the worse. Gap protection precedes voluntary exits. Day end is mark to market. Positions and instructions can persist overnight.
For your decision return one compact JSON object. Always include action, thesis (facts, expected edge vs cost), counter (strongest contrary fact), change (observable invalidation or reason to reconsider), claim (short Chinese summary). For relevant retrieved methods add uses:[{ref,use:"adopt"|"adjust"|"reject"|"cite",reason}] with returned ref and effect or boundary. Only add fields listed for your action.
Flat: pass or observe until next patrol. Or wait with information, costOfActing and next. On each routine patrol reassess. next = {at} with a future UTC deadline, optionally also field,op,value directly inside next to wake earlier. Each decision replaces the prior review alert. An alert only asks for review.
Add signed:true for each following action. Flat: submit with plan. Pending: replace with plan or cancel. Held: exit, protect with tighter stop, add with incremental quantity,worst,stop (never widen), or reduce with partial quantity. Pending or held: hold. Use the current integer version for every signed action except submit. submit, replace, hold and protect can also set next. Position changes prompt review.
plan = {side:"long"|"short",quantity,worst,stop,trigger,expires} plus optional take and optional exit time. worst is maximum buy or minimum sell including slippage. Entry before expires, now < expires <= exit if set. trigger = "next_open" or a future one-minute close condition {field,op,value} or {all:[condition,condition,...]} on the same closed minute. field = close|high|low|volume|buy|sell|delta, op = gte|lte. Once triggered, enter at the following open unless cancelled. Direct changes use the next open. Time format YYYY-MM-DDTHH:MM:00Z. Positive BTC quantities and all prices and thresholds are decimal strings respecting instrument steps. Use few words. No trade quota.`;

export type Range={start:number;end:number};
export type Event={at:number;id:string;kind:string;patrol:boolean};
export type Point={now:number;proof:string;initial:string;event:Event|null;
  frame?:Setup["frame"];replay?:Record<string,unknown>;instrument?:Record<string,string>};
export type AgentStep={text:string;receipt:string;consulted:Record<string,string>};
export type Scope={name:string;run:string;lock:string;policy:string;budget:Budget};
export const clock=(worker:"clock_host.py"|"practice_host.py"="clock_host.py")=>{
  const child=spawn(python,[join(root,worker)],{cwd:repo,env:pythonEnv,stdio:["pipe","pipe","pipe"]});
  const done=once(child,"close");
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let stderr="",busy=false;
  child.stderr.on("data",v=>{stderr=(stderr+String(v)).slice(-450);});
  child.stdin.on("error",()=>{});
  async function call(op:string,params:object={}){
    ensure(!busy && child.exitCode===null,"Clock busy or closed");
    busy=true;
    const timer=setTimeout(()=>child.kill(),60000);
    try{
      child.stdin.write(JSON.stringify({op,...params})+"\n");
      const result=await lines.next();
      ensure(!result.done && result.value,stderr.match(/ValueError: ([A-Z0-9_]+)/)?.[1]??"Clock unavailable");
      return JSON.parse(result.value);
    }finally{clearTimeout(timer);busy=false;}
  }
  async function close(){
    child.stdin.end();
    const [code]=await done;
    ensure(code===0,stderr.match(/ValueError: ([A-Z0-9_]+)/)?.[1]??"Clock ended abnormally");
  }
  const key=(p:Point)=>({asOf:p.now,event:p.event?.id});
  return {close,binding:()=>call("binding"),open:(range:Range,resume=false):Promise<Point>=>call("open",{...range,resume}),
    async guard(p:Point){ensure(await call("guard",{asOf:p.now})===p.proof,"State changed");},
    review:(day:number)=>call("review",{day}),
    reviewTool:(day:number,job:object)=>call("reviewTool",{day,job}),
    tool:(p:Point,job:object)=>call("tool",{...key(p),job}),
    answer:(p:Point,data:AgentStep)=>call("answer",{...key(p),...data}),
    finish:(p:Point)=>call("finish",{asOf:p.now})};
};
export type Clock=ReturnType<typeof clock>;
export const dayOf=(t:number)=>Math.floor(t/86400)*86400;
export const tradePacket=(p:Point,correction?:object)=>({guide:trading,packet:{
  stage:"historical_projection",instrument:p.instrument,replay:p.replay,...correction && {correction}}});

export async function step(h:Clock,plan:Scope,p:Point,name:string,round:number,prior:LessonReceipt[],
    packet:typeof tradePacket=tradePacket){
  const {event,frame}=p;
  ensure(event && event.at===p.now && frame && frame.market.asOf===p.now && frame.version===plan.policy,
    "No decision at cutoff");
  const s=setup(frame);
  ensure(lock(s)===plan.lock,"Mandate or account changed");
  const folder=directory(name),file=join(folder,"decision.json");
  if(existsSync(file)){
    const saved=read(file);
    ensure(saved.input===hash(p) && saved.prior===hash(prior) && saved.round===round && saved.run===plan.run,
      "Sealed input conflict");
    const original=read(join(directory(name+"-"+saved.attempt),"call-"+saved.last+".response")).reply;
    ensure(hash(original)===saved.data.receipt && original.text===saved.data.text && !original.error &&
      original.actualModel===s.site.selected.model && original.requestId,"Answer changed");
    const out=await h.answer(p,saved.data);
    ensure(!out.result.error && same(out.result,saved.result),"Cannot reconstruct original");
    return {next:out.point as Point,saved,reused:true};
  }
  const point={day:dayOf(p.now),round,asOf:p.now,policy:frame.version,run:plan.run};
  let correction:object|undefined;
  const spent=emptySpend();
  for(let attempt=0;attempt<5;attempt++){
    const path=directory(name+"-"+attempt);
    const inquiry=dialogue(s,point,prior,{guard:()=>h.guard(p),market:job=>h.tool(p,job)},path,plan.budget,spent);
    const r=await inquiry.run(packet(p,correction));
    await inquiry.guard();
    const data:AgentStep={text:r.text,receipt:r.summary.response,consulted:r.consulted};
    const {result,point:next}=await h.answer(p,data);
    if(result.error){
      ensure(same(p,next) && /^[A-Z0-9_]+$/.test(result.error),"Invalid decision moved time");
      correction={reason:result.error,rejected:r.text,effect:"No state change. Correct this decision at the same cutoff."};
      store(join(path,"rejection.json"),correction);
      continue;
    }
    ensure(result.before===p.proof && result.after===next.proof && result.trigger.id===event.id,"Unlinked answer");
    const saved={input:hash(p),round,run:plan.run,prior:hash(prior),attempt,last:r.steps.length-1,
      spent,steps:r.steps,tools:r.toolsUsed,data,result};
    store(file,saved);
    return {next:next as Point,saved,reused:false};
  }
  throw Error("Five rejected answers at one cutoff");
}
