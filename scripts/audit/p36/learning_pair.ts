/** One chronological development pair at a time. No evaluation or live wallet path. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,local,prepare,privateFolder,read,root,setup,sha,store} from "./site.ts";
import {dialog} from "./dialog.ts";
import {lock,recheck} from "./receipt.ts";
import {files,startTrade,trade} from "./learning_run.ts";
import {parseReview,tradingGuide,tradingPacket} from "./learning_protocol.ts";
import {checkPair,firstDifference,transferable,verdict,verdictGuide} from "./learning_pair_protocol.ts";
import {readdirSync} from "node:fs";

const source="learning-1",name="learning-pair-1";
const path=join(root,name+".json");
const readPublic=(key:string)=>read(join(root,key+".json"));
const budget={calls:36,tokens:500000,output:4400,timeoutMs:180000};
const reviewBudget={...budget,calls:6,tokens:220000};
export function originalLesson(){
  const result=readPublic(source+"-result"),dir=join(local,source);
  const receipt=result.review.receipt;
  const matches=readdirSync(dir).filter(n=>n.startsWith("review-") && n.endsWith(".response"))
    .map(n=>read(join(dir,n)).reply).filter(r=>hash(r)===receipt);
  ensure(matches.length===1 && result.trading.proof===readPublic(source+"-check").proof &&
    receipt===result.attempts.at(-1).receipt && !result.holdoutAuthorized,"No sealed review");
  const choice=parseReview(matches[0].text,result.trading.trace.length);
  ensure(choice && choice.source===result.review.source && choice.version===result.review.version &&
    choice.lesson.field==="action" && result.trading.trace[choice.source-1].action==="pass","Source decision drift");
  return choice;
}

async function main(){
  const scope=readPublic("learning-scope"),prior=readPublic(source).plan;
  const choice=originalLesson();
  const extras=["learning_pair.ts","learning_pair_protocol.ts","learning_verify.py","settlement.py","settlement_ref.py",
    "settlement_types.py","learning-1.json","learning-1-check.json","learning-1-result.json"];
  const windows=[3,4,5];
  const index=Number(process.argv[3]??3);
  ensure(windows.includes(index),"Development windows 4 to 6 only");
  const run=name+"-"+(index+1);
  const plan={row:"P3.6-10",name,route:prior.route,lock:prior.lock,policyVersion:scope.policyVersion,
    version:choice.version,source:choice.source,windows:windows.map(i=>scope.development[i]),
    budgetPerArm:budget,reviewBudget,review:hash(verdictGuide),tools:["read_minutes"],holdoutAuthorized:false,
    method:"Sequential development windows 4,5,6. Separate V0 and V2 sessions in parallel. Only V2 receives the frozen portable lesson. Same guide, costs, policy, tools, and starting capital. Only compare after both have sealed. No cross-arm messages. Use the first comparable decision divergence. Look specifically for a terminal pass becoming a conditional wait in the nominated context, actual trigger and reassessment, executable net opportunity and counterexamples. No credit for stochastic drift or recall alone.",
    handling:"One schema correction per stream at same cutoff. Stop on error, repeat, drift, unverified or exhausted budget. No retry on unknown. Stop on retirement, counterexample or retained decision. Only advance on verified insufficient evidence. No independent release. Retention needs a linked decision, evidence of an additional qualifying setup, cost and risk review and separate verification.",
    files:{...files(),...Object.fromEntries(extras.map(f=>[f,sha(join(root,f))]))}};
  const start=startTrade(index),{s,p}=start;
  ensure(lock(s)===prior.lock && prior.policyVersion===scope.policyVersion,"Account or binding changed");
  const amendment=transferable(choice,plan.version,prior.window+14400,s.frame.market.start);
  const initial=(a?:object)=>prepare(s,{guide:tradingGuide,packet:{...tradingPacket(p.replay,p.rules),amendment:a},output:budget.output}).body;
  checkPair(initial(),initial(amendment),amendment);
  if(process.argv[2]==="--register"){
    ensure(index===3,"Register before window 4");
    store(path,{registered:new Date().toISOString(),plan});return;
  }
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  for(let i=3;i<index;i++){
    const old=readPublic(name+"-"+(i+1)+"-result"),verified=readPublic(name+"-"+(i+1)+"-check");
    ensure(old.registration===sha(path) && old.verdict.decision==="insufficient" && !old.verdict.counterexample &&
      verified.result===sha(join(root,name+"-"+(i+1)+"-result.json")),"No sequential continuation");
  }
  const arm=async (id:string,method?:object)=>{
    const d=dialog(run+"-"+id,s,budget);
    const out=await trade(index,start,d,id,method);
    return {review:out.review,record:{trading:out.evidence,...d.evidence()}};
  };
  const [a,b]=await Promise.all([arm("v0"),arm("v2",amendment)]);
  const change=firstDifference(a.review.decisions,b.review.decisions,s.frame.market.start);
  const end=setup(index,240,true),judge=dialog(run+"-judge",end,reviewBudget);
  const packet={stage:"development_validation_review",amendment,original:a.review,revised:b.review,
    firstComparableDifference:change,windowStart:s.frame.market.start};
  let correction:object|undefined;
  for(;;){
    const {text,summary}=await judge.ask(end,"review",verdictGuide,{...packet,correction});
    let decision;
    try { decision=verdict(text,change); }
    catch{
      ensure(!correction,"Repeated verdict format error");
      correction={rejected:text,instruction:"Correct schema or language only. Do not revise the judgment."};continue;
    }
    store(join(privateFolder(run+"-judge"),"decision.json"),{receipt:summary.receipt,decision});
    recheck(s);
    store(join(root,run+"-result.json"),{registration:sha(path),index,version:choice.version,
      v0:a.record,v2:b.record,review:judge.evidence(),verdict:decision,holdoutAuthorized:false});
    console.log("Verdict",decision);break;
  }
}
if(import.meta.main)await main();
