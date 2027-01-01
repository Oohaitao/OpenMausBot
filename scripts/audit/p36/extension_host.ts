/** Single-clock transport. No business writer or database proxy. One serial worker per independent arm. */
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {once} from "node:events";
import {config,ensure,hash,privateFolder,read,repo,root,send,store,type Setup} from "./site.ts";
import {claim,lock,type Budget} from "./receipt.ts";
import {memoryRequest,type Step} from "./trade_memory.ts";
import {checkOpen} from "./prospective.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";

export type Question=Parameters<typeof memoryRequest>[1];
export function host(index:number){
  const calendar=read(join(root,"extension-calendar.json"));
  ensure(Number.isInteger(index) && index>=0 && index<2 && !calendar.holdoutAuthorized,"Development only");
  const child=spawn("/opt/openmausbot/quant/.venv/bin/python",[join(root,"extension_engine.py")],{
    cwd:repo,env:{...process.env,PYTHONPATH:"quant",PYTHONDONTWRITEBYTECODE:"1"},
    stdio:["pipe","pipe","pipe"]});
  const result=once(child,"close");
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let busy=false,error="";
  child.stderr.on("data",buf=>{error=(error+buf.toString()).slice(-250);});
  child.stdin.on("error",()=>{error="Input pipe closed";});
  async function readLine(stage:string,params:object){
    ensure(!busy && child.exitCode===null,"Clock reader closed or busy");
    busy=true;
    const timer=setTimeout(()=>child.kill(),45000);
    try{
      child.stdin.write(JSON.stringify({index,stage,...params})+"\n");
      const {value,done}=await lines.next();
      const reason=error.match(/ValueError: ([A-Z0-9_]+)/)?.[1];
      ensure(!done && value,reason??"Missing clock response");
      return JSON.parse(value);
    }finally{clearTimeout(timer);busy=false;}
  }
  function bind(frame:Setup["frame"]):Setup{
    const site=config(),n=(frame.market.asOf-frame.market.start)/60;
    ensure(frame.version===calendar.policyVersion && frame.profile.agent===site.identity.botId &&
      (!frame.products.length || same(frame.products,site.saved.tradeList)) &&
      frame.market.start===Date.parse(calendar.development[index])/1000 &&
      Number.isInteger(n) && n>=60 && n<=240 && frame.end===frame.market.start+14400,"Scope drift");
    return {index,n,site,frame,learning:true};
  }
  async function point(chain:Step[],stage:"trade"|"review"="trade"){
    const row=await readLine(stage,{chain});
    if(row.error)return {error:String(row.error)} as const;
    return {s:bind(row.frame),p:row.packet} as const;
  }
  async function recheck(s:Setup){
    const latest=bind(await readLine("frame",{n:s.n}));
    ensure(s.index===index && lock(s)===lock(latest) && same(latest.frame,s.frame),"Account or input changed");
  }
  async function tool(s:Setup,request:object){
    ensure(s.index===index,"Clock mismatch");
    const out=await readLine("tool",{n:s.n,request});
    ensure(out.asOf===s.frame.market.asOf,"Tool clock changed");
    return out;
  }
  async function finish(){
    child.stdin.end();
    const [code]=await result;
    ensure(code===0,"Clock stopped");
  }
  return {index,point,recheck,tool,finish};
}
export type Host=ReturnType<typeof host>;

async function attempt(h:Host,name:string,s:Setup,query:Question,previous:Turn[]|undefined,
  budget:Budget,spent:{calls:number;tokens:number},signal:AbortSignal){
  await h.recheck(s);
  checkOpen(signal);
  const req=memoryRequest(s,query,budget.output,previous);
  const upper=Buffer.byteLength(JSON.stringify(req.body))+2048+budget.output;
  ensure(req.input.outputReserveTokens===budget.output && req.binding.replayGuide &&
    same(req.binding.saved,s.site.saved) && req.binding.profile.style===(s.frame.profile.style??undefined) &&
    same(req.input.tools?.map(x=>x.name),["read_minutes"]),"Request drift");
  ensure(spent.calls<budget.calls && spent.tokens+upper<=budget.tokens,"Budget exhausted");
  const path=join(privateFolder(name),"call-"+spent.calls),started=Date.now(),request=hash(req.body);
  // Exclusive creation also rejects a claimed request with an unknown outcome.
  claim(path+".request",{started,hash:request,lock:lock(s),body:req.body});
  const reply=await send(req.input,s.site.route,budget.timeoutMs);
  const elapsed=Date.now()-started;
  claim(path+".response",{reply,elapsed});
  spent.calls++;
  spent.tokens+=reply.usage?reply.usage.input+reply.usage.output:upper;
  const summary={request,receipt:hash(reply),reportedModel:reply.actualModel,
    ref:reply.requestId?hash(reply.requestId):undefined,usage:reply.usage,costUsd:reply.costUsd??null,
    elapsedMs:elapsed,error:reply.error??null,finish:reply.finishReason,tools:reply.toolCalls?.map(t=>t.name)??[]};
  store(path+".summary",summary);
  await h.recheck(s);
  checkOpen(signal);
  ensure(spent.tokens<=budget.tokens && !reply.error && reply.actualModel===s.site.selected.model &&
    reply.requestId && reply.usage,"Unverified response");
  return {req,reply,summary};
}

export function dialogue(h:Host,name:string,start:Setup,budget:Budget,signal:AbortSignal){
  const spent={calls:0,tokens:0};
  const attempts:Awaited<ReturnType<typeof attempt>>["summary"][]=[],tools:string[]=[];
  let n=start.n;
  async function ask(s:Setup,q:Question){
    checkOpen(signal);
    ensure(h.index===s.index && start.index===s.index && lock(start)===lock(s) && s.n>=n,
      "Cross-window question or clock reversal");
    n=s.n;
    let previous:Turn[]|undefined;
    for(;;){
      const {req,reply,summary}=await attempt(h,name,s,q,previous,budget,spent,signal);
      attempts.push(summary);
      if(!reply.toolCalls?.length){
        ensure(reply.finishReason==="stop" && reply.text.trim(),"Incomplete response");
        return {text:reply.text,summary};
      }
      ensure(reply.toolCalls.length<=4 && new Set(reply.toolCalls.map(c=>c.id)).size===reply.toolCalls.length,
        "Duplicate or excess tool calls");
      previous=[...req.messages,{role:"assistant",content:reply.text,tool_calls:reply.toolCalls.map(
        ({id,name,arguments:args})=>({id,type:"function",function:{name,arguments:args}}))}];
      for(const call of reply.toolCalls){
        checkOpen(signal);
        ensure(call.name==="read_minutes" && call.id,"Unexpected tool");
        const out=await h.tool(s,JSON.parse(call.arguments));
        tools.push(hash([call,out]));
        previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(out)});
      }
    }
  }
  return {ask,spent,evidence:()=>({spent,attempts,tools})};
}
