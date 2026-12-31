import { isDeepStrictEqual as same } from "node:util";
import { researchModel } from "./research-model.ts";
import type { Observation, Receipt, Report } from "../../shared/agency.ts";
import type { AuditSource } from "./audit-source.ts";
import { marketProof } from "./feedback-audit.ts";
import { proofHash } from "./independence.ts";
import { comparisonEvidence, frozenComparison, lossVersion, type FrozenComparison } from "./quality-comparison.ts";

const originalFields=["id","work","revision","at","snapshot","action","risk","reviewWindow","uses","counter",
  "invalidation","thesis","claim","next","assessments"] as const;
const unique=<T>(xs:T[])=>xs.length===1?xs[0]:undefined;
const natural=(n:unknown):n is number=>typeof n==="number" && Number.isSafeInteger(n) && n>=0;

// Keep the original cost-v1 report intact. Check the underlying inputs even for a trial
// subsequently excluded by its question identity, correction history or settlement time.
export function comparisonChecks(source:AuditSource,r:Receipt,until:number){
  const checks={policy:false,inputs:false,groups:false,windows:false,reports:false,verified:false,settled:false,notDue:false,beyondHead:false};
  try{
    const m=source.mandate;
    const w=unique(m.work.filter(x=>x.id===r.work)),v=unique(m.views.filter(x=>x.id===r.ref));
    if(!w?.artifact || !w.snapshot || !r.result || !v || r.at>=until || r.kind!=="event" ||
       r.action!=="冻结独立对照口径" || r.status!=="frozen")return checks;
    const {criteria,freeze:f}=source.original<{criteria:unknown;freeze:FrozenComparison}>(r.result);
    checks.policy=!!criteria && f.policy===lossVersion && proofHash(criteria)===lossVersion;
    const o=source.original<Observation>(w.snapshot);
    const models=m.receipts.filter(c=>c.work===w.id && c.kind==="model" && c.trigger!=="intake" && c.at<=r.at);
    const expected=comparisonEvidence(m,w,v,o,models);
    checks.inputs=f.input===proofHash(o.instruments.map(i=>[i.product.id,i.data])) && o.as_of===f.cutoff;
    checks.groups=!!expected && same(w.context,o.scope) && f.group===expected.group &&
      same(v.risk?.accountGrant,o.accountGrant) && models.every(c=>c.status==="received" && researchModel(c,source.original) &&
        natural(c.at) && natural(c.elapsedMs) && w.at<=c.at && c.at+c.elapsedMs<=v.at);
    const window=v.reviewWindow;
    checks.windows=!!window && !!expected && f.from===expected.from && f.until===expected.until &&
      f.from*1000<=v.at && v.at<=r.at && r.at<f.until*1000 && same(f.required,expected.required) &&
      new Set(window.products).size===window.products.length && [f.from,f.until,f.cutoff,window.interval,window.bars].every(natural);
    const report=source.original<Report>(w.artifact);
    checks.reports=v.work===w.id && w.revision===v.revision && v.id===f.view && w.artifact===r.input && r.input===f.report &&
      v.snapshot===w.snapshot && ["wait","hold"].includes(v.action) && f.counter===proofHash([v.counter,v.invalidation]) &&
      originalFields.every(key=>same(report[key],v[key]));
    const rev=unique(m.revisions.filter(c=>c.version===w.revision));
    if(!checks.policy || !checks.inputs || !checks.groups || !checks.windows || !checks.reports ||
      w.state!=="done" || !natural(w.finished) || !natural(w.at) || !natural(v.at) || !natural(r.at) ||
      w.at>v.at || v.at>w.finished || w.finished>r.at || v.withdrawn || v.scenario ||
      v.corrections?.some(c=>c.effect!=="same") || !rev || rev.at>w.at || rev.profile.until!=null && r.at>=rev.profile.until ||
      m.revisions.some(c=>c.version>w.revision && c.at<=r.at) || !unique(m.receipts.filter(c=>c.id===r.id)) ||
      !unique(m.questions.filter(q=>q.id===w.question)) || w.original && !unique(m.views.filter(v=>v.id===w.original)) ||
      !frozenComparison(m,w,v,o,source.original))return checks;
    checks.verified=true;
    checks.notDue=f.until*1000>=until;
    checks.beyondHead=!checks.notDue && m.updated<f.until*1000;
    checks.settled=!checks.notDue && !checks.beyondHead && !!v.outcome && v.outcome.assessedAt<until && marketProof(source,v,(until-1)/1000);
  }catch{ /* Missing or corrupt evidence stays in the denominator. */ }
  return checks;
}

export function comparisonAudit(source:AuditSource,from:number,until:number){
  const rows=source.mandate.receipts.filter(r=>r.action==="冻结独立对照口径" && r.at>=from && r.at<until);
  const counts={total:rows.length,policy:0,inputs:0,groups:0,windows:0,reports:0,verified:0,settled:0,notDue:0,beyondHead:0};
  const signatures=rows.map(r=>{
    const checks=comparisonChecks(source,r,until);
    for(const k of Object.keys(checks) as (keyof typeof checks)[])if(checks[k])counts[k]++;
    return proofHash([r.id,r.work,r.ref,r.input,r.result,r.at,...Object.values(checks)]);
  });
  return {...counts,digest:proofHash(signatures.sort())};
}
