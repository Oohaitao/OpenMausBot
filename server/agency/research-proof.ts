import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { Mandate, Observation, Report, Work } from "../../shared/agency.ts";
import { sameCutoff } from "./evidence-access.ts";
import type { Ledger } from "./ledger.ts";
import { modelAction } from "./reasoning.ts";
import { deniedExchange, recallRestrictions } from "./recall-visibility.ts";

type Read=Ledger["read"];
type Fields=Record<string,unknown>;
const unique=<T>(rows:T[])=>rows.length===1?rows[0]:undefined;
const timestamp=(n:unknown):n is number=>Number.isSafeInteger(n) && (n as number)>=0;

function request(m:Mandate,w:Work,at:number,read:Read){
  const rows=m.receipts.filter(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake" && r.at>=w.at && r.at<=at);
  const row=rows.at(-1);
  const rules=recallRestrictions(m);
  if(!row?.input || !row.result || row.status!=="received" || !timestamp(row.elapsedMs) || row.at+row.elapsedMs>at ||
    rows.slice(0,-1).some(r=>r.at>=row.at) || rules.hidden.has(w.id) || deniedExchange(row,rules))return;
  if(!read<{messages:unknown[]}>(row.input).messages?.length)return;
  return modelAction(read<Parameters<typeof modelAction>[0]>(row.result),m.domain);
}

function toolQuestion(m:Mandate,w:Work,job:Work,read:Read){
  const q=w.researchQuestion!,inputs=job.inputs;
  if(!inputs || !job.snapshot || !job.artifact || job.state!=="done" || job.id!==q.ref || job.question!==w.question ||
    job.revision!==w.revision || job.task!==q.text || inputs.question!==q.text || inputs.sourceMode==="later" ||
    !w.snapshot || !timestamp(job.finished) || job.at<w.at || job.at>job.finished || job.finished>w.finished! ||
    !unique(m.work.filter(c=>c.id===job.id)))return false;
  const obs=read<Observation>(job.snapshot);
  if(job.snapshot!==w.snapshot && !sameCutoff(read<Observation>(w.snapshot),obs))return false;
  const action=request(m,w,job.at,read);
  if(!action)return false;
  const calls=(action.kind==="parallel"?action.jobs:[action]).filter(a=>a.kind==="program" || a.kind==="skill" || a.kind==="study");
  const call=calls[0];
  if(!call || call.question!==q.text || call.kind!==inputs.kind ||
    job.stage!==(call.kind==="study"?"research":call.kind) ||
    calls.filter(a=>a.kind===call.kind && a.question===call.question).length!==1 ||
    Object.entries(call).some(([k,v])=>!equal(inputs[k],v)) ||
    call.source!==inputs.source || call.sourceMode!==inputs.sourceMode || call.product!==inputs.product)return false;
  const tools=m.receipts.filter(r=>r.work===job.id && r.kind==="tool");
  const row=unique(tools.filter(r=>r.status==="returned" && r.action===(call.kind==="study"?"study":"program")));
  if(!row?.input || !row.result || !timestamp(row.elapsedMs) || row.at<job.at || row.at+row.elapsedMs>job.finished)return false;
  for(const t of tools){
    if(t===row || call.kind==="skill" && t.status==="reused" && t.ref)continue;
    if(!timestamp(t.at) || t.input!==row.input)return false;
    if(t.status==="interrupted" && !t.result && t.at<=row.at)continue;
    if(t.status!=="reused" || t.action!==row.action || t.result!==row.result || t.at<row.at || t.at>job.finished)return false;
  }
  const submitted=read<Fields>(row.input),result=read<Fields>(row.result);
  if(submitted.question!==q.text || submitted.snapshot!==job.snapshot)return false;
  if(call.kind==="study"){
    const saved=read<Fields>(job.artifact);
    const {id,at,questionId,work,parent,overlapping,attempts,...actual}=saved;
    return work===job.id && parent===w.id && questionId===(job.question??w.id) && timestamp(at) &&
      at>=job.at && at<=job.finished && equal(unique(m.studies.filter(s=>s.id===id)),saved) &&
      equal(submitted,{...inputs,snapshot:job.snapshot}) && equal(actual,result);
  }
  if(typeof submitted.code!=="string" || !submitted.code || submitted.product!==call.product ||
    row.result!==job.artifact || result.status!=="COMPLETED" || result.as_of!==obs.as_of ||
    result.input!==obs.id || result.code_hash!==createHash("sha256").update(submitted.code).digest("hex"))return false;
  if(call.kind==="skill"){
    const skill=unique((m.skills??[]).filter(s=>s.name===call.name && s.version===call.version));
    const used=unique(tools.filter(r=>r.status==="reused" && r.ref));
    return !!skill && skill.status==="available" && skill.code===submitted.code && skill.source===result.code_hash &&
      used?.ref===skill.work && used.result===job.artifact && used.action===skill.name &&
      used.at>=row.at && used.at<=job.finished && equal(skill.inputs,submitted.inputs) &&
      equal(skill.signature,submitted.expected) && equal(skill.signature,result.signature);
  }
  if(call.fromMethod!==inputs.fromMethod || inputs.code!==submitted.code)return false;
  if(!call.fromMethod)return call.code===submitted.code;
  const prior=unique(m.work.filter(c=>c.id===call.fromMethod));
  return !call.code && prior?.state==="done" && prior.stage==="program" && !!prior.artifact &&
    !!prior.finished && prior.finished<=job.at && prior.inputs?.code===submitted.code &&
    read<Fields>(prior.artifact).code_hash===result.code_hash &&
    !m.views.some(v=>v.work===prior.parent && (v.withdrawn || v.scenario || v.corrections?.some(c=>c.effect!=="same") ||
      m.knowledge.some(k=>k.view===v.id && (k.withdrawn || k.reviewRequired))));
}

// Reconstruct the first assignment separately from the hash of its eventual study.
// Never substitute another successful sibling for a cancelled first assignment.
export function provenResearchQuestion(m:Mandate,w:Work,read:Read){
  const q=w.researchQuestion;
  if(!q)return true; // The original taskIdentity already binds the mandate question.
  if(!w.finished || !q.ref || !q.text.trim())return false;
  try{
    const jobs=m.work.filter(c=>c.parent===w.id && ["program","skill","research"].includes(c.stage??"") && c.inputs?.question);
    if(q.source==="tool")return !!jobs.length && jobs.every(c=>c.at>=jobs[0].at) && toolQuestion(m,w,jobs[0],read);
    if(q.source==="report" && w.artifact){
      const saved=read<Report>(w.artifact);
      if(saved.id!==q.ref || saved.work!==w.id || saved.revision!==w.revision || saved.at<w.at || saved.at>w.finished)return false;
      const answer=request(m,w,saved.at,read);
      return answer?.kind==="report" && answer.researchQuestion===q.text && answer.action===saved.action &&
        answer.claim===saved.claim && answer.counter===saved.counter && answer.invalidation===saved.invalidation;
    }
    const plan=m.questions.filter(x=>x.event==="plan:"+w.id);
    const topics=m.topicHistory?.filter(t=>t.work===w.id)??[];
    const topic=unique(topics.filter(x=>x.id===q.ref));
    const question=unique(plan.filter(x=>x.id===q.ref));
    const at=q.source==="plan"?question?.at:topic?.updated;
    if(!timestamp(at) || at<w.at || at>w.finished || jobs.some(c=>c.at<=at))return false;
    const answer=request(m,w,at,read);
    if(q.source==="plan")return question?.text===q.text && answer?.kind==="plan" && answer.questions.filter(t=>t===q.text).length===1;
    if(q.source!=="topic" || !topic || topic.question!==q.text || !answer ||
      (answer.kind!=="plan" && answer.kind!=="report") || answer.kind==="report" && answer.researchQuestion ||
      topics.some(t=>t.updated<at) || plan.some(t=>t.at<=at))return false;
    const focus=answer.topics.find(t=>w.topic && t.id===w.topic)??answer.topics.find(t=>t.status==="active")??answer.topics[0];
    return !!focus && (!focus.id || focus.id===topic.id) && focus.asset===topic.asset && focus.question===q.text;
  }catch{return false;}
}
