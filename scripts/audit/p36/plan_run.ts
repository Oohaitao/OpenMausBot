import {guide} from "./projection_guide.ts";
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,prepare,read,repo,root,setup,sha,store,type Setup} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {dialog} from "./dialog.ts";

type Mode="projection"|"observation";
type Step={id:string;at:number;receipt:string;text:string};
type RecordOfRun={at:number;active:boolean;decisions:number;marks:number;proof:string;
  events:{type:string;at:number;version:number;reason?:string;signedBy:string;digest:string}[];
  checks:{at:number;phase:string;version:number;digest:string}[]};
type Point={id:string|null;n:number;replay:{event:string;previous:{action:string;signed?:boolean}[]};rules:object;summary:RecordOfRun};
const budget={calls:24,tokens:400000,output:4400,timeoutMs:180000};
const maxEvents=16;
const index=Number(process.argv[3]??"0");
ensure(Number.isInteger(index) && index>=0 && index<6,"Development only");
const name="plans-"+(index+1),path=join(root,name+".json");
const modes:Mode[]=index===0?["observation","projection"]:["projection"];

function point(mode:Mode,chain:Step[]):Point|{error:string}{
  return JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",[join(root,"decision.py")],{
    cwd:repo,env:{...process.env,PYTHONDONTWRITEBYTECODE:"1",PYTHONPATH:"quant"},timeout:30000,
    stdio:["pipe","pipe","pipe"],input:JSON.stringify({index,mode,chain}),encoding:"utf8"}));
}
function packet(p:Point,correction?:object){
  return {instrument:p.rules,replay:p.replay,correction};
}
const inputs=["site.ts","frame.py","receipt.ts","dialog.ts","plan_run.ts","plans.py","decision.py","replay.py",
  "guard.py","product_rules.py","contract.json","quality.json","../../../quant/investment/replay_risk.py",
  "../../../quant/investment/risk.py","../../../shared/agency.ts","../../../server/agency/ledger.ts",
  "../../../server/agency/account-risk.ts","../../../server/agency/judgment-request.ts","../../../server/agency/packet.ts",
  "../../../server/drivers/openai-professional.ts"];

function protocol(s:Setup,starts:Point[]){
  const first=starts.map(p=>hash(prepare(s,{guide,packet:packet(p),output:budget.output}).body));
  return {name,row:"P3.6-07",route:s.site.route,lock:lock(s),policyVersion:s.frame.version,
    window:s.frame.market.start,cutoff:s.frame.market.asOf,
    method:"Independent lead. New conversation per mode. No comparison arm or supplied trade strategy. No order outside process. Only signed versioned arithmetic in projection, base costs and current limits.",
    modes,timing:"Start at minute 60, then only lead reviews or state changes. Finish on explicit observe/pass or cutoff. No carry.",
    tools:["read_minutes"],sources:["market_klines_1m","market_flow_1m"],maxEventsPerMode:maxEvents,budgetPerMode:budget,
    handling:"Up to four tool reads per reply. One schema or semantic correction per mode, same clock and original included. Stop on provider error, uncertainty, recurrence, scope or budget failure. Preserve every attempt and every no-trade decision. No selection.",
    initial:first[0],initialByMode:first,files:Object.fromEntries(inputs.map(f=>[f,sha(join(root,f))]))};
}

async function run(){
  const start=setup(index,60);
  const starts=modes.map(mode=>{
    const p=point(mode,[]);
    ensure(!("error" in p) && p.n===60 && p.summary.at===start.frame.market.asOf,"Invalid starting point");
    return p;
  });
  const plan=protocol(start,starts);
  if(process.argv[2]==="--register"){store(path,{registered:new Date().toISOString(),plan});console.log("Registered",plan.initialByMode);return;}
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  const proofs:ReturnType<ReturnType<typeof dialog>["evidence"]>[]=[];
  const traces:object[]=[],fixes:object[]=[],results:{mode:Mode;record:RecordOfRun}[]=[];
  const result=()=>({row:plan.row,registration:sha(path),attempts:proofs.flatMap(t=>t.attempts),tools:proofs.flatMap(t=>t.tools),
    spent:proofs.reduce((v,t)=>({calls:v.calls+t.spent.calls,tokens:v.tokens+t.spent.tokens}),{calls:0,tokens:0}),traces,fixes,results});
  for(const [i,mode] of modes.entries()){
    const d=dialog(name,start,budget);
    const chain:Step[]=[];
    let p=starts[i],corrected=false;
    try{
      while(p.id){
        ensure(chain.length<maxEvents,"Event budget exhausted");
        const s=p.n===60?start:setup(index,p.n);
        ensure(lock(s)===plan.lock && s.frame.market.asOf===p.summary.at,"Cutoff or scope drift");
        let correction:object|undefined;
        for(;;){
          const key=mode+"-"+chain.length;
          const {text,summary}=await d.ask(s,key,guide,packet(p,correction));
          const step:Step={id:p.id,at:p.summary.at,receipt:summary.receipt,text};
          const next=point(mode,[...chain,step]);
          if("error" in next){
            fixes.push({mode,event:p.id,reason:next.error,original:step.receipt});
            ensure(!corrected,"Correction exhausted");
            correction={error:next.error,rejected:text,instruction:"Correct the rejected object at this same cutoff. No change was applied."};
            corrected=true;continue;
          }
          const answer=next.replay.previous.at(-1);
          ensure(answer && next.summary.decisions===chain.length+1 && (mode==="projection" ||
            !answer.signed && !next.summary.active && !next.summary.events.length && !next.summary.checks.length),"Unverified decision");
          traces.push({mode,n:s.n,event:p.id,kind:p.replay.event,asOf:p.summary.at,market:hash(s.frame.market),
            request:summary.request,receipt:summary.receipt,action:answer.action,signed:answer.signed===true,proof:next.summary.proof});
          console.log(mode,s.n,p.replay.event,answer.action,next.n,next.replay.event,d.spent);
          chain.push(step);
          p=next;
          break;
        }
      }
      ensure(!p.summary.active && same(point(mode,chain),p),"Unresolved or unstable terminal state");
      results.push({mode,record:p.summary});
      proofs.push(d.evidence());
    }catch(error){
      proofs.push(d.evidence());store(join(root,name+"-failure.json"),result());
      throw error;
    }
  }
  recheck(start);
  store(join(root,name+"-result.json"),result());
  console.log("Sealed",result().spent,"correction attempts",fixes.length);
}
await run();
