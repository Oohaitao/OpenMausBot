import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,prepare,read,replayRules,repo,root,setup,sha,store,type Setup} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {dialog} from "./dialog.ts";

type Mode="projection"|"observation";
type Step={id:string;at:number;receipt:string;text:string};
type RecordOfRun={at:number;active:boolean;decisions:number;marks:number;proof:string;
  events:{type:string;at:number;version:number;reason?:string;signedBy:string;digest:string}[];
  checks:{at:number;phase:string;version:number;digest:string}[]};
type Point={id:string|null;n:number;replay:{event:string;previous:{action:string;signed?:boolean}[]};rules:object;summary:RecordOfRun};
const guide=replayRules+`
Choose your own research question, evidence, strategy and action under the owner's goal. There is no trade quota. The account never receives an order. replay.mode governs only the historical exercise. observation is strictly observation. projection also allows signing a hypothetical plan for local arithmetic only. Use your judgment. An observation, a condition and a signed plan are different. Reassess your own decisions and their outcomes when woken.
Return exactly one object. Always include action, thesis and counter (specific strongest contrary evidence, in English), and claim (Simplified Chinese). Use only the extra fields defined for the chosen action.
When flat with no pending plan in either mode:
- observe or pass ends this window, with no extra fields.
- wait requires information (what you expect to learn), costOfActing (cost of acting without that information) and next, in addition to the four required fields. At four consecutive waits investigate your premise, costs, contrary evidence and missing facts before any further wait.
Projection only: add signed:true to each of the following actions. submit is available only while flat without a pending plan. Use the integer version from replay.pending or replay.position for every other signed action.
- submit with plan. replace with version and a full new plan while pending. cancel with version while pending.
- hold with version retains a pending plan or position. exit with version closes at the next open. protect with version and stop strictly tightens protection on a held position.
- submit, replace, hold and protect may also set next for an earlier review. Otherwise the existing instruction runs until a state change. After execution, rejection, expiry, cancellation or exit, review the result. No new risk at or after lastExit.
The exact plan fields are side ("long" or "short"), quantity (positive BTC), worst (maximum buy or minimum sell entry price after slippage), stop (required), take (optional, omit or null for no fixed target), trigger, expires (exclusive entry deadline), exit (mandatory liquidation time). Now < expires <= exit <= replay.lastExit. trigger is "next_open" or a condition on one future completed minute. A condition has exactly field ("close","low","high","volume","delta","buy","sell"), op ("gte" or "lte"), value. next is {at} with a future deadline by lastExit, optionally add field,op,value directly to next to wake earlier. No other keys. For all actions output times as UTC YYYY-MM-DDTHH:MM:00Z, numbers for prices, quantity and condition values as fixed point decimal strings respecting instrument rules. Numeric market and state timestamps are UTC epoch seconds.
A direct entry uses the first open after decision. A conditional entry checks subsequent closed minutes, then uses the next open if eligible. A concurrent review can withdraw it. Slippage is 0.04% adverse on both sides (0.17% for conservative sensitivity), plus fee 0.05% of turnover each side. The base path governs this replay. No funding or fill guarantees. If stop and take touch in one minute the main estimate takes the worse path. Cash and positions are virtual. No historical leverage series: estimate using capital.limits.max_leverage. The current account limits bind at the worst permitted entry and at estimated fill. Stop loss includes both fees. A plan outside limits is never resized. No future data. No real or simulated account action.`;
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
