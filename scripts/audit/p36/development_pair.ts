/** A new development series. Do not attach it to the stopped assessment or open a holdout. */
import {join} from "node:path";
import {ensure,hash,local,prepare,privateFolder,read,root,setup,sha,store} from "./site.ts";
import {lock,recheck} from "./receipt.ts";
import {files,startTrade} from "./learning_run.ts";
import {tradingPacket} from "./learning_protocol.ts";
import {checkPair} from "./learning_pair_protocol.ts";
import {calibrate,committed,drainPair,manifest,once,registration} from "./prospective.ts";
import {sourceLesson,developmentArm} from "./paired_arm.ts";
import {referenceGuide,finalGuide,stagePacket} from "./paired_decision.ts";
import {comparisonGuide,disposition,parseVerdict} from "./paired_review.ts";
import {guardedDialog} from "./paired_dialog.ts";

const path=(key:string)=>join(root,key+".json");
export function schedule(source:string){
  ensure(["formation-2","formation-3"].includes(source),"Invalid source");
  return source==="formation-2"?[2,5]:[5];
}
export function verifyPrior(name:string,indices:number[],index:number){
  ensure(indices.includes(index),"Outside schedule");
  for(const i of indices.slice(0,indices.indexOf(index))){
    const key=name+"-"+(i+1);
    for(const type of ["paths","check","result","verdict"])committed(key+"-"+type+".json");
    const result=read(path(key+"-result")),verified=read(path(key+"-verdict"));
    ensure(result.registration===sha(path(name)) && result.disposition==="insufficient" &&
      !result.verdict.counterexample && verified.result===sha(path(key+"-result")) &&
      verified.disposition==="insufficient" && verified.check===sha(path(key+"-check")) &&
      !verified.holdoutAuthorized,"No continuation");
  }
}
async function main(){
  const [mode,source,n]=process.argv.slice(2);
  const indices=schedule(source),index=Number(n);
  const name="paired-"+source.split("-")[1],key=name+"-"+(index+1);
  ensure(["--register","--run","--review"].includes(mode),"Invalid mode");
  verifyPrior(name,indices,index);
  const scope=read(path("learning-scope"));
  const sourceData=sourceLesson(source,Date.parse(scope.development[indices[0]])/1000);
  const amendment=sourceData.lesson;
  const start=startTrade(index),{s,p}=start;
  const cost=calibrate();
  ensure(lock(s)===sourceData.lock && s.frame.version===sourceData.policyVersion,"Scope drift");
  const packet=tradingPacket(p.replay,p.rules);
  const initial=(a?:object)=>prepare(s,{guide:finalGuide,packet:{...packet,amendment:a},output:cost.trade.output}).body;
  checkPair(initial(),initial(amendment),amendment);
  const extra=["formation.ts","prospective.ts","formation_verify.py","paired_arm.ts","paired_decision.ts",
    "paired_dialog.ts","paired_review.ts","development_pair.ts","learning_pair_protocol.ts","learning_verify.py",
    "settlement.py","settlement_ref.py","settlement_types.py",source+".json",source+"-check.json",source+"-result.json"];
  const plan={row:"P3.6-10",name,route:s.site.route,lock:lock(s),policyVersion:s.frame.version,
    source,sourceDecision:sourceData.source,version:sourceData.version,field:amendment.field,indices,
    windows:indices.map(i=>scope.development[i]),cost,tools:["read_minutes"],holdoutAuthorized:false,
    guides:{reference:hash(referenceGuide),final:hash(finalGuide),review:hash(comparisonGuide)},
    method:"Independent arms at equal budgets. Each event first seals the owner's own same-clock comparison without the amendment. It never advances the portfolio. Only the final stage presents the frozen amendment to V2. Do not send any reference, clock, action or receipt between arms. No intervention. Retain every outcome.",
    change:"Audit all applications. Link only an explicit application with a real change in the nominated field against a valid same-event precommitment. Report timing, cost, protection and subsequent consequence. An altered field must be meaningful under the lesson context. A citation, self-assessment, difference between arms, formatting, or P&L alone does not qualify.",
    specificity:"For formation 2 check next against a failed downside sweep, a reclaimed bearish invalidation, absent renewed selling, time and costs. Check the latest rebound high close alert and follow-up or non-trigger versus the original deadline, including transients and late triggers. Both stages carry decision facts, without earlier narrative.",
    review:"After both close, independently verify both paths, all links and counterfactuals. Compare the first linked decision and all contrary evidence against the frozen rule and its refutation. Only a supported retention with independent verification can be considered for freezing. No independent sample release.",
    handling:"Separate trade cap for reference and final in each arm. Review cap for joint review. One same-cutoff correction for a rejected final per arm, and one format correction for the review. Stop on repeat, drift, budget, unknown or failure. Wait for in-flight receipts and never resubmit. Stop on counterexample or any conclusive verdict. Only verified insufficient evidence permits the next registered window.",
    files:{...files(),...manifest(extra)}};
  if(mode==="--register")ensure(index===indices[0],"Register once");
  registration(name,plan,mode==="--register");
  if(mode==="--register"){
    console.log(name,indices,amendment.field,hash(prepare(s,{guide:referenceGuide,packet:stagePacket(packet),
      output:cost.trade.output}).body));return;
  }
  if(mode==="--run"){
    await once(key,["v0","v0-ref","v2","v2-ref"].map(a=>key+"-"+a),async()=>{
      const [a,b]=await drainPair((id,signal)=>developmentArm(key,id,start,signal,cost.trade,id==="v2"?amendment:undefined));
      recheck(s);
      store(join(privateFolder(key+"-session"),"paths.json"),{original:a.review,revised:b.review});
      store(path(key+"-paths"),{registration:sha(path(name)),index,version:plan.version,v0:a.evidence,v2:b.evidence,
        holdoutAuthorized:false});
      console.log("Both paths sealed");
    });
    return;
  }
  const check=read(path(key+"-check")),sealed=read(path(key+"-paths"));
  const records=read(join(local,key+"-session","paths.json"));
  ensure(check.paths===sha(path(key+"-paths")) && !check.holdoutAuthorized && sealed.registration===sha(path(name)) &&
    hash(records.original)===sealed.v0.trading.reviewDigest && hash(records.revised)===sealed.v2.trading.reviewDigest,
    "Unverified paths");
  const analysis=read(join(local,key+"-session","analysis.json"));
  ensure(sha(join(local,key+"-session","analysis.json"))===check.analysis,"Analysis drift");
  const judgeName=key+"-judge";
  await once(judgeName,[judgeName],async()=>{
    const end=setup(index,240,true);
    ensure(lock(end)===lock(s),"Review scope drift");
    const d=guardedDialog(judgeName,end,cost.review,new AbortController().signal);
    let correction:object|undefined;
    for(;;){
      const {text,summary}=await d.ask(end,"review",comparisonGuide,
        {stage:"development_validation_review",amendment,...records,analysis,correction});
      let verdict;
      try{verdict=parseVerdict(text);}
      catch{
        ensure(!correction,"Repeated review error");
        correction={rejected:text,instruction:"Correct format or language only. No substantive change."};
        continue;
      }
      const outcome=disposition(verdict,check.firstLinked);
      recheck(s);
      store(path(key+"-result"),{registration:sha(path(name)),index,version:plan.version,check:sha(path(key+"-check")),
        review:d.evidence(),receipt:summary.receipt,verdict,disposition:outcome,holdoutAuthorized:false});
      console.log(outcome,verdict);break;
    }
  });
}
if(import.meta.main)await main();
