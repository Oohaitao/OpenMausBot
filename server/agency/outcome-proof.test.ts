import {expect,it} from "vitest";
import type {Observation} from "../../shared/agency.ts";
import {auditSource} from "./audit-source.ts";
import {questionDisposition} from "./outcome.ts";
import {preparePlan} from "./planning.ts";
import {parseAction} from "./reasoning.ts";

const db=process.env.OMB_L4_AUDIT_DB;
function settled() {
  const {mandate:m,original}=auditSource(db!);
  const review=m.views.find(v=>v.at===Date.parse("2026-12-26T22:33:31.159Z"))!;
  const w=m.work.find(t=>t.id===review.work)!;
  const a=review.assessments![0];
  const q=m.questions.find(row=>row.event.startsWith("outcome:") && (row.id===a.ref || row.view===a.ref))!;
  const prior=m.views.find(row=>row.id===q.view)!;
  const known=new Set([q.id,prior.id,...a.refs]);
  const proof={read:original,reviewQuestion:q.id,known,uses:review.uses};
  return {m,w,q,a,prior,proof};
}

it.runIf(db)("requires a verified original and an independent result covering the cited market window",()=>{
  const {m,w,q,a,prior,proof}=settled();
  const check=(refs:string[],context=proof)=>questionDisposition(m,q,w,{...a,refs},context);
  expect(check(["reviewResult"]).canClose).toBe(true);
  expect(check(["0.bars"]).canClose).toBe(true);
  for(const ref of [q.id,prior.id,"0.focus","capital","not-a-result","1.bars"]){
    expect(check([ref],{...proof,known:new Set([...proof.known,ref])}).canClose).toBe(false);
  }
  expect(check(["reviewResult"],{...proof,reviewQuestion:"other"}).canClose).toBe(false);
  expect(check(["0.bars"],{...proof,known:new Set([q.id])}).canClose).toBe(false);
  expect(check(["0.bars","missing"]).canClose).toBe(false);
  expect(check(["0.bars"],{...proof,read:key=>proof.read(key===prior.outcome!.evidence?w.snapshot!:key)}).canClose).toBe(false);
  expect(questionDisposition(m,q,w,{...a,reason:" "},proof).canClose).toBe(false);
  expect(questionDisposition(m,q,{...w,revision:w.revision+1},a,proof).canClose).toBe(false);
  expect(questionDisposition(m,q,{...w,revisit:true},a,proof).canClose).toBe(false);
  expect(questionDisposition(m,{...q,event:"outcome:other"},w,a,proof).canClose).toBe(false);
  expect(questionDisposition(m,q,w,a).canClose).toBe(false);
});

it.runIf(db)("rechecks late independent obligations before applying a verified disposition",()=>{
  const {m,w,q,a,prior,proof}=settled();
  const obs=proof.read<Observation>(w.snapshot!);
  const action=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"已复核",
    next:{kind:"scan",reason:"Await fresh evidence"},assessments:[a],
    changes:[{question_id:q.id,state:"answered",reason:"Reviewed",refs:["0.bars"]}]}));
  if(action.kind!=="report")throw Error("Expected a report");
  const close=()=>preparePlan(m,w,action,proof.known,obs,[],[],proof);
  const before=close();
  const sibling={...w,id:"late",question:undefined,original:undefined,anchors:[],alsoTriggered:[],state:"waiting" as const,
    linkedViews:[prior.id],wake:{kind:"bar" as const,reason:"Follow up"}};
  m.work.push(sibling);
  expect(close).toThrow(/obligation/i);
  before("during-risk");
  expect(q.disposition).toBeUndefined();
  expect(sibling.state).toBe("waiting");
  m.work.pop();
  close()("review");
  expect(q).toMatchObject({state:"answered",answer:"review"});
});

it.runIf(db)("separates settled market evidence from eligibility for a live closure in window B",()=>{
  const {mandate:m,original:read}=auditSource(db!);
  const start=Date.parse("2026-12-28T05:48:02Z"),until=Date.parse("2026-12-28T14:23:58.914Z");
  const questions=m.questions.filter(q=>q.event.startsWith("outcome:") && q.at>=start && q.at<until);
  const before=JSON.stringify(questions);
  const statuses=questions.map(q=>questionDisposition(m,q,undefined,undefined,{read}));
  expect(questions).toHaveLength(36);
  expect(statuses.filter(s=>s.kind==="disposed")).toHaveLength(3);
  expect(statuses.filter(s=>s.kind==="inconclusive")).toHaveLength(2);
  expect(statuses.filter(s=>s.kind==="owner_pending")).toHaveLength(3);
  expect(statuses.filter(s=>s.kind==="domain_restricted").length).toBeGreaterThan(0);
  expect(statuses.some(s=>s.canClose)).toBe(false);
  expect(JSON.stringify(questions)===before).toBe(true);
});
