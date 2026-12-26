import { expect, it } from "vitest";
import type { Receipt, Work } from "../../shared/agency.ts";
import { auditSource } from "./audit-source.ts";
import { AnswerIssue, checkRefs, correctionKey, diagnose } from "./correction.ts";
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
