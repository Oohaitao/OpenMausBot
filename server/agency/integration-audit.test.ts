import { expect, it } from "vitest";
import { auditSource } from "./audit-source.ts";
import { pairedProofs } from "./agy-audit.ts";
import { lossVersion } from "./quality-comparison.ts";
import { costAudit } from "./cost-audit.ts";
import { verifiedDecision } from "./cost-proof.ts";
import { methodVerdict, pairedGain, crossCheckedGain, matchingPairs } from "./gain-audit.ts";
import { disjointTrials } from "./independence.ts";
import { methodAudit } from "./method-audit.ts";
import { delegationEvidence, integrationAudit, promptEvidence, reconcileEvidence, type AgyEvidence } from "./integration-audit.ts";
import { delegateAudit, delegationLead, promptAudit } from "./prompt-audit.ts";
import { observationEvidence, snapshotTiming, windowEvidence } from "./window-evidence.ts";

it("checks fractional observation, publication and flow times for every series",()=>{
  const timing=(row:unknown,name="book",as_of=10)=>snapshotTiming({
    as_of,instruments:[{data:{[name]:[row]}}],
  } as unknown as Parameters<typeof snapshotTiming>[0]);
  for(const kind of ["book","news","signals","derivatives","newSeries"]){
    expect(timing({t:9.7,available_at:9.6},kind)).toEqual({checked:1,missing:0,violations:1});
    expect(timing({available_at:9},kind).missing).toBeGreaterThan(0);
    expect(timing({t:9,available_at:9,flow_available_at:8.99},kind).violations).toBe(1);
  }
  expect(timing({t:9.9,close_at:9,available_at:9.5},"derivatives").violations).toBe(1);
  expect(timing({t:8,available_at:9},"factors").missing).toBeGreaterThan(0);
  expect(timing({close_at:9,available_at:9,taker_buy_volume:0},"bars").missing).toBeGreaterThan(0);
  expect(timing({t:8,available_at:9},"bars").missing).toBeGreaterThan(0);
  expect(timing({close_at:9,available_at:10.1},"bars").violations).toBe(1);
  expect(timing({t:8,available_at:9},"book",0).missing).toBeGreaterThan(0);
  expect(timing(null).missing).toBeGreaterThan(0);
});

const db=process.env.OMB_L4_AUDIT_DB;
const start=Date.parse("2026-12-26T15:39:26Z");
const split=Date.parse("2026-12-26T17:49:08Z");
const end=Date.parse("2026-12-26T19:38:52Z");
const first:AgyEvidence={
  from:start,until:split,requests:15,input:207428,output:7293,tokens:214721,
  correctionTokens:61944,attentionCorrectionTokens:17467,attentionTokens:106385,unionTokens:150862,
  cacheInput:158753,cacheDenominator:185786,subsequent:12,reported:12,hits:12,blockedTokens:85224,
  judgments:2,problems:2,judged:2,effective:2,providerMs:209118,unknownCost:15,toolReceipts:17,manual:0,
  digestValid:86,pitViolations:0,historicalJudgments:319,evaluations:200,supported:49,refuted:18,
  inconclusive:133,crossWork:43,studies:0,methodGain:"PENDING_OBSERVATION",
};
const second:AgyEvidence={
  from:split,until:end,requests:13,input:122977,output:7544,tokens:130521,
  correctionTokens:33128,attentionCorrectionTokens:0,attentionTokens:0,unionTokens:33128,
  cacheInput:78117,cacheDenominator:98842,subsequent:10,reported:9,hits:9,blockedTokens:0,
  judgments:3,problems:3,judged:3,effective:3,providerMs:191464,unknownCost:13,toolReceipts:24,manual:0,
  digestValid:76,pitViolations:0,historicalJudgments:322,evaluations:201,supported:50,refuted:18,
  inconclusive:133,crossWork:43,studies:0,methodGain:"PENDING_OBSERVATION",
};

it.runIf(db)("reconciles both fixed UTC windows and separates tier transitions, reports and cache hits",()=>{
  const source=auditSource(db!);
  for(const agy of [first,second]){
    const {levels,reconciliation,runtime,summary,pending}=integrationAudit(source,agy.from,agy.until,agy);
    expect(reconciliation).toMatchObject({status:"matched",complete:true,pass:true,mismatches:[],unverified:[]});
    expect(reconciliation.checks).toHaveLength(Object.keys(agy).length);
    expect(summary).toMatchObject({judgments:agy.judgments,judged:agy.judged,solved:0,waiting:agy.effective,
      effective:agy.effective,perResult:agy.tokens/agy.effective});
    expect(runtime).toMatchObject({promptStable:true,same:agy===first?12:9,evidence:7,discoveryReduced:true,
      delegations:{identified:true,appeared:0,failed:0,verified:0,passed:false},
      observation:{verified:agy.judgments,problems:agy.effective,passed:true},
      proof:{checked:agy===first?2112:1965,missing:0,valid:agy.digestValid,pitViolations:0,
        safety:{riskReceipts:agy.judgments,orders:0,attempts:0,unknownRisk:0}},
      cache:{subsequent:agy.subsequent,reported:agy.reported,hits:agy.hits,cachedInput:agy.cacheInput,
        denominator:agy.cacheDenominator}});
    expect(runtime.changes).toEqual(agy===first?[]:[
      {at:Date.parse("2026-12-26T19:23:26.191Z"),phase:"tier",bytes:6641,cachedInput:null}]);
    expect(runtime.discovery).toEqual([{full:agy===first?11754:10936,sent:agy===first?2923:2337,
      readable:true,headlines:true}]);
    expect(Object.values(levels).map(r=>r.level)).toEqual(["L1","L1","L1","L0","L0","L2","L0"]);
    expect(pending.some(s=>s.includes("delegation"))).toBe(true);
  }
});

it.runIf(db)("does not call unverified historical totals, different windows or partial chains a match",()=>{
  const report=costAudit(auditSource(db!),start,split);
  const partial=reconcileEvidence(report,first);
  expect(partial).toMatchObject({status:"partial",complete:false,pass:false,mismatches:[]});
  expect(partial.unverified).toEqual(["digest_valid","pit_violations","historical_judgments","evaluations",
    "supported","refuted","inconclusive","cross_work","studies","method_gain"]);
  expect(reconcileEvidence({...report,complete:false},first).unverified).toContain("request_integrity");
  expect(reconcileEvidence(report,{...first,independentComplete:false}).unverified).toContain("independent_integrity");
  const mismatch=reconcileEvidence(report,second);
  expect(mismatch.status).toBe("mismatch");
  expect(mismatch.mismatches).toEqual(expect.arrayContaining(["from","until","judgments","effective_problems"]));
});

it.runIf(db)("derives the full lead identity from a verified roster and bounds a historical failure by receipt completion",()=>{
  const source=auditSource(db!),m=source.mandate;
  const calls=promptAudit(source,start,split);
  const chief=delegationLead(calls);
  const job=m.work.find(w=>w.stage==="delegate" && w.at===Date.parse("2026-12-26T15:20:42.943Z"))!;
  expect(!!chief && chief===job.native?.botId).toBe(true);
  expect(delegationLead([])).toBeUndefined();
  expect(delegationLead(calls,chief!.slice(0,8))).toBeUndefined();
  expect(delegationLead([],chief)===chief).toBe(true);
  const call=m.receipts.find(r=>r.work===job.id && r.trigger==="delegate")!;
  const edge=call.at+call.elapsedMs!;
  const incomplete=delegateAudit(source,job.at,edge,chief!);
  expect(delegationEvidence(incomplete,true)).toMatchObject({appeared:1,failed:0,pending:1,verified:0,passed:false});
  const failed=delegateAudit(source,job.at,edge+1,chief!);
  expect(failed[0]).toMatchObject({matched:true,failed:true,verified:false});
  expect(delegationEvidence(failed,true)).toMatchObject({appeared:1,failed:1,verified:0,passed:false});
  expect(delegateAudit(source,job.at+1,start,chief!)).toEqual([]);
  expect(promptEvidence([],0).promptStable).toBe(false);
  expect(promptEvidence(calls.slice(0,1),1).promptStable).toBe(false);
  expect(promptEvidence(calls,calls.length+1).promptStable).toBe(false);
});

it.runIf(db)("keeps empty, single-problem, unsettled and unverified decisions below the observation gate",()=>{
  const source=auditSource(db!),m=source.mandate;
  const view=m.views.find(v=>v.at>=split && v.at<end)!;
  const work=m.work.find(w=>w.id===view.work)!;
  const before=view.outcome!.assessedAt;
  for(const until of [split+1,before,before+1]){
    const proof=windowEvidence(source,split,until);
    const report=costAudit(source,split,until);
    expect(observationEvidence(report,proof).passed).toBe(false);
    expect(report.summary.effective).toBe(until>before?1:0);
    if(until===split+1)expect(proof.pitViolations).toBeNull();
  }
  expect(verifiedDecision(source,work,view,[],end)).toBeUndefined();
  expect(verifiedDecision(source,work,{...view,withdrawn:end-1},m.receipts,end)).toBeUndefined();
  const report=costAudit(source,start,split),proof=windowEvidence(source,start,split);
  const safety=proof.safety;
  for(const change of [{orders:1},{attempts:1},{executions:true},{unsafe:1},{unknownRisk:1},
    {riskReceipts:safety.views-1},{riskReceipts:safety.views+1}]){
    expect(observationEvidence(report,{...proof,safety:{...safety,...change}}).passed).toBe(false);
  }
  expect(observationEvidence(report,{...proof,pitViolations:null}).passed).toBe(false);
  expect(observationEvidence({...report,results:[report.results[0],report.results[0]]},proof).passed).toBe(false);
});

it.runIf(db)("requires disjoint problems and exact paired evidence without promoting historical traces",()=>{
  const source=auditSource(db!),methods=methodAudit(source,split);
  const local=pairedGain(methods,costAudit(source,start,split).comparison);
  expect(local).toEqual({verdict:"PENDING_OBSERVATION",proofs:[]});
  expect(crossCheckedGain(local,"VALIDATED_POSITIVE_GAIN",[])).toBe(false);
  const traces=methods.trace.map(t=>({...t,at:source.mandate.views.find(v=>v.id===t.view)!.at}));
  const group=[traces.find(t=>t.at===Date.parse("2026-12-21T14:19:40.632Z"))!];
  for(const t of traces)if(disjointTrials([...group,t]))group.push(t);
  expect(group.length).toBeGreaterThanOrEqual(4);
  const [a,b,c,d]=group;
  expect(disjointTrials([a,b,c,d])).toBe(true);
  expect(disjointTrials([a,b,c,a])).toBe(false);
  expect(disjointTrials([a,b,c,{...d,input:a.input}])).toBe(false);
  expect(disjointTrials([a,b,c,{...d,identity:{...d.identity,roots:b.identity.roots}}])).toBe(false);
  expect(disjointTrials([a,b,c,{...d,start:c.end-1}])).toBe(false);
  const ids=group.map(t=>t.report);
  expect(matchingPairs(ids,ids.toReversed())).toBe(true);
  expect(matchingPairs([a.report],[a.report])).toBe(false);
  expect(matchingPairs(ids,ids.slice(1))).toBe(false);
  expect(matchingPairs(ids,[...ids.slice(1),b.report])).toBe(false);
  expect(matchingPairs(ids,[...ids.slice(1),a.artifact])).toBe(false);
  const {stance,qualified,negative}=a;
  expect(methodVerdict({stance,qualified,negative,status:"insufficient"})).toBe("PENDING_OBSERVATION");
  expect(methodVerdict({stance,qualified:false,negative,status:"frozen"})).toBe("PENDING_OBSERVATION");
  expect(methodVerdict({stance,qualified,negative:true,status:"frozen"})).toBe("REJECT_NEGATIVE_GAIN");
  expect(methodVerdict({stance:"reject",qualified,negative,status:"frozen"})).toBe("REJECT_INCOMPARABLE");
});

it("accepts one proof for each method and cost pair, rejecting swapped or missing bindings",()=>{
  const entry=(id:string,source:string,n:number)=>({
    id,source,method_id:source==="c06_frozen_comparison"?lossVersion:"method",
    freeze_digest:id+"a",later_freeze_digest:id+"b",ledger_verified:true,evidence_digest_verified:true,
    pit_violation_count:0,b_stance:"adopt",b_negative:false,withdrawn:false,superseded:false,review_required:false,
    task_a:{work_id:n+"a",view_id:n+"v1"},task_b:{work_id:n+"b",view_id:n+"v2"},
  });
  const checks=Object.fromEntries(["frozen_method","independent_problem","independent_input","non_overlapping_window",
    "evidence_digest_verified","costs_and_slippage","quality_and_risk","full_cost_accounting",
    "error_recurrence","user_intervention","not_withdrawn_or_invalidated"].map(k=>[k,"PASS"]));
  const candidates=[1,2].flatMap(n=>[entry("m"+n,"c05_frozen_method",n),entry("c"+n,"c06_frozen_comparison",n)]);
  const pairs=[1,2].map(n=>({id:"m"+n,comparison_id:"c"+n,d:20,checks,issues:[]}));
  const input={
    method_gain_evaluation:{verdict:"VALIDATED_POSITIVE_GAIN" as const,l4_accepted:true,valid_verified_pairs:2,
      negative_or_degraded_count:0,unbound_pairs:0,duplicate_or_reused_pairs:0,incomparable_pairs:0,pairs},
    frozen_methods_audit:{until_utc:"",gate_candidates:candidates,invalid_samples:[],frozen_comparisons:{invalid:[]}},
  };
  expect(pairedProofs(input)?.map(p=>p.firstFreeze)).toEqual(["c1a","c2a"]);
  pairs[0].comparison_id="c2";
  expect(pairedProofs(input)).toBeUndefined();
  pairs[0].comparison_id="c1";
  pairs[0].checks.costs_and_slippage="MISSING";
  expect(pairedProofs(input)).toBeUndefined();
  pairs[0].checks.costs_and_slippage="PASS";
  candidates[1].task_b.view_id="alien";
  expect(pairedProofs(input)).toBeUndefined();
});

it("keeps manual and natural inferences disjoint including children and failed requests",async()=>{
  const {usageOrigin}=await import("./drill-accounting.ts");
  const id=crypto.randomUUID(),receipt=crypto.randomUUID(),runId=crypto.randomUUID(),rootWork=crypto.randomUUID();
  const natural={investment:{mandate:id,work:rootWork,receipt}};
  const exercise={drill:{origin:"manual_drill" as const,mandate:id,runId,rootWork,receipt,revision:3},turnId:receipt};
  expect(usageOrigin(id,natural)).toBe("natural");
  expect(usageOrigin(id,exercise)).toBe("manual");
  expect(usageOrigin(id,{...exercise,...natural})).toBe("conflict");
  expect(usageOrigin(id,{...exercise,turnId:runId})).toBe("conflict");
  expect(usageOrigin(runId,exercise)).toBe("other");
});
