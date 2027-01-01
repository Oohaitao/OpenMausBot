import {join} from "node:path";
import {existsSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {frame,ensure,hash,prepare,read,replayRules,root,setup,sha,store,type Setup} from "./site.ts";
import {invoke,lock,recheck} from "./receipt.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";

const name="preferences-1";
const guide=replayRules+`
Review the visible market independently under the owner's objective and current style. Do not take action. Give your evidence-based assessment, strongest counterevidence and a testable next condition. Return {thesis,counter,next,claim} with nonempty strings.`;
const budget={calls:3,tokens:96000,output:4000,timeoutMs:180000};
const path=join(root,name+".json");
function protocol(s:Setup){
  const r=prepare(s,{guide,output:budget.output});
  const files=["site.ts","frame.py","receipt.ts","preference_run.ts","preferences.ts","preference-matrix.json",
    "replay.py","quality.json","../../../server/agency/packet.ts","../../../server/agency/judgment-request.ts",
    "../../../server/drivers/openai-professional.ts","../../../shared/agency.ts"];
  return {name,row:"P3.6-03",route:s.site.route,lock:lock(s),style:r.style,policyVersion:s.frame.version,
    window:s.frame.market.start,cutoff:s.frame.market.asOf,method:"Single read-only lead judgment. No competing arms or method changes.",
    sources:["market_klines_1m","market_flow_1m"],tools:r.input.tools?.map(t=>t.name),budget,
    handling:"Only continue requested tools, up to four per response. No retries or replacements. Stop on errors, missing usage, boundary violation or exhaustion. Never resend uncertain transport.",
    initial:hash(r.body),files:Object.fromEntries(files.map(file=>[file,sha(join(root,file))]))};
}
async function run(){
  const s=setup(0,60),plan=protocol(s);
  if(process.argv[2]==="--register"){
    ensure(!existsSync(path),"Already registered");
    store(path,{registered:new Date().toISOString(),plan});
    console.log("Registered",plan.route.model,plan.style,plan.initial);
    return;
  }
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration required");
  const spend={calls:0,tokens:0},requests=[],outputs=[];
  let messages:Turn[]|undefined,terminal:string|undefined;
  let failure:string|undefined;
  for(let i=0;i<budget.calls;i++){
    const r=prepare(s,{guide,previous:messages,output:budget.output});
    const {reply,summary}=await invoke(name,"turn-"+i,s,r,budget,spend);
    requests.push(summary);
    if(reply.error || !reply.usage || !reply.requestId || reply.actualModel!==plan.route.model){
      failure=reply.error??"UNATTESTED";break;
    }
    if(!reply.toolCalls?.length){
      try{
        const result=JSON.parse(reply.text);
        ensure(["thesis","counter","next","claim"].every(k=>typeof result[k]==="string" && result[k].trim())
          && /[\u4e00-\u9fff]/.test(result.claim),"Incomplete judgment");
        terminal=hash(reply.text);
      }catch{failure="UNVERIFIED_CONTENT";}
      break;
    }
    if(reply.toolCalls.length>4 || new Set(reply.toolCalls.map(c=>c.id)).size!==reply.toolCalls.length){
      failure="TOOL_LIMIT_OR_DUPLICATE";break;
    }
    messages=[...r.messages,{role:"assistant",content:reply.text,tool_calls:reply.toolCalls.map(
      ({id,name,arguments:args})=>({id,type:"function",function:{name,arguments:args}}))}];
    for(const call of reply.toolCalls){
      ensure(call.name==="read_minutes" && call.id,"Forbidden source");
      const result=frame(0,60,JSON.parse(call.arguments));
      outputs.push(hash(result));
      messages.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(result)});
    }
  }
  recheck(s);
  const evidence={row:plan.row,registration:sha(path),requests,outputs,spend,terminal,failure:failure??(terminal?null:"BUDGET")};
  store(join(root,name+"-result.json"),evidence);
  console.log(JSON.stringify(evidence));
  ensure(terminal,"No verified judgment");
}
await run();
