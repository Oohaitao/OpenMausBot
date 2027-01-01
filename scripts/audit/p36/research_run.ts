import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,prepare,read,root,sha,setup,store,privateFolder,type Setup} from "./site.ts";
import {invoke,lock,recheck} from "./receipt.ts";
import {closedData,library,tools,type Data} from "./research_tools.ts";
import {budget,context,guide,name,parse,path,protocol,type Stage,type Finding} from "./research_protocol.ts";
import {pairedDefinition,pairedProgram} from "../../../server/agency/paired-research.ts";
import {toolJob} from "../../../server/agency/reasoning.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";

const lib=library(),first=setup(3,60),initial=closedData(first);
const plan=protocol(first,initial,lib);
const attempts:Awaited<ReturnType<typeof invoke>>["summary"][]=[],records:object[]=[],fixes:object[]=[],trace:object[]=[];
const spent={calls:0,tokens:0};
let last=first.frame.market.asOf;
type Study=ReturnType<typeof pairedProgram>;
type Review={answer:Finding;outputs:Study[];receipt:string};
type Start={at:number;action:string;version?:string;program?:string;side?:string};

function requireStage(stage:Stage,a:Finding,outputs:Study[]){
  if(stage==="revision" && a.action==="validate"){
    const rev=a as Extract<Finding,{action:"validate"|"retire";method?:string}>;
    ensure(rev.applies && rev.hypothesis && rev.method && rev.test && rev.counterAt && outputs[0]?.result.examples.some(
      e=>e.at===rev.counterAt),"Name an observed counterAt from the original examples and all method fields");
    ensure(outputs.length===2 && outputs[0].code_hash!==outputs[1].code_hash &&
      outputs[0].result.horizon===outputs[1].result.horizon,"One revised method on the same horizon required");
  }
  ensure(outputs.length===(["comparison","conclusion"].includes(stage) || a.action==="validate"?2:
    stage==="revision" && a.action==="retire"?outputs.length:1) && outputs.length,"Complete the registered research calls");
}
async function review(s:Setup,d:Data,stage:Stage,prior?:object):Promise<Review>{
  ensure(lock(s)===plan.lock && s.frame.market.asOf>=last,"Research clock or scope changed");
  last=s.frame.market.asOf;
  const views=context(d,lib,stage,prior),rule=guide(stage);
  const menu=views.capabilities.skills;
  const outputs:Study[]=[];
  let previous:Turn[]|undefined;
  const selected=stage==="hypothesis" || stage==="revision"?tools:tools.filter(x=>x.name==="skill");
  function correct(error:unknown,receipt:string){
    ensure(!fixes.length,"Repeated research error");
    const issue=error instanceof Error?error.message.slice(0,320):"Invalid method or answer";
    fixes.push({stage,receipt,issue:hash(issue)});
    return {rejected:issue,correct:"Fix only this rejected response at the same cutoff. Do not change a method already run."};
  }
  for(;;){
    const r=prepare(s,{guide:rule,packet:views,tools:selected,output:budget.output,previous});
    const key=stage+"-"+spent.calls;
    const {reply,summary}=await invoke(name,key,s,r,budget,spent);
    attempts.push(summary);
    ensure(reply.requestId && reply.usage && !reply.error && reply.actualModel===s.site.selected.model,"Unconfirmed response");
    const calls=reply.toolCalls??[];
    if(!calls.length){
      ensure(reply.finishReason==="stop" && reply.text.trim(),"Incomplete lead answer");
      let answer:Finding;
      try{
        answer=parse(stage,reply.text);
        requireStage(stage,answer,outputs);
      }catch(e){
        const repair=correct(e,summary.receipt);
        previous=[...r.messages,{role:"assistant",content:reply.text},{role:"user",content:JSON.stringify({delta:true,repair})}];
        continue;
      }
      trace.push({stage,window:s.index+1,n:s.n,asOf:last,input:hash(s.frame.market),receipt:summary.receipt,
        action:answer.action,finding:hash(answer),outputs:outputs.map(x=>x.result_hash)});
      console.log(stage,s.index+1,s.n,answer.action,outputs.map(x=>x.result.events),spent);
      return {answer,outputs,receipt:summary.receipt};
    }
    ensure(calls.length<=2 && new Set(calls.map(x=>x.id)).size===calls.length,"Duplicate tool calls");
    previous=[...r.messages,{role:"assistant",content:reply.text,tool_calls:calls.map(({id,name,arguments:args})=>
      ({id,type:"function",function:{name,arguments:args}}))}];
    for(const call of calls){
      ensure(call.id && selected.some(t=>t.name===call.name),"Unlisted tool");
      const ref=hash([summary.receipt,call]),raw=JSON.parse(call.arguments);
      ensure(!raw.source && !raw.sourceMode && !raw.fromMethod && !raw.refs?.length &&
        (!raw.product || raw.product===d.observation.scope.products[0]),"Out of scope research");
      let result:Study;
      try{
        const job=toolJob(call);
        const adding=stage==="hypothesis" && outputs.length===0 || stage==="revision" && outputs.length===1;
        if(adding){
          ensure(job.kind==="program" && job.code && job.saveAs,"Use program and saveAs for one new method");
          const spec=pairedDefinition(job.code);
          if(stage==="revision")ensure(spec.horizon===outputs[0].result.horizon && lib.entries[0].skill.version!==job.saveAs.version &&
            lib.entries[0].skill.name!==job.saveAs.name,"Use the original horizon and a distinct name and version");
        }else{
          ensure(job.kind==="skill" && menu.some(x=>x.name===job.name && x.version===job.version) &&
            !outputs.some(out=>lib.entries.some(x=>x.skill.name===job.name && x.skill.source===out.code_hash)),
            "Call a listed skill once using its exact name and version");
        }
        result=lib.run(d,call,ref,adding);
      }catch(error){
        const reason=error instanceof Error?error.message:"";
        if(/scope|drift|receipt|source|Unverified|not executable/i.test(reason))throw error;
        const tool=correct(error,summary.receipt);
        previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(tool)});
        continue;
      }
      const usage=lib.entries.map(e=>e.skill.usage);
      ensure(lib.run(d,call,ref,false)===result && same(usage,lib.entries.map(e=>e.skill.usage)),"Duplicate invocation");
      outputs.push(result);
      const matched=lib.entries.find(x=>x.skill.source===result.code_hash)!.skill;
      const evidence={stage,window:s.index+1,n:s.n,tool:call.name,ref,origin:matched.work,input:result.dataset_hash,
        definition:result.code_hash,result:result.result_hash,reply:summary.receipt,at:last,receipt:hash(result),
        events:result.result.events,latest:result.result.latest.side};
      store(join(privateFolder(name),ref+".tool"),{call,result,evidence});
      records.push(evidence);
      previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify({
        name:matched.name,version:matched.version,ref,result:result.result})});
    }
  }
}
function decision(r:Review):Start{
  const skill=lib.entries.find(e=>e.skill.source===r.outputs[0].code_hash)!.skill;
  return {at:r.outputs[0].as_of,action:r.answer.action,side:r.outputs[0].result.latest.side,
    ...(r.answer.action==="monitor"?{version:skill.version,program:skill.source}:{})};
}
function follow(d:Data,decision:Start){
  if(decision.action!=="monitor")return {action:decision.action};
  const skill=lib.entries.find(e=>e.skill.source===decision.program)!.skill;
  const obs=d.observation,inst=obs.instruments[0],bars=inst.data.bars!;
  for(let n=61;n<=bars.length;n++){
    const at=bars[n-1].close_at;
    const view={...obs,as_of:at,fetched_at:at,id:hash([skill.work,at]),scope:{...obs.scope,lookback:n},
      instruments:[{...inst,requested:n,closed:n,data:{bars:bars.slice(0,n)}}]};
    const last=pairedProgram(view,skill.code!,skill.question,skill.inputs,undefined,skill.signature).result.latest;
    if(last.side==="long" || last.side==="short")return {action:"monitor",firstAt:last.at,side:last.side};
  }
  return {action:"monitor",expired:true};
}
const observations:object[]=[];
let status="incomplete",isolation:object|undefined;
function evidence(){
  return {row:plan.row,registration:sha(path),attempts,spent,tools:records,fixes,trace,observations,status,isolation,
    methods:lib.entries.map(({skill:s})=>({source:s.source,work:s.work,method:hash([s.name,s.version,s.params]),status:s.status,
      usage:s.usage,created:s.at}))};
}
async function run(){
  if(process.argv[2]==="--register"){
    store(path,{registered:new Date().toISOString(),plan});console.log("Registered",plan.initial);return;
  }
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  const start=await review(first,initial,"hypothesis");
  const suspend=()=>{lib.entries.at(-1)!.skill.status="suspended";status="retired";};
  if(start.answer.action==="retire"){suspend();return;}
  const end=setup(3,240);
  const rev=await review(end,closedData(end),"revision",start.answer);
  if(rev.answer.action!=="validate"){suspend();return;}
  const finding=rev.answer;
  ensure("method" in finding && finding.method && finding.applies && finding.test && finding.hypothesis,"Unbound revision");
  const frozen={method:finding.method,applies:finding.applies,test:finding.test,hypothesis:finding.hypothesis,
    invalidIf:finding.invalidIf};
  const schema=hash(lib.entries.map(e=>[e.skill.code,e.skill.inputs,e.skill.signature,frozen]));
  let prior:object|undefined;
  for(const index of [4,5]){
    const s=setup(index,60),d=closedData(s);
    isolation=lib.isolation(d);
    const base=await review(s,d,"baseline");
    const next=await review(s,d,"candidate");
    const a=decision(base),b=decision(next);
    const x=setup(index,240),full=closedData(x);
    const checks=[follow(full,a),follow(full,b)];
    const changed=a.action!==b.action || a.action==="monitor" && b.action==="monitor" && !same(checks[0],checks[1]);
    observations.push({window:index+1,schema,decisions:[hash(a),hash(b)],actions:[a.action,b.action],checks,changed});
    const result=await review(x,full,index===4?"comparison":"conclusion",{frozen,prior,checks});
    ensure(schema===hash(lib.entries.map(e=>[e.skill.code,e.skill.inputs,e.skill.signature,frozen])) &&
      result.outputs.length===2 && result.outputs[0].dataset_hash===result.outputs[1].dataset_hash,"Method or input changed");
    if(result.answer.action==="retire"){suspend();return;}
    prior={assessment:result.answer,metrics:result.outputs.map(out=>({method:out.code_hash,events:out.result.events,
      meanNetBps:out.result.meanNetBps,positive:out.result.positive}))};
    if(index===5)status="retained";
  }
}
try{
  await run();
  if(process.argv[2]==="--run"){
    recheck(first);
    store(join(root,name+"-result.json"),evidence());
    console.log("Sealed",status,spent,records.length,fixes.length);
  }
}catch(error){
  if(attempts.length)store(join(root,name+"-failure.json"),evidence());
  throw error;
}
