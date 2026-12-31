import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { researchModel } from "./research-model.ts";
import type { Mandate, Observation, Receipt, Report, Work } from "../../shared/agency.ts";
import { sameCutoff, wakeWindow } from "./evidence-access.ts";
import type { Ledger } from "./ledger.ts";
import { modelAction, toolJob } from "./reasoning.ts";
import { proofHash } from "./independence.ts";
import { availableMethod, paperWork } from "./records.ts";
import { packetSnapshot, type Turn } from "./review-evidence.ts";
import { deniedExchange, recallRestrictions } from "./recall-visibility.ts";

type Read=Ledger["read"];
type Fields=Record<string,unknown>;
const unique=<T>(rows:T[])=>rows.length===1?rows[0]:undefined;
const timestamp=(n:unknown):n is number=>Number.isSafeInteger(n) && (n as number)>=0;

function request(m:Mandate,w:Work,at:number,read:Read,first=true){
  const rows=m.receipts.filter(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake" && r.at>=w.at && r.at<=at);
  const row=rows.at(-1);
  const rules=recallRestrictions(m);
  if(!row?.input || !row.result || row.status!=="received" || !timestamp(row.elapsedMs) || row.at+row.elapsedMs>at ||
    rows.slice(0,-1).some(r=>r.at>=row.at) || rules.hidden.has(w.id) || deniedExchange(row,rules))return;
  const input=read<{model:string;messages:Turn[]}>(row.input);
  const packet=packetSnapshot(input.messages),rev=unique(m.revisions.filter(r=>r.version===w.revision));
  if(!w.snapshot || !rev || !timestamp(row.at) || rev.at>w.at || !row.model?.model || row.source!=="api" ||
    row.model.model!==input.model || !researchModel(row,read) || !row.identityVersion ||
    packet.identity?.botId!==rev.profile.agent || packet.identity?.version!==row.identityVersion ||
    row.agent!=null && row.agent!==rev.profile.agent || packet.domain!==m.domain ||
    packet.researchQuestion!=null && (first || packet.researchQuestion!==w.researchQuestion?.text))return;
  const obs=read<Observation>(w.snapshot);
  if(!timestamp(obs.as_of) || !timestamp(obs.fetched_at) || obs.as_of>obs.fetched_at || obs.fetched_at*1000>row.at ||
    packet.observedAt!==obs.as_of || rev.profile.market?.pool!==obs.scope.pool || !equal(obs.scope,packet.scope))return;
  return {row,packet,obs,reply:read<Parameters<typeof modelAction>[0]>(row.result)};
}

type Assignment=NonNullable<ReturnType<typeof request>>;

function sourceMatches(m:Mandate,w:Work,job:Work,turn:Assignment,read:Read){
  const {obs:base,row,packet}=turn;
  const key=job.sourceSnapshot??job.snapshot!;
  const obs=read<Observation>(key);
  if(!timestamp(obs.as_of) || obs.as_of*1000>row.at)return false;
  if(job.sourceSnapshot){
    const product=job.inputs?.product;
    const instruments=obs.instruments.filter(i=>i.product.id===product);
    if(job.stage!=="program" || job.inputs?.saveAs || obs.instruments.length<=1 || instruments.length!==1)return false;
    const subset={...obs,origin:obs.id,instruments,scope:{...obs.scope,products:[product]}};
    if(!equal(read(job.snapshot!),{...subset,id:proofHash(subset)}))return false;
  }
  const source=job.inputs?.source;
  if(!source)return key===w.snapshot;
  if(typeof source!=="string" || !packet.access?.sources?.includes(source) || !sameCutoff(base,obs))return false;
  if(source==="wake.window")return key===w.wakeEvidence && wakeWindow(w,base,obs);
  const src=unique(m.work.filter(j=>j.id===source));
  const originals=(row as Receipt & {originals?:Record<string,string>}).originals;
  return !!src && src.stage==="evidence" && src.parent===w.id && src.revision===w.revision && src.state==="done" &&
    src.snapshot===w.snapshot && src.artifact===key && originals?.[source]===key &&
    timestamp(src.at) && timestamp(src.finished) && w.at<=src.at && src.at<=src.finished && src.finished<=row.at;
}

function toolQuestion(m:Mandate,w:Work,job:Work,read:Read,first=true){
  const q=first?w.researchQuestion!:{ref:job.id,text:job.task},inputs=job.inputs;
  if(!inputs || !timestamp(job.at) || !job.snapshot || !job.artifact || job.state!=="done" || job.id!==q.ref || job.question!==w.question ||
    job.revision!==w.revision || job.task!==q.text || inputs.question!==q.text || inputs.sourceMode==="later" ||
    !w.snapshot || !timestamp(job.finished) || job.at<w.at || job.at>job.finished || job.finished>w.finished! ||
    !unique(m.work.filter(c=>c.id===job.id)))return false;
  const turn=request(m,w,job.at,read,first);
  if(!turn || !sourceMatches(m,w,job,turn,read))return false;
  const obs=read<Observation>(job.snapshot);
  // A legacy measure in the same turn cannot prove or veto an independently recorded research request.
  const raw=turn.reply.toolCalls;
  const text=raw?.length?undefined:modelAction(turn.reply,m.domain);
  const jobs=text?(text.kind==="parallel"?text.jobs:[text]):raw!.filter(c=>["program","skill","study"].includes(c.name)).map(toolJob);
  const calls=jobs.filter(a=>a.kind==="program" || a.kind==="skill" || a.kind==="study");
  const call=first?calls[0]:unique(calls.filter(a=>a.kind===inputs.kind && a.question===q.text));
  if(!call || call.question!==q.text || call.kind!==inputs.kind ||
    job.stage!==(call.kind==="study"?"research":call.kind) ||
    calls.filter(a=>a.kind===call.kind && a.question===call.question).length!==1 ||
    Object.entries(call).some(([k,v])=>!equal(inputs[k],v)) ||
    call.source!==inputs.source || call.sourceMode!==inputs.sourceMode || call.product!==inputs.product)return false;
  const tools=m.receipts.filter(r=>r.work===job.id && r.kind==="tool");
  const row=unique(tools.filter(r=>r.status==="returned" && r.action===(call.kind==="study"?"study":"program")));
  if(!row?.input || !row.result || !timestamp(row.at) || !timestamp(row.elapsedMs) || row.at<job.at || row.at+row.elapsedMs>job.finished)return false;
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
  if(call.fromMethod!==inputs.fromMethod || inputs.code!==submitted.code ||
    !equal(call.saveAs?.inputs,submitted.inputs) || submitted.expected!=null)return false;
  if(!call.fromMethod)return call.code===submitted.code;
  const prior=unique(m.work.filter(c=>c.id===call.fromMethod));
  const shown=turn.packet.shown[call.fromMethod] as Fields|undefined;
  return !call.code && prior?.state==="done" && prior.stage==="program" && !!prior.artifact &&
    shown?.code===submitted.code && shown?.codeHash===result.code_hash &&
    !!prior.finished && prior.finished<=turn.row.at && prior.inputs?.code===submitted.code &&
    read<Fields>(prior.artifact).code_hash===result.code_hash &&
    !m.views.some(v=>v.work===prior.parent && (v.withdrawn || v.scenario || v.corrections?.some(c=>c.effect!=="same") ||
      m.knowledge.some(k=>k.view===v.id && (k.withdrawn || k.reviewRequired))));
}

// Reconstruct the first assignment separately from the hash of its eventual study.
// Never substitute another successful sibling for a cancelled first assignment.
export function provenResearchQuestion(m:Mandate,w:Work,read:Read){
  const q=w.researchQuestion;
  if(!q)return true; // The original taskIdentity already binds the mandate question.
  if(!timestamp(w.at) || !timestamp(w.finished) || w.finished<w.at || !q.ref || !q.text.trim())return false;
  try{
    const jobs=m.work.filter(c=>c.parent===w.id && ["program","skill","research"].includes(c.stage??"") && c.inputs?.question);
    const plan=m.questions.filter(x=>x.event==="plan:"+w.id);
    const topics=m.topicHistory?.filter(t=>t.work===w.id)??[];
    const earlier=(at:number)=>plan.some(x=>x.at<at) || topics.some(t=>t.updated<at);
    if(q.source==="tool")return !!jobs.length && !earlier(jobs[0].at) && jobs.every(c=>c.at>=jobs[0].at) &&
      toolQuestion(m,w,jobs[0],read);
    if(q.source==="report" && w.artifact){
      const saved=read<Report>(w.artifact);
      if(saved.id!==q.ref || saved.work!==w.id || saved.revision!==w.revision || saved.snapshot!==w.snapshot ||
        !timestamp(saved.at) || saved.at<w.at || saved.at>w.finished || jobs.some(j=>j.at<=saved.at))return false;
      const turn=request(m,w,saved.at,read);
      if(!turn || turn.reply.toolCalls?.length || earlier(turn.row.at))return false;
      // Read only question attribution. No order field is inferred or returned to the execution path.
      const answer=JSON.parse(turn.reply.text.trim().replace(/^```(?:json)?\s*|\s*```$/gi,""));
      return answer.kind==="report" && answer.researchQuestion?.trim()===q.text && answer.action===saved.action &&
        answer.claim.trim()===saved.claim && (answer.thesis??"").trim()===(saved.thesis??"") &&
        answer.counter===saved.counter && answer.invalidation===saved.invalidation;
    }
    const topic=unique(topics.filter(x=>x.id===q.ref));
    const question=unique(plan.filter(x=>x.id===q.ref));
    const at=q.source==="plan"?question?.at:topic?.updated;
    if(!timestamp(at) || at<w.at || at>w.finished || jobs.some(c=>c.at<=at))return false;
    const turn=request(m,w,at,read);
    if(!turn || earlier(turn.row.at))return false;
    const answer=modelAction(turn.reply,m.domain);
    if(q.source==="plan")return question===plan[0] && question?.text===q.text && answer.kind==="plan" && answer.questions.filter(t=>t===q.text).length===1;
    if(q.source!=="topic" || !topic || topic.question!==q.text || !answer ||
      (answer.kind!=="plan" && answer.kind!=="report") || answer.kind==="report" && answer.researchQuestion ||
      answer.kind==="plan" && plan.some(t=>t.at<=at))return false;
    const focus=answer.topics.find(t=>w.topic && t.id===w.topic)??answer.topics.find(t=>t.status==="active")??answer.topics[0];
    return !!focus && (!focus.id || focus.id===topic.id) && focus.asset.trim().toUpperCase()===topic.asset && focus.question===q.text;
  }catch{return false;}
}

// A valid question can be unrooted. A reproducible program can have simulation dependencies.
// Neither condition permits promotion to a live-domain comparison.
export function methodSources(m:Mandate,r:Receipt,read:Read){
  const w=unique(m.work.filter(w=>w.id===r.work)),job=unique(m.work.filter(c=>c.id===r.ref));
  const from=job?.inputs?.fromMethod;
  const prior=typeof from==="string"?unique(m.work.filter(c=>c.id===from)):undefined;
  const unavailablePrior=!!from && (!prior || prior.stage!=="program" || prior.state!=="done" || !availableMethod(m,prior));
  const paper=!!w && paperWork(m,w.id);
  let assigned=false;
  if(w && job && job.parent===w.id && w.finished && w.finished<=r.at){
    try{assigned=toolQuestion(m,w,job,read,false);}catch{ /* A missing original cannot verify the assignment. */ }
  }
  return {paper,unavailablePrior,assigned,eligible:assigned && w?.state==="done" &&
    !w.revisit && !w.scenario && !paper && !unavailablePrior};
}

export function auditResearch(m:Mandate,read:Read,from:number,until:number){
  const counts={total:0,verified:0,unrooted:0,paperLinked:0,cancelled:0,frozen:0,assignedMethods:0,paperMethods:0,unavailablePrior:0,eligibleSources:0};
  const keys:string[]=[];
  for(const w of m.work){
    const q=w.researchQuestion;
    if(!q || !w.finished || w.finished<from || w.finished>=until)continue;
    const verified=provenResearchQuestion(m,w,read);
    const root=unique(m.questions.filter(question=>question.id===w.question));
    const rooted=!!root && !root.mergedInto,paper=paperWork(m,w.id);
    counts.total++;
    if(verified)counts.verified++;
    if(!rooted)counts.unrooted++;
    if(paper)counts.paperLinked++;
    if(w.state==="cancelled")counts.cancelled++;
    const turns=m.receipts.filter(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake" && r.at<=w.finished! ||
      q.source==="tool" && r.work===q.ref && r.kind==="tool" && r.at<=w.finished!)
      .map(r=>[r.id,r.at,r.input,r.result,r.status]);
    keys.push(proofHash([w.id,w.revision,w.snapshot,w.finished,w.state,w.question,q.source,q.ref,q.text,verified,rooted,paper,turns]));
  }
  for(const r of m.receipts){
    if(r.action!=="冻结研究方法" || r.at<from || r.at>=until)continue;
    const {paper,unavailablePrior,assigned,eligible}=methodSources(m,r,read);
    counts.frozen++;
    if(assigned)counts.assignedMethods++;
    if(paper)counts.paperMethods++;
    if(unavailablePrior)counts.unavailablePrior++;
    if(eligible)counts.eligibleSources++;
    keys.push(proofHash([r.id,r.ref,r.result,paper,unavailablePrior,assigned,eligible]));
  }
  return {...counts,digest:proofHash(keys.sort())};
}
