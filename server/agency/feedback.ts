import type { Mandate, Observation, Report } from "../../shared/agency.ts";
import { AnswerIssue } from "./correction.ts";

type Assessment=NonNullable<Report["assessments"]>[number];

export function reviewTarget(m:Pick<Mandate,"questions"|"views">,ref:string){
  const id=m.questions.find(q=>q.id===ref)?.view??ref;
  return m.views.find(v=>v.id===id && !v.withdrawn && !v.scenario);
}

// A pending ID or a truncated cue is not the original decision. Each
// assessment needs its own visible claim, including non-focus questions.
export function sawDecision(prior:Report,question:string|undefined,shown:Record<string,unknown>){
  const review=shown.reviewResult as {readBeforeAssessment?:string}|undefined;
  if(question && review?.readBeforeAssessment===question)return false;
  return [question,prior.id].some(key=>{
    if(!key || !Object.hasOwn(shown,key))return false;
    const item=shown[key] as {id?:string;view?:string;claim?:string;invalidation?:string;counter?:string}|undefined;
    return item?.id===key && (key===prior.id || item.view===prior.id) && !!item.claim &&
      (item.claim===prior.claim || key===prior.id && item.claim===prior.thesis) &&
      (!prior.invalidation || item.invalidation===prior.invalidation) && (!prior.counter || item.counter===prior.counter);
  });
}

export function reviewBasis(prior:Report,obs:Observation){
  const cutoff=obs.as_of*1000, scope=obs.scope, window=prior.reviewWindow, signal=prior.signalReview;
  if(prior.at>=cutoff || prior.withdrawn || prior.scenario)return;
  if(window?.pool===scope.pool && window.interval===scope.interval && window.until<=obs.as_of &&
     window.products.some(id=>scope.products.includes(id)) && prior.outcome?.status==="MARKET_ONLY" &&
     prior.outcome.assessedAt>prior.at && prior.outcome.assessedAt<=cutoff && prior.outcome.evidence)
    return {kind:"market",settledAt:prior.outcome.assessedAt,evidence:prior.outcome.evidence};
  if(signal?.pool===scope.pool && signal.interval===scope.interval && signal.status==="observed" &&
     signal.to*1000>prior.at && signal.to<=obs.as_of && signal.evidence && signal.rows.length &&
     signal.rows.every(r=>r.observedAt!=null && r.observedAt<=obs.as_of) &&
     signal.rows.some(r=>scope.products.includes(r.product)))
    return {kind:"signal",settledAt:Math.max(...signal.rows.map(r=>r.observedAt!))*1000,evidence:signal.evidence};
}

export function checkReviewWindows(m:Mandate,assessments:Report["assessments"],obs:Observation,question?:string,shown?:Record<string,unknown>){
  const seen=new Set<string>();
  for(const [index,a] of (assessments??[]).entries()){
    const target=reviewTarget(m,a.ref);
    const key="assessments["+index+"]";
    if(a.positionInvalidated && (a.result!=="refuted" || !a.refs.includes("capital") ||
      !obs.scope.products.includes(a.positionInvalidated)))throw new AnswerIssue("reference",
        "Only flag a refuted position with capital evidence and an exact product ID.",[a.ref],"review_target",key+".positionInvalidated");
    if(!target || seen.has(target.id) || a.refs.includes("reviewResult") &&
      (!question || reviewTarget(m,question)?.id!==target.id))throw new AnswerIssue("reference",
      "Use reviewResult only for its visible question. Assess each original decision once.",[a.ref],"review_target",key+".ref");
    const original=m.questions.find(q=>q.id===a.ref && q.view===target.id)??
      m.questions.find(q=>q.event==="outcome:"+target.id && q.view===target.id);
    if(shown && !sawDecision(target,original?.id,shown))
      throw new AnswerIssue("reference","Open the original decision before assessing it.",[original?.id??target.id],
        "review_original",key+".ref");
    seen.add(target.id);
    if(a.result!=="inconclusive" && (!reviewBasis(target,obs) || a.gap))
      throw new AnswerIssue("reference","Use an observed result in the original scope, interval and cutoff. Leave missing results inconclusive.",
        [a.ref],"review_result",key+".result");
  }
}

export function assessmentGap(prior:Report|undefined,a:Assessment,asOf:number,verified:boolean):Assessment["gap"]{
  if(a.result!=="inconclusive")return;
  if(prior && ((prior.reviewWindow?.until??0)>asOf || (prior.outcome?.assessedAt??0)>asOf*1000))
    return "immature";
  if(!verified || !prior)return "missing_evidence";
  if(a.gap)return a.gap;
  if(!prior.invalidation?.trim() && !prior.subjects?.length)return "untestable";
  // Older reports carry only free text. Do not infer an executed return from an untraded alternative.
  if(!prior.execution?.orders.length && /实际(?:交易|成交|收益|盈亏)|账户(?:收益|盈亏)|等待.{0,16}(?:净收益|优于|扣费后)|realized (?:profit|return)/i.test(a.reason))
    return "untestable";
  if(/单[个一根次]|仅.{0,5}一根|样本|缺乏|缺少|不足|没有.{0,8}(?:数据|证据)|insufficient|missing/i.test(a.reason))
    return "missing_evidence";
  return "other";
}
