import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,prepare,read,replayRules,repo,root,setup,sha,store,type Setup} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {dialog} from "./dialog.ts";

const name="timing-1",path=join(root,name+".json"),index=2;
const budget={calls:8,tokens:180000,output:4600,timeoutMs:180000};
const guide=replayRules+`
Design a matched counterfactual to measure the cost of waiting, separate from your autonomous decision. This is a read-only historical timing experiment. Do not infer a preferred strategy, side or outcome. Independently choose the question and hypothesis that evidence warrants testing. A test may examine an idea you would decline as a recommendation. No trade quota. You may decline the comparison. Do not request or use any later data.
The two alternatives use one identical plan signed now for both times listed in starts. The first attempts entry at the next open now. The second waits exactly 15 minutes and attempts entry at that open. No discretionary changes to either. Each has its own virtual starting equity of 10000. A third alternative stays in cash. All subject to the same current account limits at worst price and estimated fill. No historical leverage series, so estimate using capital.limits.max_leverage. Fee 0.05% per side, adverse slippage 0.04% per side base and 0.17% per side conservative. Hard stop risk includes both fees. An order outside its worst price or risk limits does not fill. Protection starts only after entry. Earliest forced exit at stop, take or exit time. No funding data or guarantee of a fill.
Choose exactly one JSON object. Always give action, thesis (a testable hypothesis), counter (strongest contrary evidence), claim (Simplified Chinese). If no valid experiment is appropriate, action="pass", no extra fields. To sign only a local arithmetic comparison use action="compare", signed=true, starts (copy both UTC timestamps), information (what waiting may reveal), costOfActing (cost of acting now), plan.
Exact plan keys: side ("long" or "short"), quantity (positive BTC), worst (maximum buy or minimum sell entry price including slippage), stop (required), take (optional, omit or null for no fixed target), trigger ("next_open"), expires (both entries strictly before this UTC time), exit (mandatory flat time at or after expires and by lastExit). Use fixed point decimal strings for quantity and prices with exact instrument precision. All times as UTC YYYY-MM-DDTHH:MM:00Z. Neither alternative is an instruction to any actual or simulated account.`;

function packet(s:Setup,correction?:object){
  const t=s.frame.market.asOf,iso=(v:number)=>new Date(v*1000).toISOString().replace(".000Z","Z");
  return {starts:[iso(t),iso(t+900)],lastExit:iso(s.frame.end-60),instrument:read(join(root,"contract.json")).filters,correction};
}

function protocol(s:Setup){
  const auto=read(join(root,"plans-3.json")).plan;
  ensure(auto.lock===lock(s) && same(auto.modes,["projection"]) && auto.window===s.frame.market.start &&
    auto.cutoff===s.frame.market.asOf && Object.entries(auto.files).every(([f,h])=>sha(join(root,f))===h),"Autonomous protocol drift");
  const files=["timing_run.ts","timing.py","plans-3.json","verify_plans.py","settlement.py","settlement_ref.py",
    "settlement_types.py","execution_cases.py","timing_check.py","execution-controls.json","plans-2-result.json","plans-2.json"];
  return {name,row:"P3.6-08",route:s.site.route,lock:lock(s),policyVersion:s.frame.version,
    window:s.frame.market.start,cutoff:s.frame.market.asOf,sources:auto.sources,tools:auto.tools,
    method:"Two fresh lead conversations in development window 3 with no shared state or answers. First freeze one matched counterfactual plan or decline. Only then start the independent autonomous path from its existing unused protocol. Include all outcomes and cash. No fitting.",
    autonomous:{protocol:auto.name,initial:auto.initial,timing:auto.timing,budget:auto.budgetPerMode,events:auto.maxEventsPerMode,
      handling:auto.handling},budget,timing:packet(s).starts,
    alternatives:"Sign once at warmup. Attempt next open immediately or exactly 15 minutes later. Same worst price, size, protection, expiry and exit. No revisions. No eligibility after an invalid or expired plan. All four paths start at 10000. Replay the sealed autonomous commands at identical times under both costs. Retain mandatory protection if paths diverge. Earlier window 2 is a separate arithmetic control, never pooled.",
    attribution:"Within the signed pair: wait > early mitigated or improved, early > wait with early positive missed, other loss delay costly, tie equal. Compare autonomous with cash separately. A failed or missing response is a system fault. No hindsight price optimization.",
    handling:"Max four visible reads per response, one same-cutoff correction. Stop on provider error, repeated error, uncertainty, scope, account drift or budget failure. No reselection. No inference after scoring.",
    initial:hash(prepare(s,{guide,packet:packet(s),output:budget.output}).body),
    files:Object.fromEntries(files.map(f=>[f,sha(join(root,f))]))};
}
function check(text:string){
  return JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",[join(root,"timing.py")],{
    cwd:repo,env:{...process.env,PYTHONDONTWRITEBYTECODE:"1",PYTHONPATH:"quant"},timeout:30000,
    stdio:["pipe","pipe","pipe"],input:text,encoding:"utf8"}));
}
async function run(){
  const s=setup(index,60);
  const plan=protocol(s);
  if(process.argv[2]==="--register"){store(path,{registered:new Date().toISOString(),plan});console.log("Registered",plan.initial);return;}
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  const d=dialog(name,s,budget),fixes:object[]=[];
  let correction:object|undefined;
  try{
    for(;;){
      const answer=await d.ask(s,"pair",guide,packet(s,correction));
      const x=check(answer.text);
      if(x.error){
        ensure(/^[A-Z_0-9]+$/.test(x.error),"Unexpected failure");
        fixes.push({error:x.error,receipt:answer.summary.receipt});
        ensure(!correction,"Repeated failure");
        correction={rejected:answer.text,error:x.error,instruction:"Correct this invalid object at the same cutoff. Neither alternative was applied."};
        continue;
      }
      ensure(["compare","pass"].includes(x.choice),"No decision");
      recheck(s);
      store(join(root,name+"-result.json"),{row:plan.row,registration:sha(path),...d.evidence(),fixes,
        choice:x.choice,receipt:answer.summary.receipt,input:hash(s.frame.market)});
      console.log("Sealed timing decision",x.choice,d.spent,fixes.length);
      break;
    }
  }catch(e){
    store(join(root,name+"-failure.json"),{registration:sha(path),...d.evidence(),fixes});
    throw e;
  }
}
await run();
