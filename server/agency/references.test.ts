import { expect, it } from "vitest";
import type { Receipt, Work } from "../../shared/agency.ts";
import { auditSource } from "./audit-source.ts";
import { AnswerIssue, checkRefs, correctionGate, correctionKey, correctionTrace, diagnose } from "./correction.ts";
import { originalAnswer, verifiedDecision } from "./cost-proof.ts";
import { checkAccess } from "./evidence-access.ts";
import { packetSnapshot } from "./packet.ts";
import { modelAction } from "./reasoning.ts";
import { checkReportReferences } from "./references.ts";

it("distinguishes available originals and memory hints without echoing unseen values",()=>{
  const shown=new Set(["product0"]);
  for(const [key,code] of [["0.book","unread_original"],["hint_42","memory_ref"],["untrusted","unknown_ref"]]){
    expect(()=>checkRefs(["product0",key],shown,"uses",["0.book"],["hint_42"]))
      .toThrow(expect.objectContaining({code,field:"uses[1].ref",message:expect.not.stringContaining(key)}));
  }
  expect(diagnose(new Error(),"execution").category).toBe("external");
});

it("does not treat another array position, a new clock or a new answer as new evidence",()=>{
  const work={revision:3,snapshot:"s"} as Work;
  const row={at:1,promptBoundary:"inputs"} as Receipt;
  const error=(i:number)=>new AnswerIssue("reference","Explain",["memory"],"memory_stance","uses["+i+"].use");
  const key=correctionKey(error(1),work,row,["a","b"]);
  expect(correctionKey(error(3),work,{...row,at:2,result:"new"},["b","a"])).toBe(key);
  expect(correctionKey(error(1),{...work,evidence:["fresh"]},row,["a","b"])).not.toBe(key);
  expect(correctionKey(error(1),work,{...row,promptBoundary:"revoked"},["a","b"])).not.toBe(key);
});

const db=process.env.OMB_L4_AUDIT_DB;
it.runIf(db)("reclassifies frozen reports and preserves both accepted judgments and their cited originals",()=>{
  const {mandate:m,original}=auditSource(db!);
  const start=Date.parse("2026-12-26T15:39:26Z"),end=Date.parse("2026-12-26T17:49:08Z");
  const codes:string[]=[], accepted:number[]=[], keys:string[]=[];
  for(const r of m.receipts){
    if(r.at<start || r.at>=end || r.kind!=="model" || r.status!=="received" || !r.input || !r.result)continue;
    const work=m.work.find(w=>w.id===r.work)!;
    if(work.stage)continue;
    const packet=packetSnapshot(original<{messages:Parameters<typeof packetSnapshot>[0]}>(r.input).messages);
    const answer=modelAction(original<Parameters<typeof modelAction>[0]>(r.result),"investment");
    const known=new Set([...Object.keys(packet.shown),...packet.results.map(x=>String(x.ref)),
      ...packet.pending.map(q=>q.id),...packet.prior?[packet.prior.id]:[],...packet.cited?[packet.cited.id]:[]]);
    for(const item of work.recall?.items??[])if(item.invalid)known.delete(item.ref);
    try{
      if(answer.kind==="report"){
        checkReportReferences(m,work,answer,known,packet.available,packet.access?.memory);
        const view=m.views.find(v=>v.work===work.id);
        expect(JSON.stringify(view?.uses)===JSON.stringify(answer.uses)).toBe(true);
        for(const use of answer.uses){
          const child=m.work.find(c=>c.parent===work.id && c.id===use.ref);
          if(child){
            expect(child.state).toBe("done");
            expect(!!original(child.artifact!)).toBe(true);
          }
        }
        const memory=answer.uses.find(item=>work.recall?.items.some(i=>i.ref===item.ref));
        if(memory)expect(()=>checkReportReferences(m,work,{...answer,uses:[{...memory,reason:" "}]},known))
          .toThrow(expect.objectContaining({code:"memory_reason",field:"uses[0].reason"}));
        const assessment=answer.assessments?.find(a=>a.result!=="inconclusive");
        if(assessment)expect(()=>checkReportReferences(m,work,{...answer,assessments:[{...assessment,refs:[assessment.ref]}]},known))
          .toThrow(expect.objectContaining({code:"review_result",field:"assessments[0].refs"}));
        accepted.push(answer.uses.length);
      }else if(packet.access){
        for(const job of answer.kind==="parallel"?answer.jobs:[answer]){
          if(job.kind==="memory_read")checkAccess(job,packet.access);
        }
      }
    }catch(error){
      if(!(error instanceof AnswerIssue))throw error;
      codes.push(error.code);
      if(error.code==="memory_stance")keys.push(correctionKey(error,work,r,packet.available));
    }
  }
  expect(codes).toEqual(["unknown_ref","memory_stance","memory_stance","memory_ref"]);
  expect(keys).toHaveLength(2);
  expect(keys[0]===keys[1]).toBe(true);
  expect(accepted).toEqual([8,3]);
});

it.runIf(db)("keeps the last repair after removing a self-citation but never offers a third correction",()=>{
  const source=auditSource(db!),m=source.mandate;
  function replay(start:string,end:string){
    const prior:ReturnType<typeof correctionTrace>[]=[];
    const steps=[];
    for(const row of m.receipts){
      if(row.kind!=="model" || row.status!=="received" || !row.input || !row.result ||
        row.at<Date.parse(start) || row.at>=Date.parse(end))continue;
      const work=m.work.find(w=>w.id===row.work)!;
      const packet=packetSnapshot(source.original<{messages:Parameters<typeof packetSnapshot>[0]}>(row.input).messages);
      try{
        const report=originalAnswer(source,work,row);
        if(!report)continue;
        const view=m.views.find(v=>v.work===row.work)!;
        expect(verifiedDecision(source,work,view,m.receipts,Date.parse("2026-12-26T19:38:52Z"))?.outcome)
          .toBe("verified_wait");
        expect(view.risk?.orders_sent).toBe(0);
        expect(report.uses).toHaveLength(8);
        const usage=source.usage(Date.parse(start),Date.parse(end)).find(u=>u.investment?.receipt===row.id)!;
        expect(usage.input+usage.output).toBe(17060);
        steps.push("accepted");
      }catch(error){
        if(!(error instanceof AnswerIssue))throw error;
        const trace=correctionTrace(error,work,row,packet.available);
        steps.push(error.code+"/"+correctionGate(prior,trace));
        expect(correctionGate([trace],trace)).toBe("repeated");
        prior.push(trace);
      }
    }
    return {steps,prior};
  }
  const first=replay("2026-12-26T17:22:06Z","2026-12-26T17:24:00Z");
  // Removing a self-citation is progress, but cannot buy a third correction.
  expect(first.steps).toEqual(["unknown_ref/allow","memory_stance/allow","memory_stance/limit"]);
  expect(first.prior[1].reviewProgress?.selfCited).toBe(true);
  expect(first.prior[2].reviewProgress?.selfCited).toBe(false);
  const second=replay("2026-12-26T18:22:34Z","2026-12-26T18:24:06Z");
  expect(second.prior[0].correctionKey===second.prior[1].correctionKey).toBe(true);
  expect(second.steps).toEqual(["memory_stance/allow","memory_stance/allow","accepted"]);
  const [before,after]=second.prior;
  expect(before.reviewProgress?.selfCited).toBe(true);
  expect(after.reviewProgress?.selfCited).toBe(false);
  expect(correctionGate([after],before)).toBe("repeated");
  expect(correctionGate([{correctionKey:before.correctionKey}],after)).toBe("repeated");
  expect(correctionGate([before],{...after,reviewProgress:{basis:"different",selfCited:false}})).toBe("repeated");
  expect(correctionGate([before,first.prior[0]],after)).toBe("limit");
  expect(correctionGate([after,first.prior[0]],after)).toBe("repeated");
});

it("distinguishes repeated errors from an exhausted correction budget",()=>{
  const a={correctionKey:"a"},b={correctionKey:"b"},c={correctionKey:"c"};
  expect(correctionGate([],a)).toBe("allow");
  expect(correctionGate([a],b)).toBe("allow");
  expect(correctionGate([a,b],a)).toBe("repeated");
  expect(correctionGate([a,b],c)).toBe("limit");
});

it.runIf(db)("distinguishes the news item identifier from the report ref for an actual rejected citation",async()=>{
  const {triggerNews}=await import("./packet.ts");
  const {mandate:m,original}=auditSource(db!);
  const w=m.work.find(w=>w.snapshot?.startsWith("a332fe8d7203") && !w.stage)!;
  const events=w.scanEvents!.filter(e=>e.kind==="news");
  const raw=JSON.stringify(events);
  const calls=m.receipts.filter(r=>r.work===w.id && r.kind==="model" && r.result);
  const report=modelAction(original<Parameters<typeof modelAction>[0]>(calls.at(-2)!.result!),"investment");
  if(report.kind!=="report")throw new Error("Expected historical report");
  const rejected=report.uses.find(u=>u.ref===events[0].ref)!;
  expect(rejected.use).toBe("reject");
  const projected=triggerNews(events);
  expect(projected.items[0].sourceId).toBe(rejected.ref);
  expect(projected.items[0].ref).toBe("trigger.news");
  expect(JSON.stringify(events)).toBe(raw);
  expect(()=>checkRefs([rejected.ref],new Set(["trigger.news"]))).toThrow();
  expect(()=>checkRefs([projected.items[0].ref],new Set(["trigger.news"]))).not.toThrow();
});

it.runIf(db)("recovers only originals actually shown before a stage change within the same prompt boundary",async()=>{
  const {previouslyShown}=await import("./packet.ts");
  const source=auditSource(db!),m=source.mandate;
  const w=m.work.find(w=>!w.stage && w.snapshot?.startsWith("ef29f91327e9"))!;
  const v=m.views.find(v=>v.work===w.id)!;
  const rows=m.receipts.filter(r=>r.work===w.id && r.kind==="model");
  const last=rows.at(-1)!;
  const snapshot=(r:typeof last)=>packetSnapshot(source.original<{messages:Parameters<typeof packetSnapshot>[0]}>(r.input!).messages);
  const packet=snapshot(last);
  expect(packet.shown).not.toHaveProperty(["0.news"]);
  expect(packet.available).toContain("0.news");
  expect(snapshot(rows[1]).shown).toHaveProperty(["0.news"]);
  expect(originalAnswer(source,w,last)?.uses.some(u=>u.ref==="0.news")).toBe(true);
  expect(verifiedDecision(source,w,v,m.receipts,Date.parse("2026-12-27T07:35:30Z"))?.outcome).toBe("verified_wait");
  expect(verifiedDecision(source,w,v,m.receipts,Date.parse("2026-12-27T07:32:30Z"))?.outcome).toBe("pending");
  const recover=(row:typeof last,p=packet)=>previouslyShown(m,w,row,p,source.original);
  expect(recover(last)["0.news"]).toEqual(snapshot(rows[1]).shown["0.news"]);
  expect(recover({...last,promptBoundary:"changed"})).not.toHaveProperty(["0.news"]);
  expect(recover(last,{...packet,identity:{botId:"another",version:"changed"}})).not.toHaveProperty(["0.news"]);
  expect(recover(last,{...packet,readPreviously:[]})).not.toHaveProperty(["0.news"]);
  expect(recover(last,{...packet,available:[]})).not.toHaveProperty(["0.news"]);
  expect(recover(rows[2],snapshot(rows[2]))).not.toHaveProperty(["0.factors"]);
  expect(recover(rows[0])).not.toHaveProperty(["0.news"]);
});

it("identifies timezone errors by their exact report field without spending another correction on a repeat",()=>{
  const bad="2026-12-29T15:00:00",scan={kind:"scan",reason:"Await facts"};
  const monitor=(at:string)=>({condition:{kind:"time",reason:"Review",at}});
  function issue(overrides:object){
    const text=JSON.stringify({kind:"report",action:"hold",claim:"持仓复核",next:scan,...overrides});
    try{modelAction({text},"investment");}catch(e){if(e instanceof AnswerIssue)return e;throw e;}
    throw Error("Expected an invalid date");
  }
  const errors=[issue({next:{kind:"bar",reason:"close",deadline:bad}}),issue({expiresAt:bad}),
    issue({monitors:[monitor(bad)]}),issue({monitors:[monitor(bad+"Z"),monitor(bad)]}),
    issue({topics:[{asset:"CRYPTO/BTC",question:"Trend?",status:"active",reason:"test",reviewAt:bad}]})];
  expect(errors.map(e=>e.field)).toEqual(["next.deadline","expiresAt","monitors[0].condition.at",
    "monitors[1].condition.at","topics[0].reviewAt"]);
  const keys=errors.map(e=>correctionTrace(e,{revision:1} as Work,{} as Receipt,[]));
  expect(new Set(keys.map(k=>k.correctionKey)).size).toBe(keys.length);
  expect(correctionGate([keys[2]],keys[2])).toBe("repeated");
  expect(correctionGate([keys[2]],keys[3])).toBe("allow");
  expect(correctionGate([keys[2],keys[3]],keys[4])).toBe("limit");
});
