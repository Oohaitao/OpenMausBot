import type { Bar, Mandate, Observation, Question, Report, Work } from "../../shared/agency.ts";
import { evidenceReader } from "./evidence-domain.ts";
import { reviewBasis } from "./feedback.ts";
import { marketProof } from "./feedback-audit.ts";
import { verifiedRead } from "./review-evidence.ts";

type Assessment=NonNullable<Report["assessments"]>[number];
type Read=Parameters<typeof verifiedRead>[0];
export type ReviewProof={read:Read;known?:ReadonlySet<string>;reviewQuestion?:string;uses?:Report["uses"]};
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
function covers(sample:Sample,obs:Observation,index:number) {
  const row=obs.instruments[index];
  return row?.product.id===sample.product && sample.closes.every(close=>{
    const bars=row.data.bars?.filter(b=>b.close_at===close.close_at);
    return bars?.length===1 && bars[0].c===close.c && bars[0].t===close.t && bars[0].source===close.source &&
      bars[0].quote_unit===close.quote_unit && close.close_at<=bars[0].available_at && bars[0].available_at<=obs.as_of;
  });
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
  if(evidenceReader(m)(review??{work:w.id,uses:proof.uses??[],assessments:[a]})!=="live")return "domain";
  if(a.refs.includes("reviewResult")){
    // For a committed review, the original receipt above binds the result to the decision.
    return review || proof.reviewQuestion===q.id?undefined:"reference";
  }
  const samples=read<{samples:Sample[]}>(prior.outcome.evidence).samples;
  const cited=new Set<string>();
  for(const ref of a.refs){
    const match=/^(0|[1-9]\d*)\.bars$/.exec(ref);
    if(match){
      for(const sample of samples)if(covers(sample,obs,Number(match[1])))cited.add(sample.product);
      continue;
    }
    const job=m.work.find(row=>row.id===ref && row.parent===w.id);
    if(!job?.artifact || job.stage!=="evidence" || job.state!=="done" || job.revision!==w.revision ||
      !job.finished || review && job.finished>review.at || job.inputs?.sourceMode==="later")continue;
    const child=read<Observation>(job.artifact);
    if(!obs.id || child.origin!==obs.id || child.as_of!==obs.as_of ||
      child.scope.pool!==window.pool || child.scope.interval!==window.interval)continue;
    for(const sample of samples)if(child.instruments.some((_,i)=>covers(sample,child,i)))cited.add(sample.product);
  }
  return window.products.every(id=>cited.has(id))?undefined:"reference";
}
