import type { Bar, Mandate, Observation, Question, Report, Work } from "../../shared/agency.ts";
import { evidenceReader } from "./evidence-domain.ts";
import { checkReviewWindows, reviewBasis, sawDecision } from "./feedback.ts";
import { checkReportReferences } from "./references.ts";
import { marketProof } from "./feedback-audit.ts";
import { recordedReport, verifiedRead } from "./review-evidence.ts";
import { sameCutoff } from "./evidence-access.ts";

type Assessment=NonNullable<Report["assessments"]>[number];
type Read=Parameters<typeof verifiedRead>[0];
type Fields=Record<string,unknown>;
export type ReviewProof={read:Read;known?:ReadonlySet<string>;reviewQuestion?:string;uses?:Report["uses"];
  assessments?:Report["assessments"];shown?:Fields};
type Link={prior:string;source:string;snapshot:string;due:number;basis:ReturnType<typeof reviewBasis>;
  checkedAt:number;assessment:string;result:string;refs:string[];revision:number;work:string};
type Sample={product:string;closes:Bar[]};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);

function intact(m:Mandate,v:Report,read:Read) {
  const w=m.work.find(row=>row.id===v.work);
  if(!w?.artifact || !w.finished || w.finished<v.at || w.state!=="done" || w.revision!==v.revision ||
    w.parent || w.stage || w.once || w.revisit || w.scenario || !v.snapshot || w.snapshot!==v.snapshot)return false;
  const original=read<Report>(w.artifact);
  const fields=["id","work","at","revision","snapshot","claim","thesis","counter","invalidation","action","uses","assessments"] as const;
  const window=original.reviewWindow;
  return fields.every(f=>same(original[f],v[f])) && window?.until===v.reviewWindow?.until &&
    window?.pool===v.reviewWindow?.pool && window?.interval===v.reviewWindow?.interval &&
    window?.bars===v.reviewWindow?.bars && same(window?.products,v.reviewWindow?.products);
}

function recorded(m:Mandate,w:Work,prior:Report,review:Report,a:Assessment,obs:Observation,read:Read) {
  const receipts=m.receipts.filter(r=>r.work===w.id && r.kind==="event" && r.action==="原判断复核" && r.ref===prior.id);
  const [r]=receipts;
  if(receipts.length!==1 || !r.result || r.input!==w.artifact || r.status!==a.result || r.at<review.at ||
    !intact(m,review,read) || obs.as_of*1000>review.at)return false;
  const link=read<Link>(r.result);
  return link.prior===prior.id && link.source===prior.work && link.snapshot===prior.snapshot &&
    link.due===prior.reviewWindow?.until && same(link.basis,reviewBasis(prior,obs)) && link.checkedAt===obs.as_of &&
    link.assessment===review.id && link.work===w.id && link.revision===w.revision &&
    link.result===a.result && same(link.refs,a.refs);
}

// A field name only identifies a series in this specific observation. A later
// correction or a different product at the same index is not the settled series.
function covers(sample:Sample,obs:Observation,index:number,visible:unknown) {
  const row=obs.instruments[index];
  const supplied=(visible as {last?:Bar[]}|undefined)?.last;
  if(row?.product.id!==sample.product || !row.data.bars || !Array.isArray(supplied))return false;
  return [row.data.bars,supplied].every(series=>sample.closes.every(close=>{
    const bars=series.filter(b=>b.close_at===close.close_at);
    return bars.length===1 && bars[0].c===close.c && bars[0].t===close.t && !!close.source &&
      bars[0].source===close.source && bars[0].quote_unit===close.quote_unit &&
      bars[0].available_at===close.available_at && close.close_at<=close.available_at && close.available_at<=obs.as_of;
  }));
}

// The short-window encoding is also a model-visible result. A directory,
// deferred series, or the unabridged child artifact alone grants no coverage.
function childSeries(value:unknown,child:Observation,id:string):Fields {
  const result=value as {kind:string;ref:string;status:string;data?:Fields;as_of?:number;interval?:number;
    window?:{product:string;as_of:number;interval:number;
      series?:{bars?:{constants:Fields;columns:string[];values:unknown[][]}}}}|undefined;
  if(result?.ref!==id || result.kind!=="evidence" || result.status!=="done")return {};
  const compact=result.window;
  if(!compact)return result.as_of===child.as_of && result.interval===child.scope.interval?result.data??{}:{};
  const bars=compact.series?.bars;
  if(!bars || compact.as_of!==child.as_of || compact.interval!==child.scope.interval || child.instruments.length!==1 ||
    compact.product!==child.instruments[0].product.id || new Set(bars.columns).size!==bars.columns.length ||
    bars.columns.some(key=>Object.hasOwn(bars.constants,key)) || bars.values.some(row=>row.length!==bars.columns.length))return {};
  return {"0.bars":{last:bars.values.map(values=>({...bars.constants,
    ...Object.fromEntries(bars.columns.map((key,i)=>[key,values[i]]))}))}};
}

function recordedFields(m:Mandate,w:Work,at:number,read:Read,obs:Observation){
  const row=m.receipts.findLast(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake");
  const reports=m.views.filter(v=>v.work===w.id);
  const saved=reports[0];
  if(!row || row.at>at || reports.length!==1 || saved.withdrawn || row.at>saved.at)return;
  const replay=recordedReport(m,w,row,read);
  if(!replay)return;
  const {answer,shown}=replay;
  const fields=["action","thesis","claim","counter","invalidation","uses","assessments"] as const;
  if(!fields.every(key=>same(answer[key],saved[key])))return;
  const focus=(shown.reviewResult as {question?:string}|undefined)?.question;
  checkReportReferences(m,w,answer,new Set(Object.keys(shown)));
  checkReviewWindows(m,answer.assessments,obs,focus,shown);
  return shown;
}

export function outcomeProof(m:Mandate,q:Question,prior:Report,a:Assessment,review:Report|undefined,
  reviewer:Work|undefined,proof:ReviewProof) {
  const read=verifiedRead(proof.read);
  const w=review?m.work.find(row=>row.id===review.work):reviewer;
  if(!w?.snapshot || w.revisit || w.once || w.scenario || w.stage || w.parent || w.id===prior.work ||
    w.revision!==prior.revision || reviewer && reviewer.revision!==prior.revision)return "scope";
  if(!a.reason.trim() || a.gap || !["refuted","supported"].includes(a.result) || !a.refs.length ||
    !prior.outcome?.evidence || !prior.reviewWindow || q.at<prior.outcome.assessedAt)return "original";
  if(!review && (!proof.known?.has(a.ref) || a.refs.some(ref=>!proof.known!.has(ref))))return "reference";
  const obs=read<Observation>(w.snapshot);
  const window=prior.reviewWindow;
  if(!Number.isSafeInteger(obs.as_of) || obs.as_of*1000+999<q.at || reviewBasis(prior,obs)?.kind!=="market" ||
    !window.products.every(id=>obs.scope.products.includes(id)))return "scope";
  if(!intact(m,prior,read) || !marketProof({original:read},prior,obs.as_of))return "original";
  if(review && !recorded(m,w,prior,review,a,obs,read))return "receipt";
  const assessments=proof.assessments??[a];
  if(!review && (assessments.filter(item=>item.ref===q.id || item.ref===prior.id).length!==1 ||
    assessments.some(item=>!proof.known?.has(item.ref) || item.refs.some(ref=>!proof.known?.has(ref)))))return "reference";
  if(evidenceReader(m)(review??{work:w.id,uses:proof.uses??[],assessments})!=="live")return "domain";
  const shown=review?recordedFields(m,w,review.at,read,obs):proof.shown??
    (w.state==="done" && w.finished?recordedFields(m,w,w.finished,read,obs):undefined);
  if(!shown)return "receipt";
  if(!sawDecision(prior,q.id,shown))return "reference";
  if(a.refs.includes("reviewResult")){
    const result=shown.reviewResult as {question?:string;readBeforeAssessment?:string;decisionAt?:number;outcome?:Report["outcome"]}|undefined;
    return (review || proof.reviewQuestion===q.id) && result?.question===q.id && !result.readBeforeAssessment &&
      result.decisionAt===prior.at && same(result.outcome,prior.outcome)?undefined:"reference";
  }
  const samples=read<{samples:Sample[]}>(prior.outcome.evidence).samples;
  const cited=new Set<string>();
  for(const ref of a.refs){
    const match=/^(0|[1-9]\d*)\.bars$/.exec(ref);
    if(match){
      for(const sample of samples)if(covers(sample,obs,Number(match[1]),shown[ref]))cited.add(sample.product);
      continue;
    }
    const job=m.work.find(row=>row.id===ref && row.parent===w.id);
    if(!job?.artifact || job.stage!=="evidence" || job.state!=="done" || job.revision!==w.revision ||
      !job.finished || review && job.finished>review.at || job.inputs?.sourceMode==="later")continue;
    const child=read<Observation>(job.artifact);
    if(job.snapshot!==w.snapshot || !sameCutoff(obs,child) || child.scope.interval!==window.interval)continue;
    const fields=childSeries(shown[ref],child,job.id);
    for(const sample of samples)if(child.instruments.some((_,i)=>covers(sample,child,i,fields[i+".bars"])))cited.add(sample.product);
  }
  return window.products.every(id=>cited.has(id))?undefined:"reference";
}
