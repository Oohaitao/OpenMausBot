import { expect, it } from "vitest";
import { accounting } from "./accounting.ts";
import { auditSource } from "./audit-source.ts";
import { costAudit } from "./cost-audit.ts";
import { lossVerdict } from "./gain-audit.ts";
import { indexUsage, joinedRequests, requestSpend } from "./request-accounting.ts";
import { comparisonEvidence, frozenComparison, lossVersion, pairedLoss, scoutGate, type QualityCost } from "./quality-comparison.ts";

it("requires measured scout costs, strict savings, and critical coverage without a single miss",()=>{
  const baseline={S:10,C:100,p:0.5,critical:1,missed:0};
  expect(scoutGate(baseline)).toEqual({cost:60,expand:true,reason:"eligible"});
  for(const sample of [undefined,{...baseline,S:NaN},{...baseline,p:0.9},{...baseline,critical:0},
    {...baseline,missed:1},{...baseline,S:-1},{...baseline,p:-1}]){
    expect(scoutGate(sample).expand).toBe(false);
  }
});

it("keeps a paired loss separate from the quality, evidence and cost gates",()=>{
  const candidate=(id:string,start:number):QualityCost=>({
    freeze:{at:(start+2)*1000,policy:lossVersion,from:start,until:start+10,input:id,counter:id,view:id,
      cutoff:start,required:["bars"],report:id,group:"same",task:{scope:"same",started:start*1000,
        event:id,work:id,origin:undefined,roots:[id],question:id,topic:undefined,mandate:"same"}},
    tokens:500,usd:0.1,elapsedMs:1000,tools:2,memoryCalls:2,manual:0,duplicates:0,recurrences:0,failures:0,
    settledAt:(start+11)*1000,quality:true,freshCounterexample:true});
  const old={...candidate("old",10),tokens:750,tools:3,duplicates:1};
  const next=candidate("new",30);
  const delta=pairedLoss(old,next)!;
  expect(delta).toMatchObject({D:250,tools:1,duplicates:1,expand:true});
  expect(lossVerdict(delta)).toBe("eligible");
  for(const missing of [{timeMs:null},{D:null},{expand:false},{usd:NaN}])
    expect(lossVerdict({...delta,...missing})).toBe("PENDING_OBSERVATION");
  expect(lossVerdict({...delta,usd:null})).toBe("eligible");
  for(const regression of [{D:0},{D:-1},{quality:false},{duplicates:-1},{manual:-1},{failures:-1}])
    expect(lossVerdict({...delta,...regression})).toBe("REJECT_NEGATIVE_GAIN");
  expect(lossVerdict({...delta,duplicates:0})).toBe("eligible");
  for(const change of [{tokens:800},{tokens:null},{quality:false},{manual:1},{failures:1},
    {memoryCalls:3},{recurrences:1},{elapsedMs:null},{tools:4}]){
    const result=pairedLoss(old,{...next,...change})!;
    expect(result.expand).toBe(false);
    expect(lossVerdict(result)).not.toBe("eligible");
  }
  for(const change of [{duplicates:1},{usd:null},{freshCounterexample:false}]){
    const result=pairedLoss(old,{...next,...change})!;
    expect(result.expand).toBe(true);
    expect(lossVerdict(result)).toBe("eligible");
  }
  expect(lossVerdict(pairedLoss(old,{...next,usd:0.2})!)).toBe("REJECT_NEGATIVE_GAIN");
  for(const change of [{from:19},{input:"old"},{policy:"late"},{required:[]},{group:"cheaper"},
    {task:{...next.freeze.task,origin:"old"}},{task:{...next.freeze.task,question:"old"}}])
    expect(pairedLoss(old,{...next,freeze:{...next.freeze,...change}})).toBeUndefined();
  expect(pairedLoss(old,candidate("same",20))).toBeUndefined();
});

it("does not promote a list price to reported cost or merge it with a provider receipt",()=>{
  const sample={at:12,input:100,output:10,costUsd:0.04,costSource:"estimated" as const,investment:{receipt:"meter"}};
  expect(indexUsage([sample,{...sample,costSource:"reported"}]).conflicts).toBe(1);
});

const db=process.env.OMB_L4_AUDIT_DB;
const from=Date.parse("2026-12-26T15:39:26Z"),until=Date.parse("2026-12-26T17:49:08Z");
it.runIf(db)("ignores later administrative cancellation only with a completed in-window investigation",()=>{
  const source=auditSource(db!),m=source.mandate;
  const event=m.receipts.find(r=>r.at>=from && r.at<until && r.status==="attention")!;
  const original=m.receipts.find(r=>r.id===event.ref)!;
  const origin=m.work.find(w=>w.id===original.work)!;
  expect(original.status).toBe("blocked");
  expect(costAudit(source,from,until).summary.crosses).toBe(0);
  if(origin.state!=="cancelled" || !origin.finished || origin.finished<until)return;
  const withoutLink={...m,receipts:m.receipts.filter(r=>r!==event)};
  expect(costAudit({...source,mandate:withoutLink},from,until).summary.crosses).toBeGreaterThan(0);
  const tool=m.receipts.find(r=>r.work===origin.id && r.kind==="tool")!;
  const outside={...m,receipts:m.receipts.map(r=>r===tool?{...tool,at:until,startedAtMs:until}:r)};
  expect(costAudit({...source,mandate:outside},from,until).summary.crosses).toBeGreaterThan(0);
});
it.runIf(db)("counts all calls exactly once including the blocked origin and overlapping investigation",()=>{
  const source=auditSource(db!);
  const audit=costAudit(source,from,until);
  const usage=source.usage(from,until).map(row=>({...row,costSource:"estimated" as const,costUsd:0.125}));
  const spend=requestSpend(joinedRequests(source.mandate,from,until,indexUsage(usage)).rows);
  expect(spend).toMatchObject({estimatedUsd:1.875,estimatedRequests:15,reportedUsd:null,unknownCost:15,costUsd:null});
  expect(audit.checked).toBe(86);
  expect(audit.chain).toMatchObject({
    all:{requests:15,input:207428,output:7293,tokens:214721,unknownUsage:0,measuredMs:209118,
      unknownCost:15,reportedUsd:null,costUsd:null},
    correction:{requests:4,tokens:61944},attention:{requests:6,tokens:106385},
    intersection:{requests:1,tokens:17467},union:{requests:9,tokens:150862},
    cache:{subsequent:12,reported:12,hits:12,cachedInput:158753,denominator:185786},
    failed:{requests:0},retry:{requests:0},unconfirmed:{requests:0},scout:{requests:0},auxiliary:{requests:0}});
  expect(audit.integrity).toMatchObject({invalid:0,conflicts:0,missingMonths:[],unmatched:0,orphans:0,unverified:0});
  expect(audit.summary).toMatchObject({problems:2,effective:2,solved:0,waiting:2,perResult:107360.5});
  expect(audit.results.map(r=>[r.works,r.spend.tokens,r.citations,r.stats.meteredInvocations,r.silent,
    r.stats.blocks,r.stats.recurrences,r.stats.sent,r.stats.duplicateReads])).toEqual([
    [2,191609,[8],10,1,1,1,0,0],[1,23112,[3],3,1,0,0,0,0]]);
  expect(audit.strata).toHaveLength(2);
  expect(audit.comparison).toMatchObject({candidates:0,pairs:[]});
  const totals=accounting([source.mandate],from,until,source.usage(from,until));
  expect(totals.byWork.map(w=>w.tokens)).toEqual([85224,106385,23112]);
  expect(totals.chain).toEqual(audit.chain);
  expect(totals.triage).toMatchObject({scans:2,applicable:0,bypass:2});
});

it.runIf(db)("preserves a crossing chain, an immature market result and a zero-result denominator",()=>{
  const source=auditSource(db!);
  const split=Date.parse("2026-12-26T17:24:00Z");
  const a=costAudit(source,from,split),b=costAudit(source,split,until);
  expect(a.summary).toMatchObject({total:85224,effective:0,crosses:1,perResult:null});
  expect(b.summary).toMatchObject({total:129497,crosses:1,perResult:null});
  const before=costAudit(source,from,Date.parse("2026-12-26T17:30:06Z"));
  expect(before.summary).toMatchObject({pending:1,effective:0,perResult:null});
  expect(costAudit(source,from,before.until+1).summary.waiting).toBe(1);
  const edge=Date.parse(source.usage(from,until)[0].endedAt!)+1;
  const after=costAudit(source,edge,until);
  expect(after.chain.all).toMatchObject({requests:14,unknownUsage:0});
  expect(after.integrity.unmatched).toBe(0);
  expect(()=>source.usageWindow(until,from)).toThrow("Invalid UTC window");
});

it.runIf(db)("does not count three decisions for one problem as independent or settle before its last outcome",()=>{
  const source=auditSource(db!);
  const start=Date.parse("2026-12-26T09:00:00Z"),edge=Date.parse("2026-12-26T10:50:01Z");
  const before=costAudit(source,start,edge),after=costAudit(source,start,edge+1);
  expect(before.summary).toMatchObject({judgments:5,judged:3,waiting:2,pending:1,effective:2,perResult:null});
  expect(after.summary).toMatchObject({judgments:5,judged:3,waiting:3,pending:0,effective:3,perResult:null});
  expect(before.results.find(r=>r.judgments===3)).toMatchObject({verified:3,outcome:"pending",observed:false});
  expect(after.results.find(r=>r.judgments===3)).toMatchObject({verified:3,outcome:"verified_wait",observed:true});
  const partial=costAudit(source,Date.parse("2026-12-26T10:25:00Z"),Date.parse("2026-12-26T10:45:00Z"));
  expect(partial.summary).toMatchObject({judgments:3,judged:1,problems:2,crosses:1,effective:0,perResult:null});
  expect(partial.results.some(r=>r.stats.toolReceipts===1 && r.spend.requests===0)).toBe(true);
});

it.runIf(db)("detects conflicting usage and misplaced links without discarding separate invocation IDs",()=>{
  const source=auditSource(db!),m=source.mandate;
  const [a,b,...rest]=source.usage(from,until);
  const duplicates=indexUsage([a,a,{...a,input:a.input+1},b,...rest]);
  expect(duplicates.duplicates).toBe(2);
  expect(duplicates.conflicts).toBe(1);
  const joined=joinedRequests(m,from,until,duplicates);
  expect(requestSpend(joined.rows).tokens).toBe(214721);
  const swapped={...a,investment:{...a.investment!,work:"mismatch"}};
  const mismatch=joinedRequests(m,from,until,indexUsage([swapped,b,...rest]));
  expect(mismatch).toMatchObject({invalid:1,unmatched:1,orphans:1});
  expect(requestSpend(mismatch.rows).unknownUsage).toBe(1);
  const several=indexUsage([{...b,investment:a.investment},a]);
  expect(several.linked.get(a.investment!.receipt)?.length).toBe(2);
  const calls=joinedRequests(m,from,until,several).rows.filter(r=>r.sample);
  expect(calls.length).toBe(2);
  expect(new Set(calls.map(r=>r.key)).size).toBe(2);
  expect(requestSpend(calls).tokens).toBe(a.input+a.output+b.input+b.output);
});

it.runIf(db)("keeps paid calls with a pending receipt unconfirmed and never marks the historical sample as frozen",()=>{
  const source=auditSource(db!),m=source.mandate;
  const start=Date.parse("2026-12-20T00:00:00Z");
  const x=accounting([m],start,until,source.usage(start,until));
  expect(x.chain.unconfirmed.requests).toBeGreaterThan(0);
  expect(x.chain.failed.unknownUsage).toBeGreaterThan(0);
  expect(x.chain.retry.requests).toBeGreaterThan(0);
  expect(x.chain.all.costUsd).toBeNull();
  const v=m.views.filter(r=>r.at>=from && r.at<until).at(-1)!;
  const w=m.work.find(r=>r.id===v.work)!;
  const obs=source.original<import("../../shared/agency.ts").Observation>(v.snapshot!);
  const models=m.receipts.filter(r=>r.kind==="model" && r.work===v.work);
  expect(!!comparisonEvidence(m,w,v,obs,models)).toBe(true);
  expect(frozenComparison(m,w,v,obs,source.original)).toBeUndefined();
});

it.runIf(db)("separates an earlier failed transport attempt from a successful cached prefix",()=>{
  const audit=costAudit(auditSource(db!),Date.parse("2026-12-26T10:25:00Z"),Date.parse("2026-12-26T10:45:00Z"));
  expect(audit.chain.cache).toMatchObject({subsequent:8,reported:0,hits:0,zeroHits:0,unreported:8});
  expect(audit.chain.retry.requests).toBeGreaterThan(0);
});

it.runIf(db)("counts the entire blocked work once even if later cancelled and recovered by investigation",()=>{
  const source=auditSource(db!),start=Date.parse("2026-12-26T21:00:07Z");
  const audit=costAudit(source,start,Date.parse("2026-12-27T00:53:01Z"));
  const affected=audit.results.filter(r=>r.stats.blocks);
  expect(affected).toHaveLength(1);
  expect(affected[0]).toMatchObject({blockedTokens:39939,terminalBlockedTokens:0,postBlockTokens:32029});
  expect(audit.chain.cache).toMatchObject({subsequent:34,hits:29,zeroHits:0,unreported:5});
  expect(audit.summary.total).toBe(570386);
});

it.runIf(db)("does not divide all paid tokens by just the mature subset of judgments",()=>{
  const s=auditSource(db!),start=Date.parse("2026-12-27T01:56:09.073Z");
  const incomplete=costAudit(s,start,Date.parse("2026-12-27T07:32:30Z"));
  expect(incomplete.summary).toMatchObject({pending:1,judged:3,effective:2,total:181380,perResult:null});
  const settled=costAudit(s,start,Date.parse("2026-12-27T07:35:30Z"));
  expect(settled.summary).toMatchObject({pending:0,judged:3,effective:3,total:181380,perResult:60460});
});

it.runIf(db)("recovers only unique, original, in-scope short references from the recorded turn",async()=>{
  const {originalAnswer}=await import("./cost-proof.ts");
  const {modelAction}=await import("./reasoning.ts");
  const source=auditSource(db!),m=source.mandate;
  const start=Date.parse("2026-12-28T05:48:02.000Z"),end=Date.parse("2026-12-28T14:23:58.914Z");
  const reports=m.views.filter(v=>v.at>=start && v.at<end && ["hold","wait"].includes(v.action));
  let matched=0,incomplete=0,negative=false;
  for(const v of reports){
    const w=m.work.find(w=>w.id===v.work)!;
    const row=m.receipts.findLast(r=>r.work===v.work && r.kind==="model" && r.trigger!=="intake" && r.at<=v.at)!;
    const raw=source.original<Parameters<typeof modelAction>[0]>(row.result!);
    const original=modelAction(raw,"investment");
    if(original.kind!=="report" || !original.uses.some(u=>/^R[1-9]\d*$/.test(u.ref)))continue;
    const refs=v.uses.map(u=>m.work.find(c=>c.id===u.ref && c.parent===w.id)).filter(c=>!!c);
    if(refs.some(c=>c.state!=="done")){
      expect(()=>originalAnswer(source,w,row)).toThrow();
      incomplete++;
      continue;
    }
    const report=originalAnswer(source,w,row);
    expect(!!report && JSON.stringify(report.uses)===JSON.stringify(v.uses) &&
      JSON.stringify(report.assessments)===JSON.stringify(v.assessments)).toBe(true);
    expect(JSON.stringify(source.original(row.result!))===JSON.stringify(raw)).toBe(true);
    matched++;
    if(negative || !refs.length)continue;
    const child=refs[0],frozen=(row as typeof row & {originals:Record<string,string>}).originals;
    for(const patch of [{state:"cancelled" as const},{revision:child.revision+1},{parent:"unrelated"},
      {finished:row.at+1},{artifact:"0".repeat(64)}]){
      const changed={...source,mandate:{...m,work:m.work.map(c=>c===child?{...c,...patch}:c)}};
      expect(()=>originalAnswer(changed,w,row)).toThrow();
    }
    const duplicate={...source,mandate:{...m,work:[...m.work,{...child}]}};
    expect(()=>originalAnswer(duplicate,w,row)).toThrow();
    const corrupted={...row,originals:{...frozen,[child.id]:"0".repeat(64)}};
    expect(()=>originalAnswer(source,w,corrupted)).toThrow();
    const withdrawn={...source,mandate:{...m,views:m.views.map(t=>t===v?{...t,withdrawn:v.at+1}:t)}};
    expect(!!originalAnswer(withdrawn,w,row)).toBe(false);
    expect(!!originalAnswer(source,w,{...row,recallSuppressed:true})).toBe(false);
    negative=true;
  }
  expect({matched,incomplete,negative}).toEqual({matched:27,incomplete:1,negative:true});
  const audit=costAudit(source,start,end);
  expect(audit.chain.all).toMatchObject({requests:138,tokens:2501106});
  expect(audit.summary).toMatchObject({judgments:37,problems:26,effective:15,perResult:null});
});
