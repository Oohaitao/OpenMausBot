/** Post-close formation only. No new decision on the old window and no new tape. */
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {ensure,hash,read,root,repo,privateFolder,setup,prepare,sha,store} from "./site.ts";
import {calibrate,committed,manifest,once,registration} from "./prospective.ts";
import {guardedDialog} from "./paired_dialog.ts";
import {lock,recheck} from "./receipt.ts";
import {parseReview} from "./learning_protocol.ts";
import {review} from "./formation.ts";
import {memoryGuide} from "./trade_memory.ts";
import {files} from "./learning_run.ts";

export const guide=review.replace("Stage development_review","Stage development_formation_review")+memoryGuide+
  "\nThis is the first formation review of this path, after the prior amendment evaluation closed. That amendment was not retained. Do not reconsider it or recycle it. Do not repeat an earlier alert or waiting proposal. Assess your own whole path under the mandate, including decisions whose outcome disagreed with their immediate logic. The historical decisions are evidence only. Check them against their recorded fills and visible data. Do not infer a realized trade from an alternative. No outside results, future windows or selection based on a desired score. If supported, choose the most useful generalizable change you can actually make in later comparable conditions. In review state the contemporaneous evidence, the concrete mistake, the expected decision difference and how to tell if it helps or hurts. Prefer an observable test with an executable comparison. Source indexes record.decisions, starting at one. None is valid. Do not prescribe a specific instrument, fixed trigger distance, leverage or holding period.";
const name="extension-proposal";
export function source(){
  return JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",
    [join(root,"extension_proposal.py"),"--source"],{cwd:repo,timeout:45000,
      env:{...process.env,PYTHONPATH:"quant",PYTHONDONTWRITEBYTECODE:"1"},
      encoding:"utf8",stdio:["ignore","pipe","pipe"]}));
}
async function main(){
  const mode=process.argv[2];
  ensure(["--register","--run","--check"].includes(mode),"Wrong stage");
  const calendar=read(join(root,"extension-calendar.json"));
  committed("extension-calendar.json");
  const record=source();
  const s=setup(5,240,true),previous=read(join(root,"paired-2.json")).plan;
  ensure(s.frame.end===record.cutoff && s.frame.end<=Date.parse(calendar.development[0])/1000 &&
    s.frame.version===calendar.policyVersion && lock(s)===previous.lock && !calendar.holdoutAuthorized,
    "Incorrect clock or account");
  const packet={stage:"development_formation_review",record};
  const budget=calibrate().review;
  const req=prepare(s,{guide,packet,output:budget.output});
  const extra=["extension-calendar.json","extension_calendar.py","extension_proposal.py","extension_proposal.ts",
    "trade_memory.py","trade_memory.ts","formation.ts","paired_dialog.ts","prospective.ts",
    "paired-2-6-paths.json","paired-2-6-check.json","paired-2-6-verdict.json","paired-2-closed.json",
    "memory-facts.json","memory-requests.json","management-check.json","formation_verify.py","paired_receipts.py"];
  const plan={row:"P3.6-10",name,window:s.frame.market.start,source:hash(record),initial:hash(req.body),
    guide:hash(guide),route:s.site.route,lock:lock(s),policyVersion:s.frame.version,budget,tools:["read_minutes"],
    method:"First new lesson review of the sixth revised path after its prior validation. Only that lead's complete actual decisions, trades, fees and closed window. No other path, review answer or earlier proposed rule as instruction. Never reopen the prior evaluation. None or one new falsifiable, attributable proposal.",
    handling:"One format-only correction. Stop on repeat, missing evidence, unknown outcome, reuse, drift or budget. Never resubmit. Require independent verification and separate prior registration before paired use.",
    next:"If eligible, test in the first additional development window and only if inconclusive without refutation in the second. If no new lesson, the first can instead form one from new actions, leaving only the second for verification. No independent read.",
    holdoutAuthorized:false,files:{...files(),...manifest(extra)}};
  if(mode==="--check"){console.log(name,"ready",record.decisions.length,record.closedTrades.length);return;}
  registration(name,plan,mode==="--register");
  if(mode==="--register"){console.log(name,"registered",budget);return;}
  await once(name,[name],async()=>{
    const d=guardedDialog(name,s,budget,new AbortController().signal);
    let correction:object|undefined,fix:string|undefined;
    for(;;){
      const {text,summary}=await d.ask(s,"review",guide,{...packet,correction});
      let choice;
      try{choice=parseReview(text,record.decisions.length);}
      catch{
        ensure(!correction,"Repeated review error");
        fix=summary.receipt;
        correction={rejected:text,instruction:"Repair schema or language only. Keep your conclusion."};
        continue;
      }
      recheck(s);
      store(join(privateFolder(name),"review.json"),{choice,receipt:summary.receipt});
      store(join(root,name+"-result.json"),{registration:sha(join(root,name+".json")),
        receipt:summary.receipt,version:choice?.version??null,decision:choice?.source??null,correction:fix,
        ...d.evidence(),holdoutAuthorized:false});
      console.log(name,"sealed",d.spent,choice?.lesson.field??"none",choice?.source);break;
    }
  });
}
if(import.meta.main)await main();
