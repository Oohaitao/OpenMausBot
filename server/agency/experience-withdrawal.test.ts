import { expect, it } from "vitest";
import { brain, db, recordedInvestment } from "../testing/investment-experience.ts";
import { memoryDirectory } from "./evidence-access.ts";
import type { Host } from "./host.ts";
import { knowledgeBase } from "./knowledge.ts";
import { packets } from "./packet.ts";
import { deniedExchange, recallRestrictions } from "./recall-visibility.ts";
import { researchJobs } from "./research-jobs.ts";
import { knownArtifact, readableMandate } from "./result-view.ts";

const end=Date.parse("2026-12-31T08:25:00Z");
type Memory={reportRefs:string[];excluded?:{ref:string;reason:string}[]};
function recordedWithdrawals(){
  const audit=recordedInvestment(db!),{m,rows,packet}=audit;
  const all=m.work.flatMap(w=>(w.recall?.items??[]).filter(i=>i.external?.kind==="fact" && i.sent)
    .map(i=>({w,i,sent:rows(w).find(r=>r.id===i.sent)!}))).filter(t=>t.sent.at<end);
  const events=all.filter(t=>t.i.invalid==="withdrawn").map(({w,i,sent})=>{
    const calls=rows(w).filter(r=>r.kind==="model" && r.trigger!=="intake");
    const first=calls.find(r=>(packet(r).memory as Memory).excluded?.some(x=>x.ref===i.ref && x.reason==="withdrawn"))!;
    const aliases=all.filter(t=>t.i.remote===i.remote);
    const refs=new Set(aliases.map(t=>t.i.ref));
    const derived=m.knowledge.filter(k=>k.evidence?.sources.some(s=>refs.has(s)));
    const {lesson}=JSON.parse(i.text) as {lesson:string};
    expect(!!lesson && aliases.every(a=>a.i.text.includes(lesson))).toBe(true);
    return {w,i,sent,first,aliases,refs,derived,lesson};
  });
  expect(events.length).toBe(7);
  return {...audit,events};
}

// The first recorded exclusion is the observable boundary. A local withdrawal
// does not assert that the original was physically deleted from GBrain.
it.runIf(db)("drops each revoked body and resets the actual provider conversation on the next turn",()=>{
  const {m,events,messages,packet}=recordedWithdrawals();
  for(const {w,i,sent,first} of events){
    const before=packet(sent),after=packet(first);
    expect(sent.status==="received" && sent.at<first.at && !!sent.promptBoundary && !!first.promptBoundary &&
      sent.promptBoundary!==first.promptBoundary && (before.shown[i.ref] as {text:string}).text===i.text &&
      (before.memory as Memory).reportRefs.includes(i.ref) && !after.shown[i.ref] &&
      !(after.memory as Memory).reportRefs.includes(i.ref)).toBe(true);
    expect(messages(first).map(t=>t.role)).toEqual(["system","user"]);
    expect(m.receipts.find(r=>r.work===w.id && r.kind==="model" && r.at>sent.at)?.id===first.id).toBe(true);
  }
  const start=Math.min(...events.map(e=>e.first.at));
  const calls=m.receipts.filter(r=>r.kind==="model" && r.at>=start && r.at<end);
  expect(calls.length).toBe(351);
  for(const r of calls){
    const turns=messages(r),raw=JSON.stringify(turns),p=packet(r),refs=(p.memory as Memory).reportRefs;
    const facts=new Set(raw.match(/fact:[0-9]+/g));
    const includes=(s:string)=>turns.some(t=>t.content.includes(s) || t.content.includes(JSON.stringify(s).slice(1,-1)));
    for(const {first,lesson,refs:old,i,w,derived} of events){
      if(r.at<first.at)continue;
      // The same work may retain an opaque exclusion marker, never a usable reference.
      expect(!includes(lesson) && !includes(i.text) &&
        ![...old].some(ref=>p.shown[ref] || refs.includes(ref) || p.available.includes(ref) ||
          p.access?.memory?.includes(ref) || r.work!==w.id && raw.includes(ref)) &&
        !facts.has("fact:"+i.remote) &&
        !r.recallSources?.some(s=>s.key==="fact/"+i.remote || old.has(s.ref)) &&
        !derived.some(k=>includes(k.text) || raw.includes(k.id) || facts.has("fact:"+k.remote))).toBe(true);
    }
  }
  for(const {first,refs,derived} of events){
    const rejected=new Set([...refs,...derived.map(k=>k.id)]);
    expect(m.views.filter(v=>v.at>=first.at && v.at<end).every(v=>v.uses.every(u=>!rejected.has(u.ref)))).toBe(true);
  }
},20000);

it.runIf(db && brain.configured)("excludes aliases and the dependent account lesson from restore, history and current recall",async()=>{
  const {m,ledger,events,rows,decision}=recordedWithdrawals();
  const deny=()=>{throw Error("Unexpected host operation while checking reuse");};
  const host:Host={agents:deny,models:deny,available:deny,channels:deny,defaults:deny,infer:deny,notify:deny,tool:deny};
  const memory=knowledgeBase(ledger,brain);
  const gate=packets(ledger,host,memory,researchJobs(ledger,host,memory));
  const rules=recallRestrictions(m),visible=readableMandate(m);
  const blocked=events.flatMap(e=>e.aliases);
  const dependent=events.flatMap(e=>e.derived);
  expect(new Set(blocked.map(t=>t.i.ref)).size).toBe(39);
  expect(dependent.length===1 && dependent[0].evidence?.domain==="account" &&
    rules.deniesRef(dependent[0].id) && !memory.visibleRef(m,dependent[0].id)).toBe(true);
  const uses=m.work.flatMap(w=>(w.recall?.items??[]).filter(i=>i.ref===dependent[0].id)
    .map(i=>({w,i,sent:rows(w).find(r=>r.id===i.sent)!})));
  expect(uses.length).toBe(35);
  const inventory=await brain.worldFacts(events[0].i.external!.slug);
  expect(inventory.complete && inventory.items.length>0 && events.every(({i})=>
    i.external!.slug===events[0].i.external!.slug && !inventory.items.some(f=>f.id===i.remote) &&
    rules.deniesRef("fact:"+i.remote))).toBe(true);
  // The current gate pins legacy dependencies on this in-memory read only.
  // It must deny even a formerly valid request stored under another alias.
  for(const {w,i,sent} of [...blocked,...uses]){
    expect(rules.deniesItem(i) && !memory.visibleRef(m,i.ref,w) &&
      !knownArtifact(visible,sent.input!) && !knownArtifact(visible,sent.result!) &&
      !gate.reusable(m,w,sent) && deniedExchange(sent,rules)).toBe(true);
    const directory=memoryDirectory(w,ref=>memory.visibleRef(m,ref,w));
    expect(!directory.refs.includes("fact:"+i.remote) && !directory.refs.includes(i.ref)).toBe(true);
  }
  const clean=decision(450);
  expect(clean.calls.every(r=>gate.reusable(m,clean.work,r) &&
    knownArtifact(visible,r.input!) && knownArtifact(visible,r.result!))).toBe(true);
},20000);
