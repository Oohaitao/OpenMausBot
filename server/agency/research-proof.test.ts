import { expect, it } from "vitest";
import { auditSource } from "./audit-source.ts";
import { auditResearch, methodSources, provenResearchQuestion } from "./research-proof.ts";
import { paperWork } from "./records.ts";

const db=process.env.OMB_L4_AUDIT_DB;
const from=Date.parse("2026-12-20T00:00:00Z"),until=Date.parse("2026-12-29T00:00:00Z");

it.runIf(db)("distinguishes a recorded assignment from a rooted, single-domain method",()=>{
  const source=auditSource(db!),m=source.mandate;
  expect(auditResearch(m,source.original,from,until)).toMatchObject({
    total:77,verified:73,unrooted:10,paperLinked:55,cancelled:2,
    frozen:43,assignedMethods:43,paperMethods:40,unavailablePrior:2,eligibleSources:3,
  });
  const rows=m.work.filter(w=>w.researchQuestion && w.finished && w.finished>=from && w.finished<until);
  // Unrelated legacy order shapes cannot prove a trade or erase the question that was asked.
  const reports=rows.filter(w=>w.researchQuestion!.source==="report");
  expect(reports).toHaveLength(17);
  expect(reports.every(w=>provenResearchQuestion(m,w,source.original))).toBe(true);
  const unverified=rows.filter(w=>!provenResearchQuestion(m,w,source.original));
  expect(unverified.map(w=>m.work.find(j=>j.id===w.researchQuestion!.ref)?.state).sort())
    .toEqual(["blocked","cancelled","cancelled","cancelled"]);
});

it.runIf(db)("binds the research call to the packet, evidence access and opened method",()=>{
  const s=auditSource(db!),m=s.mandate;
  const assignments=m.work.flatMap(w=>{
    if(w.researchQuestion?.source!=="tool" || !w.finished || w.finished<from || w.finished>=until)return [];
    const job=m.work.find(j=>j.id===w.researchQuestion!.ref);
    if(job?.state!=="done")return [];
    const r=m.receipts.findLast(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake" && r.at<=job.at)!;
    return [{w,job,r}];
  });
  const sources=assignments.filter(o=>o.job.inputs?.source);
  const methods=assignments.filter(o=>o.job.inputs?.fromMethod);
  expect(sources).toHaveLength(2);
  expect(methods).toHaveLength(5);
  expect(methods.every(o=>paperWork(m,o.w.id))).toBe(true);
  for(const {w,job,r} of [...sources,...methods]){
    expect(provenResearchQuestion(m,w,s.original)).toBe(true);
    const other=assignments.find(o=>o.w.snapshot!==w.snapshot)!.r;
    for(const patch of [{input:other.input},{actualModel:"other"},{identityVersion:"other"},{at:w.at-1},
      {elapsedMs:job.at-r.at+1},{status:"requested"},{agent:"other"}]){
      expect(provenResearchQuestion({...m,receipts:m.receipts.map(x=>x===r?{...r,...patch}:x)},w,s.original)).toBe(false);
    }
    const denied=<T,>(key:string):T=>{
      if(key!==r.input)return s.original(key);
      const body=s.original<{messages:{role:string;content:string}[]}>(key);
      for(const msg of body.messages.filter(msg=>msg.role==="user")){
        const p=JSON.parse(msg.content);
        if(p.access)delete p.access.sources;
        if(p.shown && job.inputs?.fromMethod)delete p.shown[String(job.inputs.fromMethod)];
        msg.content=JSON.stringify(p);
      }
      return body as T;
    };
    expect(provenResearchQuestion(m,w,denied)).toBe(false);
    if(job.inputs?.source){
      const receipts=m.receipts.map(x=>x===r?{...r,originals:{}}:x);
      expect(provenResearchQuestion({...m,receipts},w,s.original)).toBe(false);
    }
    const work=m.work.map(c=>c===job?{...c,sourceSnapshot:other.input}:c);
    expect(provenResearchQuestion({...m,work},w,s.original)).toBe(false);
  }
});

it.runIf(db)("verifies the actual follow-up call even if the first assignment is intact",()=>{
  const s=auditSource(db!),m=s.mandate;
  const later=m.receipts.flatMap(r=>{
    if(r.action!=="冻结研究方法" || r.at<from || r.at>=until)return [];
    const w=m.work.find(w=>w.id===r.work)!,job=m.work.find(w=>w.id===r.ref)!;
    return w.researchQuestion?.ref===job.id?[]:[{w,job,r}];
  });
  expect(later).toHaveLength(8);
  for(const {w,job,r} of later){
    expect(methodSources(m,r,s.original)).toMatchObject({assigned:true,paper:true,eligible:false});
    const model=m.receipts.findLast(t=>t.work===w.id && t.kind==="model" && t.trigger!=="intake" && t.at<=job.at)!;
    const receipts=m.receipts.map(t=>t===model?{...t,status:"unavailable"}:t);
    expect(methodSources({...m,receipts},r,s.original)).toMatchObject({assigned:false,eligible:false});
  }
});
