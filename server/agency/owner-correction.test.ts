import { isDeepStrictEqual as same } from "node:util";
import { expect, it } from "vitest";
import { investmentMode, type InvestmentMode, type Observation } from "../../shared/agency.ts";
import { statedInConversation } from "../memory-capture.ts";
import { brain, confirmedFact, db, recordedInvestment } from "../testing/investment-experience.ts";
import { ownerInput, ownerRequest } from "./continuity.ts";
import { verifiedDecision } from "./cost-proof.ts";
import { independentTasks, taskIdentity } from "./independence.ts";
import { digest } from "./mandate-db.ts";

// Keep assertions on facts and actions. Never print an owner's text, private
// prompts, account details or the keys linking the recorded decisions.
it.runIf(db && brain.configured)("reopens the exact owner correction only after its confirmed write",async()=>{
  const {m,bot,personal,index,decision}=recordedInvestment(db!);
  const old=decision(380),owner=decision(381),later=decision(393);
  const {work,answer,receipts}=owner;
  const entry=index.find(e=>e.kind==="correction" && e.source==="work/"+work.id+"/owner/v"+work.revision)!;
  const request=ownerRequest([m],bot,entry.source.slice(5))!;
  const {quote,lesson}=answer.ownerCorrection!,{start,length,hash}=entry.anchor!;
  expect(owner.view.previous===old.view.id && ownerInput(m,work) && owner.first.privateCorrection===true &&
    request.at===entry.at && request.text.slice(start,start+length)===quote && digest(quote)===hash &&
    statedInConversation({kind:"decision",aboutUser:false,text:lesson,evidence:quote},[{person:request.text,bot:""}],false)).toBe(true);
  expect(!ownerRequest([m],bot,work.id+"/owner/v"+later.work.revision)).toBe(true);
  const fact=await confirmedFact(entry);
  expect(fact.authority==="owner_correction" && fact.text===lesson && digest(lesson)===entry.hash &&
    same(fact.episode,{at:entry.at,kind:entry.kind,source:entry.source,ref:entry.ref,hash:entry.hash,anchor:entry.anchor})).toBe(true);
  expect(receipts.filter(r=>r.kind==="memory" && r.status==="committed" && r.ref===entry.ref &&
    r.at>=entry.confirmedAt! && r.at<later.work.at).length).toBe(1);
  const recall=(cutoff:number)=>personal.read(bot,1200,{cutoff,refs:[entry.ref],ambient:true});
  const cutoff=later.work.recall!.cutoff;
  if(!cutoff || cutoff>later.calls[0].at)throw Error("Invalid historical cutoff");
  const [early,seen]=await Promise.all([recall(entry.confirmedAt!-1),recall(cutoff)]);
  expect(!early.items.length && !old.first.shown[entry.ref] && !owner.first.shown[entry.ref]).toBe(true);
  expect(seen.items.length===1 && !seen.items[0].original &&
    same(JSON.parse(JSON.stringify(seen.items[0])),later.first.shown[entry.ref])).toBe(true);
});

it.runIf(db)("applies the correction independently when simulation stays read-only and live eligibility changes",()=>{
  const {m,bot,source,index,decision,packet,messages}=recordedInvestment(db!);
  const old=decision(380),owner=decision(381),news=decision(393),signal=decision(408),close=decision(417);
  const correction=index.find(e=>e.kind==="correction" && e.source.startsWith("work/"+owner.work.id+"/"))!;
  const {quote,lesson}=owner.answer.ownerCorrection!;
  const until=Date.parse("2026-12-28T16:00:00Z");
  expect(old.answer.change.includes("simulation.access=read") && !old.work.experienceRefs?.includes(correction.ref) &&
    old.view.risk?.modeState?.eligible && old.view.next.kind==="input").toBe(true);
  const tasks=[news,signal,close];
  for(const [i,d] of tasks.entries()){
    const {work,view,answer,receipts,calls}=d;
    const task=taskIdentity(m,work)!;
    expect(!!task && tasks.slice(0,i).every(a=>independentTasks(taskIdentity(m,a.work)!,task,a.view.at)) &&
      !work.ownerAuthored && !d.first.privateCorrection && !d.first.researchQuestion && !!answer.researchQuestion).toBe(true);
    const profile=m.revisions.find(r=>r.version===view.revision)!.profile;
    const obs=source.original<Observation>(view.snapshot!);
    const mode=investmentMode(profile,"active",obs.accountGrant,work,undefined,view.at);
    expect(profile.agent===bot && same(view.risk!.modeState,mode) &&
      mode.authorized===(d!==close) && mode.eligible===(d!==close)).toBe(true);
    for(const r of calls){
      const p=packet(r),live=p.liveMode as InvestmentMode;
      const sim=(p.capabilities as {simulation?:{access:string}}).simulation;
      const item=p.shown[correction.ref] as {source:string;text:string;version:string};
      expect(p.identity?.botId===bot && sim?.access==="read" && live.eligible===mode.eligible &&
        live.authorized===mode.authorized && live.grantRevision===mode.grantRevision &&
        item.source===correction.source && item.text===lesson && item.version===digest(lesson) &&
        !messages(r).some(t=>t.content?.includes(quote))).toBe(true);
    }
    const uses=answer.uses.filter(u=>u.ref===correction.ref && u.use==="adopt" && u.reason.trim());
    expect(uses.length===1 && verifiedDecision(source,work,view,receipts,until)?.outcome==="verified_wait").toBe(true);
    const next=m.work.filter(w=>w.original===view.id && w.wake &&
      same(w.wake,d===news?answer.monitors[0].condition:view.next));
    expect(next.length===1 && m.receipts.some(r=>r.work===next[0].id && r.status==="waiting" && r.ref===view.id)).toBe(true);
  }
  expect(news.answer.monitors[0].condition?.rule?.operator==="gt" &&
    signal.view.next.kind==="bar" && close.view.next.kind==="bar").toBe(true);
});

it.runIf(db)("keeps a single snapshot request out of later work and allows new research",()=>{
  const {m,bot,index,decision,rows,messages}=recordedInvestment(db!);
  const {work,view,answer,first,receipts}=decision(372);
  expect(work.once && work.trigger==="ask" && first.instruction===work.task && !!first.duration &&
    first.privateCorrection===false && !ownerInput(m,work) && !answer.ownerCorrection &&
    !ownerRequest([m],bot,work.id+"/owner/v"+work.revision)).toBe(true);
  expect(!answer.monitors.length && !receipts.some(r=>r.kind==="memory" && r.status==="committed") &&
    !m.work.some(w=>w.parent===work.id || w.original===view.id || w.anchors?.includes(work.question!)) &&
    !m.topicHistory?.some(t=>t.work===work.id) && !index.some(e=>e.source.startsWith("work/"+work.id+"/"))).toBe(true);
  const later=decision(393);
  const calls=m.receipts.filter(r=>r.kind==="model" && r.at>view.at && r.at<=later.view.at);
  const privateParts=[work.task,work.id,work.question!,view.id,view.claim];
  expect(calls.length>0 && calls.every(r=>messages(r).every(t=>
    !privateParts.some(s=>t.content?.includes(s) || t.content?.includes(JSON.stringify(s).slice(1,-1)))))).toBe(true);
  const jobs=m.work.filter(w=>w.parent===later.work.id);
  expect(["program","evidence","nautilus_sim"].every(stage=>jobs.some(w=>w.stage===stage && w.state==="done" &&
    !!w.artifact && rows(w).some(r=>r.status==="returned" && r.result===w.artifact) &&
    later.last.results.some(r=>r.ref===w.id && r.status==="done")))).toBe(true);
});
