import type { AuditSource } from "./audit-source.ts";
import { disjointTrials, proofHash } from "./independence.ts";
import { frozenSample, methodSample, independentMethods, type MethodSample } from "./method-proof.ts";
import { auditPrograms } from "./program-evidence.ts";
import { comparisonAudit } from "./comparison-audit.ts";
import { auditResearch } from "./research-proof.ts";
import { auditTrials } from "./trial-registration.ts";

export function methodAudit(source:AuditSource,until:number,from=-Infinity){
  const m=source.mandate,reader={read:source.original};
  const views=m.views.filter(v=>v.at<until && !v.withdrawn && !v.scenario);
  const byWork=new Map(views.map(v=>[v.work,v]));
  const rows=m.knowledge.filter(k=>k.at<until);
  const used=rows.map(k=>{
    const prior=views.find(v=>v.id===k.view);
    const links=views.filter(v=>prior && v.work!==prior.work && v.at>k.at && v.uses.some(u=>u.ref===k.id));
    return {layer:k.evidence?.layer,domain:k.evidence?.domain,referenced:links.length>0,
      sameRevision:links.some(v=>v.revision===prior?.revision),
      adopted:links.some(v=>v.uses.some(u=>u.ref===k.id && u.use==="adopt" && u.reason.trim()))};
  });
  const programs=new Set<string>();
  let completed=0;
  const trace:MethodSample[]=[];
  const freezes:NonNullable<ReturnType<typeof frozenSample>>[]=[];
  for(const job of m.work){
    if(!job.parent || !job.artifact || !job.finished || job.finished>=until ||
      !["program","skill","research"].includes(job.stage??""))continue;
    if(job.stage==="program"){
      const report=reader.read<{code_hash:string;status:string}>(job.artifact);
      if(report.status==="COMPLETED"){
        programs.add(report.code_hash);
        completed++;
      }
    }
    const view=byWork.get(job.parent);
    if(!view)continue;
    const sample=methodSample(reader,m,view,job);
    if(sample)trace.push(sample);
    const freeze=frozenSample(reader,m,job.id);
    const parent=m.work.find(w=>w.id===job.parent);
    if(freeze && freeze.row.kind==="event" && freeze.row.at>=from && freeze.row.at<until &&
      freeze.sample.identity.started>=from && parent?.finished && parent.finished<=freeze.row.at)freezes.push(freeze);
  }
  const receipts=m.receipts.filter(r=>r.action==="冻结研究方法" && r.at>=from && r.at<until);
  const evidence=auditPrograms(m,receipts,reader.read);
  const trials=auditTrials(m,reader.read,from,until);
  const research=auditResearch(m,reader.read,from,until);
  const comparisons=comparisonAudit(source,from,until);
  const eligible=(f:typeof freezes[number])=>f.row.status==="frozen" && f.sample.qualified===true &&
    f.sample.negative===false && f.sample.stance==="adopt";
  const waiting:typeof freezes=[],pairs=[];
  for(const b of freezes.toSorted((a,b)=>a.sample.identity.started-b.sample.identity.started)){
    const index=waiting.findIndex(a=>eligible(a) && independentMethods(a.sample,b.sample,a.row.at));
    if(index<0){waiting.push(b);continue;}
    const a=waiting.splice(index,1)[0];
    pairs.push({first:a.sample.report,second:b.sample.report,firstMethod:a.row.result!,secondMethod:b.row.result!,
      tasks:proofHash([a.sample.work,a.sample.view,b.sample.work,b.sample.view]),
      method:b.sample.method,version:b.sample.version,signature:b.sample.signature,criterion:b.sample.criterion,
      status:b.row.status,stance:b.sample.stance,qualified:b.sample.qualified,negative:b.sample.negative});
  }
  const independent=research.eligibleSources===research.frozen && disjointTrials(freezes.map(({sample,row})=>({...sample,at:row.at}))) &&
    new Set(freezes.map(f=>f.sample.observation)).size===freezes.length;
  const sampleDigest=proofHash(freezes.map(({sample:s,row:r})=>proofHash([r.id,r.result,r.status,r.at,
    s.method,s.version,s.signature,s.criterion,s.input,s.observation,s.start,s.end,s.cutoff,s.stance,s.qualified,s.negative])).sort());
  return {used,completed,distinct:programs.size,trace,frozen:freezes.length,sampleDigest,pairs,independent,programs:evidence,trials,research,comparisons,
    unverifiedCount:receipts.length-freezes.length,
    unverified:receipts.length!==freezes.length || freezes.some(f=>!eligible(f)) || evidence.total!==evidence.verified,
    negative:freezes.some(f=>f.sample.negative) || receipts.some(r=>r.status==="negative"),
    rejected:receipts.some(r=>r.status==="rejected"),
    studies:m.studies.filter(s=>s.at<until).length};
}
