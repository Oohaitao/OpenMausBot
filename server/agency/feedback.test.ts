import { expect, it } from "vitest";
import type { Observation, Report, ResearchTopic } from "../../shared/agency.ts";
import { auditSource } from "./audit-source.ts";
import { assessmentGap, checkReviewWindows, reviewBasis } from "./feedback.ts";
import { cursorProgress, cursorSample, feedbackAudit, marketProof, researchContinuation } from "./feedback-audit.ts";
import { validMarketHit } from "./market-wakes.ts";
import { topicTransition } from "./planning.ts";

it("separates topic lifecycle from hypothesis version",()=>{
  const active={status:"active",version:1} as ResearchTopic;
  const paused={...active,status:"paused" as const};
  expect(topicTransition(undefined,active)).toBe("opened");
  expect(topicTransition(active,paused)).toBe("paused");
  expect(topicTransition(paused,active)).toBe("reopened");
  expect(topicTransition(active,{...active,version:2})).toBe("revised");
  expect(topicTransition(paused,{...active,status:"closed"})).toBe("retired");
  expect(topicTransition(active,{...active,reviewAt:5})).toBeUndefined();
});

const db=process.env.OMB_L4_AUDIT_DB;
const until=Date.parse("2026-12-26T17:49:08Z");
it.runIf(db)("checks every historical assessment against the original report and its own settlement",()=>{
  const source=auditSource(db!);
  expect(source.mandate.views.filter(v=>v.at<until)).toHaveLength(319);
  const feedback=feedbackAudit(source,until);
  expect(feedback).toHaveLength(200);
  expect(feedback.every(r=>r.original)).toBe(true);
  expect(feedback.filter(r=>r.verified)).toHaveLength(173);
  expect(feedback.filter(r=>r.result==="supported")).toHaveLength(49);
  const gaps=feedback.filter(r=>r.result==="inconclusive");
  expect(gaps).toHaveLength(133);
  expect(["missing_evidence","immature","untestable","other"].map(code=>gaps.filter(r=>r.gap===code).length))
    .toEqual([70,0,57,6]);
  const refuted=feedback.filter(r=>r.result==="refuted");
  expect(refuted).toHaveLength(18);
  expect(["revised","adopted_only","rejected","retired","unhandled"].map(code=>refuted.filter(r=>r.followup?.state===code).length))
    .toEqual([8,4,0,0,6]);
  expect(refuted.filter(r=>r.followup?.topicRef)).toHaveLength(0);
  expect(refuted.filter(r=>r.followup?.at).every(r=>r.followup!.at!>r.assessedAt)).toBe(true);
});

it.runIf(db)("rejects future results, crossed windows and review aliases pointing to other decisions",()=>{
  const source=auditSource(db!),m=source.mandate;
  const row=feedbackAudit(source,until).find(r=>r.verified && r.result==="refuted")!;
  const prior=m.views.find(v=>v.id===row.prior)!;
  const view=m.views.find(v=>v.id===row.assessment)!;
  const a=view.assessments![0];
  const obs=source.original<Observation>(view.snapshot!);
  expect(marketProof(source,prior,obs.as_of)).toBe(true);
  expect(reviewBasis(prior,obs)?.kind).toBe("market");
  const early=prior.reviewWindow!.until-1;
  expect(reviewBasis(prior,{...obs,as_of:early})).toBeUndefined();
  expect(assessmentGap(prior,{...a,result:"inconclusive"},early,false)).toBe("immature");
  expect(assessmentGap(prior,a,early,false)).toBeUndefined();
  expect(marketProof(source,prior,early)).toBe(false);
  const short={...obs,scope:{...obs.scope,interval:180}};
  expect(reviewBasis(prior,short)).toBeUndefined();
  expect(reviewBasis(prior,{...obs,scope:{...obs.scope,pool:"other"}})).toBeUndefined();
  expect(()=>checkReviewWindows(m,[a],obs,a.ref)).not.toThrow();
  expect(()=>checkReviewWindows(m,[a,a],obs,a.ref)).toThrow(/once/);
  expect(()=>checkReviewWindows(m,[a],obs,view.id)).toThrow(/visible question/);
  expect(()=>checkReviewWindows(m,[a],short,a.ref)).toThrow(/interval/);
  const missing={...prior,outcome:undefined} as Report;
  expect(marketProof(source,missing,obs.as_of)).toBe(false);
});

it.runIf(db)("follows autonomous evidence acquisition, silent delivery, and clock-specific cursor progression",()=>{
  const source=auditSource(db!),m=source.mandate;
  const links=researchContinuation(source,until);
  expect(links.length).toBeGreaterThan(0);
  expect(links.every(row=>row.interval===900 && row.collected.every(n=>n===180))).toBe(true);
  expect(links.some(row=>row.silent)).toBe(true);
  expect(links.every(row=>row.sent<=1 && (!row.silent || !row.sent))).toBe(true);
  const silent=new Set(m.receipts.filter(r=>r.at<until && r.status==="silent").map(r=>r.ref));
  expect(m.receipts.filter(r=>r.at<until && r.kind==="message" && silent.has(r.ref)).length).toBe(0);
  const sample=cursorSample(m);
  expect(cursorProgress(sample,m).advanced).toBe(0);
  const hits=m.work.filter(w=>w.at<until && w.hit && w.wakeScope);
  expect(hits.every(w=>validMarketHit(w,w.wakeScope!,w.hit!,until))).toBe(true);
  const w=hits.find(w=>w.wakeScope?.interval===180 && w.wake?.interval===180)!;
  expect(validMarketHit(w,{...w.wakeScope!,interval:900},w.hit!,until)).toBe(false);
  expect(validMarketHit(w,w.wakeScope!,w.hit!,w.hit!.available_at*1000-1)).toBe(false);
});

it.runIf(db)("anchors a review to the original decision and discloses only settled market data",async()=>{
  const {boundReview,checkDrillAssessment}=await import("./review-evidence.ts");
  const s=auditSource(db!);
  const earlier=s.mandate.views.find(v=>v.snapshot?.startsWith("c8493de74b42"))!;
  const next=s.mandate.views.find(v=>v.snapshot?.startsWith("0c71309d9722"))!;
  const obs=s.original<Observation>(next.snapshot!);
  const m={...s.mandate,revisions:s.mandate.revisions.filter(c=>c.at<=next.at)};
  expect(m.revisions.at(-1)?.version).toBe(earlier.revision);
  if(s.mandate.revisions.at(-1)?.version!==earlier.revision)
    expect(()=>boundReview(s.mandate,earlier.work,next.work,obs,obs.as_of,s.original)).toThrow();
  const at=earlier.outcome!.assessedAt/1000;
  const reads:string[]=[];
  const read=<T>(hash:string)=>{reads.push(hash);return s.original<T>(hash);};
  const review=(cutoff:number)=>boundReview(m,earlier.work,next.work,obs,cutoff,read);
  const early=review(at-3);
  expect(early.prior.baseline.c).toBe(49217);
  expect(early.reviewResult).toBeUndefined();
  expect(reads).not.toContain(earlier.outcome!.evidence);
  expect(JSON.stringify(early)).not.toContain("49298.6");
  const settled=review(at);
  expect(settled.reviewResult!.closes.map(c=>c.c)).toEqual([49286.1,49298.6]);
  expect(settled.reviewResult!.closes[1].changeFromBaseline).toBeCloseTo(49298.6/49217-1,12);
  expect(JSON.stringify(settled)).not.toContain(earlier.reviewWindow!.pool);
  expect(()=>boundReview(m,next.work,next.work,obs,obs.as_of,read)).toThrow();
  expect(()=>boundReview(m,earlier.work,next.work,obs,obs.as_of+1,read)).toThrow();
  expect(()=>boundReview(m,earlier.work,next.work,{...obs,scope:{...obs.scope,interval:180}},at,read)).toThrow();
  const decision={ref:"prior",result:"refuted" as const,refs:["reviewResult"],reason:"Observed contrary move."};
  const assessment={action:"wait" as const,assessments:[decision],change:"Revise direction only.",
    uses:[{ref:"prior",use:"cite" as const,reason:"Claim."},{ref:"reviewResult",use:"adopt" as const,reason:"Evidence."}]};
  expect(checkDrillAssessment(settled,assessment)).toBeUndefined();
  expect(checkDrillAssessment(early,assessment)).toBeTruthy();
  expect(checkDrillAssessment(settled,{...assessment,assessments:[decision,decision]})).toBeTruthy();
  expect(checkDrillAssessment(settled,{...assessment,change:""})).toBeTruthy();
  expect(checkDrillAssessment(early,{...assessment,action:"unresolved",uses:[assessment.uses[0]],
    assessments:[{...decision,result:"inconclusive",refs:["prior"],gap:"immature"}]})).toBeUndefined();
});

it.runIf(db)("shows a verified refutation changing the next applicable judgment",()=>{
  const source=auditSource(db!),m=source.mandate;
  const row=feedbackAudit(source,until).find(r=>r.prior==="9785f357-b400-42f1-8798-3e12e67e9643" &&
    r.result==="refuted" && r.verified && r.followup?.state==="revised" && r.observedUse);
  expect(row).toBeDefined();
  const prior=m.views.find(v=>v.id===row!.prior)!;
  const assessment=m.views.find(v=>v.id===row!.assessment)!;
  const assessed=assessment.assessments?.find(a=>a.result==="refuted" && a.ref===`outcome:${prior.id}`)!;
  const followWork=m.work.find(w=>w.id===row!.followup!.work)!;
  const follow=m.views.find(v=>v.work===followWork.id && v.at===row!.followup!.at)!;
  const topic=follow.subjects?.[0] && m.topicHistory?.findLast(t=>t.id===follow.subjects![0].id &&
    t.work===followWork.id && t.version===follow.subjects![0].version);
  const feedbackRef=`work/${assessment.work}/view/${assessment.id}/v${assessment.revision}/${assessed.ref}`;
  const rows=m.receipts.filter(r=>r.work===followWork.id);
  const modelRows=rows.filter(r=>r.kind==="model");

  expect(assessed.reason.includes("47,587.5") && prior.invalidation.includes("47,588") &&
    row!.assessedAt!>prior.at && followWork.at>assessment.at &&
    followWork.feedbackRef===feedbackRef && follow.uses.some(u=>u.ref===feedbackRef && u.use==="adopt") &&
    follow.change?.includes("48,141") && follow.invalidation.includes("连续至少两根达到60%") &&
    follow.next.kind==="condition" && follow.next.rule?.metric==="close" &&
    follow.next.rule.operator==="gt" && follow.next.rule.threshold===48141 &&
    follow.next.and?.some(c=>c.metric==="volume_ratio" && c.operator==="gte" && c.threshold===1.5) &&
    topic?.version===9 && topic.hypothesis?.includes("主动买盘") &&
    topic.counter?.includes("不是充分条件") && topic.condition?.includes("48,141")).toBe(true);

  // The correction was executed as a real follow-up, with failures and retries
  // preserved. No manual request or duplicate final delivery was introduced.
  expect(modelRows.length===11 && modelRows.filter(r=>r.status!=="received").length===8 &&
    modelRows.filter(r=>r.status==="received").length===3 &&
    rows.filter(r=>r.kind==="input" || r.action?.includes("本人要求")).length===0 &&
    rows.filter(r=>r.kind==="message" && r.status==="sent").length===1 &&
    m.views.filter(v=>v.work===followWork.id).length===1).toBe(true);
});
