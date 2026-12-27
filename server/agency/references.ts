import { createHash } from "node:crypto";
import type { Mandate, Work } from "../../shared/agency.ts";
import type { Judgment } from "./reasoning.ts";
import { AnswerIssue, checkRefs } from "./correction.ts";

function reviewProgress(m:Pick<Mandate,"views"|"questions">,report:Judgment,known:Set<string>){
  const target=(id:string)=>m.questions.find(q=>q.id===id)?.view??id;
  const basis:string[]=[];
  let selfCited=false;
  for(const a of report.assessments??[]){
    const id=target(a.ref);
    if(!known.has(a.ref) || !a.refs.every(ref=>known.has(ref)) || a.result==="inconclusive" ||
      !m.views.some(v=>v.id===id && !v.withdrawn && !v.scenario && (v.outcome || v.signalReview)))return;
    const refs=a.refs.filter(ref=>target(ref)!==id);
    if(!refs.length)return;
    if(refs.length<a.refs.length)selfCited=true;
    basis.push(JSON.stringify([id,a.result,refs.sort()]));
  }
  if(basis.length)return {basis:createHash("sha256").update(JSON.stringify(basis.sort())).digest("hex"),selfCited};
}

export function checkReportReferences(m:Pick<Mandate,"views"|"questions">, w:Work, report:Judgment,
  known:Set<string>, available:readonly string[]=[], memory:readonly string[]=[]) {
  checkRefs(report.uses.map(item=>item.ref),known,"uses",available,memory);
  for(const [index,item] of report.uses.entries()){
    const field="uses["+index+"]";
    if(!w.experienceRefs?.includes(item.ref) && !w.recall?.items.some(i=>i.ref===item.ref))continue;
    if(item.use==="cite"){
      const issue=new AnswerIssue("reference",
        "Omit background memory. For a material memory choose adopt or reject yourself and explain its impact.",
        [item.ref],"memory_stance",field+".use");
      issue.reviewProgress=reviewProgress(m,report,known);
      throw issue;
    }
    if(!item.reason.trim())throw new AnswerIssue("reference",
      "Explain why this memory changed your decision or why you rejected it. Omit background memory.",
      [item.ref],"memory_reason",field+".reason");
  }
  for(const [index,a] of (report.assessments??[]).entries()){
    const path="assessments["+index+"]";
    checkRefs([a.ref],known,path+".ref",available,memory);
    checkRefs(a.refs,known,path+".refs",available,memory);
    const ref=m.questions.find(q=>q.id===a.ref)?.view??a.ref;
    const prior=m.views.find(v=>v.id===ref && !v.withdrawn && !v.scenario);
    if(!prior || !prior.outcome && !prior.corrections?.length && !prior.signalReview)
      throw new AnswerIssue("reference","Assess only a visible prior decision with a recorded outcome. Omit an immature review.",
        [a.ref],"review_target",path+".ref");
    if(a.result==="inconclusive")continue;
    const independent=a.refs.some(key=>key!==a.ref && key!==ref && !m.questions.some(q=>q.id===key && q.view===ref));
    if(!independent || prior.outcome?.status!=="MARKET_ONLY" && prior.signalReview?.status!=="observed")
      throw new AnswerIssue("reference","Cite an independent observed result for the original window. Mark missing evidence inconclusive.",
        [a.ref],"review_result",path+".refs");
  }
}
