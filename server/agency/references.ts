import { createHash } from "node:crypto";
import type { Mandate, ResearchTopic, Work } from "../../shared/agency.ts";
import type { Action, Judgment } from "./reasoning.ts";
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

// 仅整理原答复中可唯一还原的写法。原始输入和模型回执照常留存。
export function normalizePlan(m:Mandate,w:Work,plan:Extract<Action,{kind:"plan"|"report"}>,shown:Record<string,unknown>,
    visible:Pick<ResearchTopic,"id"|"updated"|"asset"|"question"|"status">[]=[],
    headers?:{prior?:{id:string};cited?:{id:string}}) {
  const ref=(key:string)=>{
    if(Object.hasOwn(shown,key))return key;
    if(/^R[1-9]\d*$/.test(key)){
      const matches=m.work.filter(job=>{
        if(job.parent!==w.id || job.revision!==w.revision || !Object.hasOwn(shown,job.id))return false;
        const row=shown[job.id] as {ref?:string;citeAs?:string;kind?:string}|undefined;
        return row?.ref===job.id && row.kind===job.stage && row.citeAs===key;
      });
      if(matches.length===1)return matches[0].id;
    }
    if(key.startsWith("shown.") && Object.hasOwn(shown,key.slice(6)))return key.slice(6);
    const outcome="outcome:"+key;
    const evidence=shown[outcome] as {id?:string;view?:string;claim?:string}|undefined;
    if(evidence?.id===outcome && evidence.view===key && evidence.claim &&
      m.questions.some(q=>q.id===outcome && q.view===key) &&
      m.views.some(v=>v.id===key && !v.withdrawn && !v.scenario && v.claim===evidence.claim))return outcome;
    // 只能沿本次请求实际发送的判断解析，不能用恢复时的最新判断替代。
    const original=(key==="prior" || key==="cited") && headers?.[key]?.id;
    return original && Object.hasOwn(shown,original)?original:key;
  };
  if(plan.kind==="report"){
    for(const use of plan.uses)use.ref=ref(use.ref);
    for(const item of plan.assessments??[]){item.ref=ref(item.ref);item.refs=item.refs.map(ref);}
    for(const item of plan.retireSkills??[])item.refs=item.refs.map(ref);
    if(plan.experience)plan.experience.refs=plan.experience.refs.map(ref);
  }
  for(const topic of plan.topics)topic.refs=topic.refs.map(ref);
  plan.changes=plan.changes.filter(row=>{
    row.refs=row.refs.map(ref);
    // 课题编号只能表明该课题继续调查或等待，不能据此关闭、合并问题或恢复暂停的课题。
    if(w.once || w.revisit || w.scenario || !["investigating","waiting"].includes(row.state) ||
       m.questions.some(q=>q.id===row.question_id))return true;
    const old=visible.find(t=>t.id===row.question_id && (t.status==="active" || t.status==="waiting"));
    if(!old || !m.topics?.some(t=>t.id===old.id && t.updated===old.updated && t.status===old.status))return true;
    const status=row.state==="waiting"?"waiting":"active";
    const update=plan.topics.find(t=>t.id===old.id);
    if(update){
      if(update.status!==status)throw new AnswerIssue("plan","Set one status per topic in topics.",[],"plan","topics");
      update.refs=[...new Set([...update.refs,...row.refs])];
      if(update.reason!==row.reason)update.reason+="。"+row.reason;
    }else{
      plan.topics.push({id:old.id,asset:old.asset,question:old.question,reason:row.reason,refs:row.refs,
        status,reviewAt:undefined});
    }
    return false;
  });
}
