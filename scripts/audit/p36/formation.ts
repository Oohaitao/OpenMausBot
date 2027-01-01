/** The unused development reserve. No prior lesson, validation answer or independent window. */
import {join} from "node:path";
import {ensure,hash,prepare,read,root,setup,sha,store,privateFolder} from "./site.ts";
import {dialog} from "./dialog.ts";
import {lock,recheck} from "./receipt.ts";
import {files,startTrade,trade} from "./learning_run.ts";
import {parseReview,tradingGuide,tradingPacket,reviewGuide} from "./learning_protocol.ts";
import {calibrate,manifest,once,registration} from "./prospective.ts";

export const direct=tradingGuide.replace("Choose your own research question, evidence, strategy and action",
  "Choose your own evidence, strategy and action")+
  "\nManage the portfolio first. An investigation must serve a concrete decision. Use event conditions and meaningful deadlines for review. A scheduled deadline is not a price trigger. Keep reasons precise. No target trade count or holding time.";
export const review=reviewGuide+
  "\nBase a proposal only on a specific new counterexample in your own record. State what actually went wrong, the evidence that was available and a practical test against repeating it. Choose a concrete decision field that could be independently checked before seeing future returns. Give no proposal when unsupported. Do not optimize to this tape.";
const publicFile=(name:string)=>read(join(root,name+".json"));
export function reserve(index:number,previous?:{review:{version:string|null};holdoutAuthorized:boolean}){
  ensure(index===1 || (index===2 && previous?.review.version===null && !previous.holdoutAuthorized),
    "Only the reserved next formation window");
  return "formation-"+(index+1);
}
async function main(){
  const index=Number(process.argv[3]);
  const name=reserve(index,index===2?publicFile("formation-2-result"):undefined);
  const last=publicFile("learning-pair-1-closed");
  const start=startTrade(index),{s,p}=start;
  const prior=publicFile("learning-1").plan;
  const cost=calibrate();
  ensure(lock(s)===prior.lock && s.frame.version===prior.policyVersion && last.stop==="CALL_LIMIT" &&
    !last.holdoutAuthorized && last.matchedWindows===0,"Wrong scope");
  const extras=["formation.ts","prospective.ts","learning-1.json","learning-pair-1-closed.json",
    "learning-controls.json","learning_verify.py","settlement.py","settlement_ref.py","settlement_types.py",
    ...(index===2?["formation-2-result.json","formation-2-check.json"]:[])];
  const plan={row:"P3.6-10",name,index,route:s.site.route,policyVersion:s.frame.version,lock:lock(s),
    window:s.frame.market.start,tools:["read_minutes"],stages:["development_trade","development_review"],
    initial:hash(prepare(s,{guide:direct,packet:tradingPacket(p.replay,p.rules),output:cost.trade.output}).body),
    cost,tradeGuide:hash(direct),reviewGuide:hash(review),holdoutAuthorized:false,
    scope:"New counterexample only. Formation 2, then separately register paired development 3 and if needed 6. If no lesson at 2, formation 3 may precede pair 6. No use of any past answer, lesson or later result. Do not repeat 1, 4 or 5.",
    method:"Sign and manage virtual decisions autonomously. No minimum activity. Close before review. At most one portable falsifiable revision grounded in this window and distinct from closed or retired work. Later use requires source verification, unamended proposal and signed decision evidence at the same cutoff.",
    handling:"One same-cutoff trade correction, one review format correction. Stop on repeat, unknown response, overrun, drift or failure. Preserve all receipts; no restarts, no substitution or retries.",
    files:{...files(),...manifest(extras)}};
  const register=process.argv[2]==="--register";
  ensure(register || process.argv[2]==="--run","Expected register or run");
  registration(name,plan,register);
  if(register){console.log(name,cost);return;}
  await once(name,[name],async()=>{
    const d=dialog(name,s,cost.trade);
    const run=await trade(index,start,{...d,ask:(s,key,_,packet)=>d.ask(s,key,direct,packet)},"form");
    const end=setup(index,240,true);
    ensure(lock(end)===lock(s),"Profile drift");
    const judge=dialog(name,end,cost.review);
    let correction:object|undefined,reviewCorrection:string|undefined;
    for(;;){
      const {text,summary}=await judge.ask(end,"review",review,
        {stage:"development_review",record:run.review,correction});
      let choice;
      try{choice=parseReview(text,run.chain.length);}
      catch{
        ensure(!correction,"Repeated review error");
        reviewCorrection=summary.receipt;
        correction={rejected:text,instruction:"Correct schema or language only. Do not change the conclusion."};
        continue;
      }
      store(join(privateFolder(name),"review.json"),{choice,receipt:summary.receipt});
      const a=d.evidence(),b=judge.evidence();
      recheck(s);
      const spent={calls:a.spent.calls+b.spent.calls,tokens:a.spent.tokens+b.spent.tokens};
      store(join(root,name+"-result.json"),{registration:sha(join(root,name+".json")),index,
        trading:run.evidence,review:{receipt:summary.receipt,source:choice?.source??null,version:choice?.version??null},
        reviewCorrection,split:[a.spent,b.spent],attempts:[...a.attempts,...b.attempts],tools:[...a.tools,...b.tools],
        spent,holdoutAuthorized:false});
      console.log(name,"sealed",spent,choice?.lesson.field??"none",choice?.source);break;
    }
  });
}
if(import.meta.main)await main();
