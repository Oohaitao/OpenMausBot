import { expect, it } from "vitest";
import { auditSource } from "./audit-source.ts";
import { comparisonAudit, comparisonChecks } from "./comparison-audit.ts";

const db=process.env.OMB_L4_AUDIT_DB;
const from=Date.parse("2026-12-20T00:00:00Z"),until=Date.parse("2026-12-29T00:00:00Z");

it.runIf(db)("recomputes all committed comparison groups before checking provenance and settlement",()=>{
  const s=auditSource(db!);
  expect(comparisonAudit(s,from,until)).toMatchObject({
    total:52,policy:52,inputs:52,groups:52,windows:52,reports:52,verified:49,settled:48,notDue:0,beyondHead:0,
  });
  // The last settlement was received after the interval. The live head has
  // since advanced, but this report must still stay out of the settled count.
  const last=s.mandate.receipts.findLast(r=>r.at<until && r.action==="冻结独立对照口径")!;
  const later=s.mandate.views.find(v=>v.id===last.ref)!.outcome!.assessedAt;
  expect(later).toBeGreaterThan(until);
  expect(comparisonChecks(s,last,until)).toMatchObject({verified:true,settled:false});
  expect(comparisonChecks(s,last,later+1).settled).toBe(true);
});

it.runIf(db)("rejects changes to scope, policy, grant or statements and observes the exclusive cutoff",()=>{
  const s=auditSource(db!),m=s.mandate;
  const r=m.receipts.find(r=>r.action==="冻结独立对照口径" && comparisonChecks(s,r,until).settled)!;
  const w=m.work.find(w=>w.id===r.work)!,v=m.views.find(v=>v.id===r.ref)!;
  const check=(ledger=m,original=s.original)=>comparisonChecks({...s,mandate:ledger,original},r,until);
  expect(comparisonChecks(s,r,v.outcome!.assessedAt)).toMatchObject({verified:true,settled:false});
  expect(comparisonChecks(s,r,v.outcome!.assessedAt+1).settled).toBe(true);
  const changed={...w,context:{...w.context!,lookback:w.context!.lookback+1}};
  expect(check({...m,work:m.work.map(x=>x===w?changed:x)})).toMatchObject({groups:false,verified:false,settled:false});
  const edited=(patch:Partial<typeof v>)=>check({...m,views:m.views.map(x=>x===v?{...v,...patch}:x)});
  expect(edited({counter:"other"})).toMatchObject({reports:false,verified:false});
  expect(edited({claim:"other"})).toMatchObject({reports:false,verified:false});
  expect(edited({reviewWindow:{...v.reviewWindow!,bars:v.reviewWindow!.bars+1}})).toMatchObject({windows:false,verified:false});
  expect(edited({risk:{...v.risk!,modeState:{...v.risk!.modeState!,grantRevision:-1}}}).verified).toBe(false);
  expect(check({...m,receipts:[...m.receipts,r]}).verified).toBe(false);
  const changedPolicy=<T,>(key:string):T=>{
    const v=s.original<T>(key);
    if(key===r.result)Object.assign(v as object,{criteria:{version:"cost-v1"}});
    return v;
  };
  expect(check(m,changedPolicy)).toMatchObject({policy:false,verified:false});
});
