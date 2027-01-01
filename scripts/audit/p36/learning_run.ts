/** Development session only. Starts a fresh conversation per decision and discloses
 * the review packet only after a complete, flat, independently re-playable path. */
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {dialog} from "./dialog.ts";
import {ensure,hash,prepare,read,repo,root,setup,sha,store,privateFolder} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {tradingGuide,tradingPacket,parseReview,reviewGuide} from "./learning_protocol.ts";

type Step={id:string;at:number;receipt:string;text:string};
type Point={id:string|null;n:number;rules:object;replay:{mode:string;event:string;previous:{action:string}[]};
  summary:{at:number;active:boolean;decisions:number;proof:string}};
const python="/opt/openmausbot/quant/.venv/bin/python";
const budget={calls:36,tokens:500000,output:4400,timeoutMs:180000};
const scope=read(join(root,"learning-scope.json"));
export function point(index:number,chain:Step[],stage:"trade"|"review"="trade"){
  return JSON.parse(execFileSync(python,[join(root,"learning.py")],{cwd:repo,timeout:30000,
    env:{...process.env,PYTHONPATH:"quant",PYTHONDONTWRITEBYTECODE:"1"},stdio:["pipe","pipe","pipe"],
    encoding:"utf8",input:JSON.stringify({stage,index,chain})}));
}
export const inputs=["learning-scope.json","learning_run.ts","learning_protocol.ts","projection_guide.ts","learning.py",
  "site.ts","frame.py","receipt.ts","dialog.ts","plans.py","decision.py","replay.py","guard.py","quality.py","quality.json",
  "contract.json","../../../quant/investment/replay_risk.py","../../../quant/investment/risk.py",
  "../../../quant/services/trading_risk_policy.py","../../../shared/account-risk.ts","../../../shared/agency.ts",
  "../../../server/agency/judgment-request.ts","../../../server/agency/account-risk.ts","../../../server/agency/packet.ts",
  "../../../server/drivers/openai-professional.ts"];
export const files=()=>Object.fromEntries(inputs.map(f=>[f,sha(join(root,f))]));
export function startTrade(index:number){
  const s=setup(index,60,true),p:Point=point(index,[]);
  ensure(s.frame.version===scope.policyVersion && s.frame.market.start===Date.parse(scope.development[index])/1000 &&
    p.n===60 && p.summary.at===s.frame.market.asOf && !p.summary.active && !scope.holdoutAuthorized,"Scope drift");
  return {s,p};
}
type Stream=ReturnType<typeof dialog>;
export async function trade(index:number,start:ReturnType<typeof startTrade>,d:Stream,key:string,amendment?:object){
  const chain:Step[]=[],trace:object[]=[];
  let p=start.p,fix:string|undefined;
  while(p.id){
    const s=p.n===60?start.s:setup(index,p.n,true);
    ensure(lock(start.s)===lock(s) && p.summary.at===s.frame.market.asOf,"Input changed");
    let correction:object|undefined;
    for(;;){
      const packet={...tradingPacket(p.replay,p.rules,correction),amendment};
      const {text,summary}=await d.ask(s,key+"-"+chain.length,tradingGuide,packet);
      const step:Step={id:p.id,at:p.summary.at,text,receipt:summary.receipt};
      const next=point(index,[...chain,step]);
      if(next.error){
        ensure(!fix,"Repeated rejection");
        fix=summary.receipt;
        correction={error:next.error,rejected:text,instruction:"Correct the rejected object at this cutoff. No change was applied."};
        continue;
      }
      ensure(next.summary.decisions===chain.length+1,"Missing decision");
      const action=next.replay.previous.at(-1).action;
      trace.push({n:p.n,event:p.replay.event,action,request:summary.request,receipt:step.receipt,proof:next.summary.proof});
      console.log(key,p.n,action,d.spent);
      chain.push(step);
      p=next;
      break;
    }
  }
  ensure(!p.summary.active && same(point(index,chain),p),"Unsettled or unstable result");
  const review=point(index,chain,"review");
  ensure(review.proof===p.summary.proof && review.cutoff===start.s.frame.end,"Incomplete review");
  return {chain,review,evidence:{trace,fix,proof:p.summary.proof,reviewDigest:hash(review)}};
}
async function main(){
  const index=0,name="learning-1",path=join(root,name+".json");
  const start=startTrade(index),{s,p}=start;
  const plan={row:"P3.6-10",name,route:s.site.route,policyVersion:s.frame.version,lock:lock(s),window:s.frame.market.start,
    initial:hash(prepare(s,{guide:tradingGuide,packet:tradingPacket(p.replay,p.rules),output:budget.output}).body),
    development:"Window 1 formation only. Reserve 2-3 for distinct development if necessary. Later 4-6 only for separately registered paired verification. Never read independent windows.",
    stages:["development_trade","development_review"],tools:["read_minutes"],budget,
    method:"No prior memory. Closed bars and taker flow only. Lead signs and manages a virtual path after warmup. No trade quota. At window close review sealed actions against cash, costs and observable facts. No invented fills. At most one portable lesson tied to a source decision. No automatic admission.",
    handling:"One trading correction and one review schema correction at unchanged cutoff. Stop on recurrence, unknown outcome, provider failure, drift or budget exhaustion. Preserve failures. Never retry an uncertain call.",
    review:hash(reviewGuide),files:files()};
  if(process.argv[2]==="--register"){store(path,{registered:new Date().toISOString(),plan});return;}
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  const d=dialog(name,s,budget);
  const result:Record<string,unknown>={registration:sha(path),holdoutAuthorized:false};
  try{
    const run=await trade(index,start,d,"formation");
    result.trading=run.evidence;
    const end=setup(index,240,true);
    let correction:object|undefined;
    for(;;){
      const {text,summary}=await d.ask(end,"review",reviewGuide,{stage:"development_review",record:run.review,correction});
      let choice;
      try{choice=parseReview(text,run.chain.length);}
      catch{
        ensure(!correction,"Repeated review error");
        correction={rejected:text,instruction:"Correct only the review format and language. Do not change your verdict."};
        result.reviewCorrection=summary.receipt;
        continue;
      }
      store(join(privateFolder(name),"review.json"),{choice,receipt:summary.receipt});
      result.review={receipt:summary.receipt,version:choice?.version??null,source:choice?.source??null};
      break;
    }
    recheck(s);
    store(join(root,name+"-result.json"),{...result,...d.evidence()});
    console.log("Review sealed",d.spent);
  }catch(error){
    store(join(privateFolder(name),"incomplete.json"),{...result,spent:d.spent});
    throw error;
  }
}
if(import.meta.main)await main();
