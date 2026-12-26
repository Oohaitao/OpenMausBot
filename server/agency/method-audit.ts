import type { AuditSource } from "./audit-source.ts";
import { frozenSample, methodSample, independentMethods, type MethodSample } from "./method-proof.ts";

export function methodAudit(source:AuditSource,until:number){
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
    if(freeze && freeze.row.at<until)freezes.push(freeze);
  }
  const pairs=freezes.flatMap(b=>{
    const a=freezes.findLast(a=>independentMethods(a.sample,b.sample,a.row.at) && a.sample.qualified);
    if(!a)return [];
    return [{first:a.row.id,second:b.row.id,stance:b.sample.stance,qualified:b.sample.qualified,
      negative:b.sample.negative,criterion:b.sample.criterion}];
  });
  return {used,completed,distinct:programs.size,trace,frozen:freezes.length,pairs,
    studies:m.studies.filter(s=>s.at<until).length};
}
