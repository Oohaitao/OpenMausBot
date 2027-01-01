import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash} from "./site.ts";
import type {Lesson} from "./learning_protocol.ts";

export function transferable(c:{version:string;lesson:Lesson},expected:string,sourceEnd:number,targetStart:number){
  ensure(c.version===expected && hash(c.lesson)===expected && sourceEnd<=targetStart &&
    Object.keys(c.lesson).sort().join(",")==="context,field,refute,rule","Unverified or premature amendment");
  return c.lesson;
}

type Body={messages:{role:string;content:string}[]};
export function checkPair(original:Body,trial:Body,lesson:Lesson){
  const clean=structuredClone(trial);
  const packet=JSON.parse(clean.messages[1].content);
  ensure(same(packet.amendment,lesson) && packet.stage==="development_trade" &&
    packet.replay.mode==="projection" && packet.replay.previous.length===0,"Not a fresh trading pair");
  delete packet.amendment;
  clean.messages[1].content=JSON.stringify(packet);
  ensure(same(original,clean),"Unregistered difference");
}

export const verdictGuide=`You are the investment lead. Stage development_validation_review. This is a later development window, never the independent evaluation. Both virtual paths are sealed. Only read_minutes on this closed development window. No new trade, edits, outside memory or side effects. Compare the candidate rule, its context and counterexample against both paths and the same-window cash benchmark, net of fees. Determine whether it actually changed the nominated field at a comparable decision. Do not credit differences caused by randomness, different clocks or different portfolio states. Evaluate invalidation, premature exits, missed opportunities and outcome uncertainty. Do not treat a single gain or loss as proof. If refuted retire it. If no applicable situation or insufficient evidence say so. Retain only with specific observed support, identified change and no counterexample.
Return one JSON object with exactly claim (Simplified Chinese), rationale (English string), decision ("retain","retire","insufficient"), applied (boolean), counterexample (boolean), changeMinute (integer minutes since window start or null if no verified change). No new instructions or revised rule.`;

type Decision={at:string;action:string;next?:object;plan?:object;quantity?:string;stop?:string;version?:number};
export function firstDifference(a:Decision[],b:Decision[],start:number){
  const fields=["action","next","plan","quantity","stop","version"] as const;
  for(let i=0;i<Math.min(a.length,b.length);i++){
    const x=a[i],y=b[i];
    if(x.at!==y.at)return null;
    if(fields.some(k=>!same(x[k],y[k]))){
      return {minute:(Date.parse(x.at)/1000-start)/60,original:x.action,revised:y.action};
    }
  }
  return null;
}
export function verdict(text:string,change:ReturnType<typeof firstDifference>){
  const r=JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g,""));
  ensure(r && Object.keys(r).length===6 && typeof r.claim==="string" && /[\u3400-\u9fff]/.test(r.claim) &&
    typeof r.rationale==="string" && /[a-zA-Z]/.test(r.rationale) && !/[\u3400-\u9fff]/.test(r.rationale) &&
    ["retain","retire","insufficient"].includes(r.decision) && typeof r.applied==="boolean" &&
    typeof r.counterexample==="boolean" && (r.changeMinute===null || Number.isInteger(r.changeMinute) &&
      r.changeMinute>=60 && r.changeMinute<=240),"Verdict format");
  const matched=!!(r.applied && change?.original==="pass" && change.revised==="wait" && r.changeMinute===change.minute);
  return {decision:r.decision as string,applied:r.applied as boolean,counterexample:r.counterexample as boolean,
    matched,minute:r.changeMinute as number|null};
}
