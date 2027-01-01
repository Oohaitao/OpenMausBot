/** Reconstruct the registered reserve questions up to the driver boundary. Never invoke a model. */
import {readdirSync} from "node:fs";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,frame,hash,local,read,root,setup,sha,store,type Setup,type Options} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {answer} from "./paired_decision.ts";
import {committed,manifest} from "./prospective.ts";
import {memoryGuide,memoryPoint,memoryRequest,reviewInput,tradeInput,type Step} from "./trade_memory.ts";

const published=(name:string)=>{committed(name+".json");return read(join(root,name+".json"));};
const closure=published("paired-2-closed"),plan=published("paired-2").plan;
const amendment=read(join(local,"formation-2","review.json")).choice.lesson;
ensure(!closure.holdoutAuthorized && closure.stop==="NO_RETAINED_REVISION" &&
  hash(amendment)===closure.revision && closure.revision===plan.version,"Unverified source");
type Attempt={receipt:string;request:string};
type Call={id:string;name:string;arguments:string};
const checked:string[][]=[];
let tools=0,withTrades=0,continuations=0;
const evidence:object[]=[];

function stream(name:string,attempts:Attempt[]){
  const dir=join(local,name);
  const rows=readdirSync(dir).filter(f=>f.endsWith(".request")).map(f=>{
    const file=join(dir,f.slice(0,-8));
    return {req:read(file+".request"),reply:read(file+".response").reply};
  }).sort((a,b)=>a.req.started-b.req.started);
  ensure(rows.length===attempts.length,"Receipt count");
  let cursor=0;
  function replay(s:Setup,input:Parameters<typeof memoryRequest>[1],receipt:string){
    let previous:Options["previous"];
    for(;;){
      const {request,receipt:expected}=attempts[cursor];
      const {req,reply}=rows[cursor++];
      ensure(req.lock===plan.lock && req.lock===lock(s) && hash(req.body)===req.hash &&
        req.hash===request && hash(reply)===expected && !reply.error,"Receipt drift");
      const next=memoryRequest(s,input,req.body.max_completion_tokens,previous);
      const copy=structuredClone(next.body);
      const packet=JSON.parse(copy.messages[1].content);
      let count=0;
      for(const key of ["replay","record","original","revised"]){
        if(packet[key]){
          count+=packet[key].closedTrades.length;
          delete packet[key].closedTrades;
        }
      }
      copy.messages[0].content=copy.messages[0].content.replace(memoryGuide,"");
      copy.messages[1].content=JSON.stringify(packet);
      ensure(same(req.body,copy),"Unexpected change outside guide and trade facts");
      checked.push([request,hash(next.body)]);
      if(count)withTrades++;
      if(previous)continuations++;
      if(!reply.toolCalls?.length){
        ensure(expected===receipt && reply.finishReason==="stop","Wrong decision");
        return reply.text as string;
      }
      previous=[...next.messages,{role:"assistant",content:reply.text,tool_calls:reply.toolCalls.map(
        ({id,name,arguments:args}:Call)=>({id,type:"function",function:{name,arguments:args}}))}];
      for(const call of reply.toolCalls as Call[]){
        ensure(call.name==="read_minutes","Unexpected tool");
        const data=frame(s.index,s.n,JSON.parse(call.arguments),true);
        ensure(data.asOf===s.frame.market.asOf,"Tool clock drift");
        previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(data)});
        tools++;
      }
    }
  }
  return {replay,done:()=>ensure(cursor===rows.length,"Unconsumed receipt")};
}

function walk(index:number,name:string,result:ReturnType<typeof read>,arm?:"v0"|"v2"){
  const data=arm?result[arm]:result;
  const folder=arm?name+"-"+arm:name;
  const refs=arm?stream(folder+"-ref",data.references.attempts):undefined;
  const final=stream(folder,data.attempts);
  const chain:Step[]=[];
  let p=memoryPoint(index,chain);
  for(const row of data.trading.trace){
    const s=setup(index,p.n,true);
    ensure(p.id && s.frame.version===closure.policyVersion && row.n===p.n && lock(s)===plan.lock,"Input scope");
    const ref=refs?.replay(s,tradeInput(s,p,{kind:"reference"}),data.links[chain.length].reference);
    const q=tradeInput(s,p,ref?{kind:"final",reference:answer(ref),amendment:arm==="v2"?amendment:undefined}
      :{kind:"formation"});
    const text=final.replay(s,q,row.receipt);
    chain.push({id:p.id,at:p.summary.at,receipt:row.receipt,text});
    p=memoryPoint(index,chain);
    ensure(p.summary.proof===row.proof && p.summary.decisions===chain.length,"Changed path");
  }
  ensure(!p.id && !p.summary.active && data.trading.proof===p.summary.proof,"Unsettled path");
  const record=memoryPoint(index,chain,"review");
  const {closedTrades,...before}=record;
  ensure(hash(before)===data.trading.reviewDigest && same(closedTrades,p.replay.closedTrades),"Review drift");
  if(!arm){
    const end=setup(index,240,true);
    final.replay(end,reviewInput(end,{kind:"review",record}),data.review.receipt);
    recheck(end);
  }
  refs?.done();
  final.done();
  evidence.push({path:folder,decisions:chain.length,closed:closedTrades.length,proof:hash(closedTrades)});
  console.log("Rebuilt",folder,chain.length,closedTrades.length);
  return record;
}

walk(1,"formation-2",published("formation-2-result"));
for(const index of [2,5]){
  const name="paired-2-"+(index+1),paths=published(name+"-paths"),result=published(name+"-result");
  const original=walk(index,name,paths,"v0"),revised=walk(index,name,paths,"v2");
  const file=join(local,name+"-session","analysis.json");
  ensure(sha(file)===published(name+"-check").analysis,"Unverified review");
  const end=setup(index,240,true);
  const judge=stream(name+"-judge",result.review.attempts);
  judge.replay(end,reviewInput(end,{kind:"comparison",amendment,original,revised,analysis:read(file)}),result.receipt);
  judge.done();
  recheck(end);
}
ensure(checked.length===closure.costOfReserve.calls && tools===closure.costOfReserve.tools,"Incomplete preflight");
store(join(root,"memory-requests.json"),{row:"P3.6-10",scope:"Existing development requests only. No new answers.",
  policyVersion:closure.policyVersion,source:sha(join(root,"paired-2-closed.json")),guide:hash(memoryGuide),
  files:manifest(["trade_memory.ts","trade_memory.py","memory_preflight.ts"]),evidence,
  questions:checked.length-continuations,continuations,tools,requests:checked.length,withTrades,
  beforeAndAfter:hash(checked),newCalls:0,holdoutAuthorized:false});
console.log("Matched all sealed request bodies outside trade facts and guidance",checked.length,tools);
