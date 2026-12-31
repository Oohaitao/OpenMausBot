import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { expect, it } from "vitest";
import { numberedDecision, type Bar, type Observation, type Report } from "../../shared/agency.ts";
import { memoryEpoch } from "../memory-epoch.ts";
import { confirmedScopeDenial, paperDomain } from "../shared-memory.ts";
import { brain, db, recordedInvestment } from "../testing/investment-experience.ts";
import { accountIndexEntity } from "./account-memory.ts";
import { authoredDecision, macroConsumption, ownerRequest, personalDecision } from "./continuity.ts";
import { verifiedDecision } from "./cost-proof.ts";
import { evidenceReader } from "./evidence-domain.ts";
import { knowledgeBase, paperReceipt } from "./knowledge.ts";
import { digest } from "./mandate-db.ts";
import { macroEntity } from "./memory-sources.ts";
import { paperRef, paperWork, workAuthor } from "./records.ts";
import { settledPrices } from "./review-evidence.ts";
import { ROLE_IDS } from "./role-bindings.ts";
import { businessOrigin } from "./work-review.ts";

const end=Date.parse("2026-12-31T08:25:00Z");
const peers=Object.values(ROLE_IDS).filter(id=>id!==ROLE_IDS.investChief);
const audit=it.runIf(db && brain.configured);
type Self={ref:string;source:string;version:string;text:string;confirmedAt:number;original?:unknown};
type SimRead={domain:string;action:string;status:number;reviewWrite:{status:string;trade:string;fact:string};
  reply:{trades:unknown[]}};

// Use the same original references under each existing identity. No change
// to a mandate assignment or a bot's private index is needed.
audit("resolves personal work only for its recorded author across all four other roles",async()=>{
  const {m,bot,ledger,personal,index,decision}=recordedInvestment(db!);
  const revision=index.find(e=>e.source.startsWith("work/"+numberedDecision(m,331)!.work+"/view/"))!;
  const correction=index.find(e=>e.source.startsWith("work/"+numberedDecision(m,381)!.work+"/owner/"))!;
  const business=index.find(e=>e.source==="business/research/"+numberedDecision(m,325)!.work)!;
  const {work,view,first,answer}=decision(450),cutoff=work.recall!.cutoff!;
  const history=m.views.filter(v=>v.at<end);
  expect(peers.length===4 && history.length===451 && history.every(v=>workAuthor(m,v.work)?.owner===bot)).toBe(true);
  expect(personalDecision([m],bot,revision.source.slice(5))?.author===bot &&
    ownerRequest([m],bot,correction.source.slice(5))?.at===correction.at &&
    businessOrigin([m],ledger,bot,business.source)?.author===bot &&
    personalDecision([m],bot,work.id)?.decision===view.id).toBe(true);
  const original=await personal.read(bot,1200,{query:work.recall!.calls![0].query,cutoff,ambient:true});
  const refs=[correction.ref,revision.ref];
  expect(same(original.items.map(i=>i.ref),refs) && original.items.every(i=>
    same(JSON.parse(JSON.stringify(i)),first.shown[i.ref]) &&
    answer.uses.some(u=>u.ref===i.ref && u.use==="adopt" && u.reason.trim()))).toBe(true);
  for(const id of peers){
    const other=await personal.read(id,1200,{cutoff,refs,ambient:true});
    expect(!["unavailable","disabled"].includes(other.status) && !other.items.length &&
      !businessOrigin([m],ledger,id,business.source) && !ownerRequest([m],id,correction.source.slice(5)) &&
      !personalDecision([m],id,revision.source.slice(5)) && !personalDecision([m],id,work.id) &&
      history.every(v=>!authoredDecision(m,id,v))).toBe(true);
    const subject="openmausbot-self-"+digest(memoryEpoch+":"+id).slice(0,28);
    for(const entry of [correction,revision]){
      expect(await denied(entry.remote!,subject,new Date(cutoff).toISOString())).toBe(true);
    }
  }
},20000);

type Publisher={id:string;tasks?:{updatedAt:number;professionalTask?:{role:string;state:string;
  result?:{lesson?:string;source_ids?:string[];events?:{summary:string}[]}}}[]};
audit("retains the intelligence lead's credit for a shared lesson while the investor chooses when it applies",async()=>{
  const {m,bot,source,index,decision}=recordedInvestment(db!);
  const first=decision(403),events=first.work.scanEvents!,event=events[0];
  const fact=first.work.recall!.items.find(i=>i.external?.provenance==="macro:"+event.ref)!;
  const until=first.work.recall!.cutoff!,trigger=first.first.shown["trigger.news"] as
    {sourceId:string;source:string;summary:string;available_at:number}[];
  expect(events.length===8 && trigger.length===8 && trigger.every((t,i)=>t.source==="情报负责人" &&
    t.sourceId===event.ref && events[i].ref===event.ref && t.summary===events[i].summary &&
    t.available_at===event.available_at && t.available_at*1000<=until)).toBe(true);
  const publicFact=await brain.expandWorld("fact:"+fact.remote,"L2",until,macroEntity);
  expect(publicFact.kind==="fact" && publicFact.complete && publicFact.entry.full_content===fact.text &&
    publicFact.entry.provenance===fact.external!.provenance && digest(fact.text)===fact.external!.revision).toBe(true);
  const content=JSON.parse(fact.text) as {lesson:string;source_ids:string[];available_at:number};
  const bots=JSON.parse(readFileSync(join(dirname(dirname(db!)),"bots.json"),"utf8")) as Publisher[];
  const authors=bots.flatMap(b=>b.tasks?.filter(t=>t.professionalTask?.role==="news" &&
    t.professionalTask.state==="completed" && t.professionalTask.result?.lesson===content.lesson &&
    same(t.professionalTask.result.source_ids,content.source_ids) && t.updatedAt<=content.available_at*1000 &&
    trigger.every(e=>t.professionalTask!.result!.events?.some(s=>s.summary===e.summary))).map(()=>b.id)??[]);
  expect(authors.length===1 && authors[0]===ROLE_IDS.intelSpecialist &&
    content.available_at===event.available_at && !index.some(e=>e.remote===fact.remote || e.hash===digest(fact.text))).toBe(true);
  expect(macroConsumption([m],m.owner!,event.ref!)).toEqual({received:1,assessed:0,grouped:1});
  expect(!first.first.shown[fact.ref] && first.first.access?.memory?.includes("fact:"+fact.remote)).toBe(true);
  const aliases=new Set<string>();
  for(const n of [403,405,417,450]){
    const {work,view,answer,last,receipts}=decision(n);
    const item=work.recall!.items.find(i=>i.remote===fact.remote && i.domain==="shared")!;
    const delivered=last.shown[item.ref] as typeof item;
    const use=answer.uses.find(u=>u.ref===item.ref);
    expect(!item.invalid && !work.experienceRefs?.includes(item.ref) && delivered.domain==="shared" &&
      same(delivered.external,fact.external) && delivered.text===fact.text && last.identity?.botId===bot &&
      use?.use===(n===417?"reject":"adopt") && !!use.reason.trim()).toBe(true);
    aliases.add(item.ref);
    if(n!==450)expect(verifiedDecision(source,work,view,receipts,end)?.outcome).toBe("verified_wait");
  }
  expect(aliases.size).toBe(4);
});

async function denied(id:string,entity:string|undefined,when:string){
  try{
    const result=await brain.expandMemories({ids:["fact:"+id],level:"L2",entity,privateScope:!!entity,
      asOf:when,knownAsOf:when});
    return result.deniedCount===1 && !result.items.length;
  }catch(error){return confirmedScopeDenial(error);}
}

audit("keeps the original simulator receipt separate from the live account and personal lessons",async()=>{
  const {m,source,ledger,bot,index,decision,rows}=recordedInvestment(db!);
  const study=decision(393),live=decision(450),cutoff=live.work.recall!.cutoff!;
  const fill=m.work.find(w=>w.parent===study.work.id && w.stage==="nautilus_sim" &&
    (w.inputs?.request as {action:string}).action==="fills")!;
  const sim=source.original<SimRead>(fill.artifact!);
  const receipt=await paperReceipt(brain,sim.reply.trades);
  expect(sim.domain===paperDomain && sim.status===200 && sim.action==="fills" &&
    receipt?.status==="write_confirmed" && same(receipt,sim.reviewWrite) &&
    rows(fill).some(r=>r.status==="returned" && r.result===fill.artifact) &&
    study.last.results.some(r=>r.ref===fill.id && same(r.data,sim)) &&
    study.answer.uses.some(u=>u.ref===fill.id && u.use==="reject" && u.reason.trim())).toBe(true);
  expect(verifiedDecision(source,study.work,study.view,study.receipts,end)?.outcome).toBe("verified_wait");
  const domain=evidenceReader(m);
  const mixed=m.views.filter(v=>v.at<end && paperWork(m,v.work));
  expect(mixed.length===55 && mixed.includes(study.view) && mixed.every(v=>domain(v)!=="live" &&
    !personalDecision([m],bot,v.work) && !m.knowledge.some(k=>k.view===v.id) &&
    !index.some(e=>e.source.startsWith("work/"+v.work+"/")))).toBe(true);

  const obs=source.original<Observation>(live.work.snapshot!),when=new Date(cutoff).toISOString();
  const items=live.work.recall!.items.filter(i=>i.domain==="account");
  const entity=items[0].accountEntity!;
  const other=obs.portfolio.accounts.map(a=>"alpha-adaptive-account-"+a.id).find(s=>s!==entity);
  if(!other)throw Error("Missing second account in the frozen observation");
  expect(items.length===2 && !!entity && entity!==paperDomain).toBe(true);
  const result=await brain.expandMemories({ids:items.map(i=>"fact:"+i.remote),level:"L2",
    entity,privateScope:true,asOf:when,knownAsOf:when});
  expect(!result.deniedCount && result.items.length===items.length).toBe(true);
  for(const item of items){
    const original=m.knowledge.find(k=>k.id===item.ref)!;
    const record=result.items.find(x=>x.id==="fact:"+item.remote)!;
    const anchor=record.anchor as Record<string,unknown>,body=JSON.parse(String(record.full_content));
    const shown=live.last.shown[item.ref] as typeof item;
    expect(accountIndexEntity(ledger,m,original,obs)===entity && item.accountEntity===entity &&
      anchor.entity_slug===entity && String(anchor.fact_id)===item.remote && Date.parse(String(anchor.ingested_at))<=cutoff &&
      !anchor.is_invalidated && !anchor.superseded_by && !anchor.is_withdrawn && !anchor.expired_at &&
      original.remote===item.remote && body.pool===obs.scope.pool && body.memory_epoch===memoryEpoch &&
      body.source===original.source && body.layer===item.layer && body.text===original.text &&
      shown.text===body.text && shown.source===body.source && !shown.accountEntity).toBe(true);
    const use=live.answer.uses.find(u=>u.ref===item.ref);
    const adopted=original.view===numberedDecision(m,15)!.id;
    expect((adopted || original.view===numberedDecision(m,26)!.id) &&
      use?.use===(adopted?"adopt":"reject") && !!use.reason.trim()).toBe(true);
    expect(await denied(item.remote,other,when)).toBe(true);
  }

  // Check explicit denials, not empty searches or transport failures. The
  // simulator's positive proof is its own confirmed write and read above.
  const self=index.find(e=>e.ref===live.work.experienceRefs![0])!;
  for(const [id,wrong] of [[self.remote!,[entity,paperDomain,undefined]],
    [items[0].remote,[self.entity,paperDomain,undefined]],
    [receipt!.fact,[self.entity,entity,undefined]]] as const){
    for(const scope of wrong)expect(await denied(id,scope,when)).toBe(true);
  }
},20000);

audit("only carries verified author and feedback links into ordinary investment prompts, including failed calls",()=>{
  const {m,bot,ledger,source,index,packet}=recordedInvestment(db!);
  const memory=knowledgeBase(ledger,brain);
  const calls=m.receipts.filter(r=>r.kind==="model" && r.at>=Date.parse("2026-12-30T20:44:15Z") && r.at<end);
  expect([calls.length,new Set(calls.map(r=>r.work)).size,calls.filter(r=>r.status==="received").length,
    calls.filter(r=>r.status==="professional_invalid_json").length]).toEqual([80,29,79,1]);
  const personalRefs=numberedDecision(m,450)!.uses.filter(u=>u.ref.startsWith("self-")).map(u=>u.ref);
  expect(new Set(personalRefs).size).toBe(2);
  const sim=m.work.filter(w=>w.stage==="nautilus_sim" && w.state==="done" && w.at<end);
  const privateKeys=new Set(sim.map(w=>w.id)),privateFacts=new Set<string>();
  for(const w of sim){
    const raw=source.original<SimRead>(w.artifact!);
    expect(raw.domain===paperDomain).toBe(true);
    if(raw.reviewWrite?.trade){
      privateKeys.add(raw.reviewWrite.trade);
      privateFacts.add("fact:"+raw.reviewWrite.fact);
    }
  }
  expect(privateFacts.size).toBe(1);
  let handovers=0,mixed=0;
  for(const r of calls){
    const w=m.work.find(w=>w.id===r.work)!,p=packet(r);
    const request=source.original<{tools?:{name:string}[]}>(r.input!),raw=JSON.stringify(request);
    const self=Object.keys(p.shown).filter(key=>key.startsWith("self-"));
    expect(w.recall!.cutoff!<=r.at && r.agent===bot && p.identity?.botId===bot && p.evidenceDomain==="live" &&
      !!r.recallSources && !r.recallSuppressed && !request.tools?.some(t=>t.name==="nautilus_sim") &&
      !raw.includes(paperDomain) && ![...privateKeys].some(k=>raw.includes(k)) &&
      !raw.match(/fact:[0-9]+/g)?.some(k=>privateFacts.has(k)) &&
      !p.results.some(t=>t.kind==="nautilus_sim") && ![...p.available,...Object.keys(p.shown)].some(paperRef)).toBe(true);
    expect(self.length===2 && self.every(ref=>{
      const entry=index.find(e=>e.ref===ref),item=p.shown[ref] as Self;
      return personalRefs.includes(ref) && !!entry && ["correction","revision"].includes(entry.kind) && !item.original &&
        entry.confirmedAt!<=w.recall!.cutoff! && item.confirmedAt===entry.confirmedAt && item.ref===ref &&
        item.source===entry.source && digest(item.text)===entry.hash && item.version===entry.hash;
    })).toBe(true);
    const refs=(p.memory as {reportRefs:string[]}).reportRefs;
    expect(self.every(ref=>refs.includes(ref)) && refs.every(ref=>self.includes(ref) ||
      memory.visibleRef(m,ref,w) && w.recall!.items.some(i=>i.ref===ref && i.at<=w.recall!.cutoff! &&
        r.recallSources?.some(s=>s.ref===ref && !s.invalid)))).toBe(true);
    const links=(p.handover as {sources:{view:string}[]}|undefined)?.sources;
    if(links?.length){
      handovers++;
      for(const link of links){
        const past=m.views.find(v=>v.id===link.view)!;
        expect(past.at<r.at && same(link,JSON.parse(JSON.stringify({view:past.id,...workAuthor(m,past.work)})))).toBe(true);
      }
    }
    const review=p.shown.reviewResult as {question:string;decisionAt:number;author:unknown;ownFeedback?:boolean;prices?:unknown};
    const prior=m.views.find(v=>v.id===m.questions.find(q=>q.id===review.question)?.view)!;
    const author=workAuthor(m,prior.work)!;
    expect(prior.at===review.decisionAt && prior.at<r.at && (typeof review.author==="string"?
      review.author===author.owner && !review.ownFeedback:
      same(review.author,JSON.parse(JSON.stringify(author))) && !!review.ownFeedback===authoredDecision(m,bot,prior))).toBe(true);
    if(paperWork(m,prior.work)){
      mixed++;
      expect(!review.ownFeedback && prior.id===numberedDecision(m,432)!.id && (!review.prices ||
        same(review.prices,settledPrices(prior,Number(p.observedAt),source.original)))).toBe(true);
    }
  }
  expect([handovers,mixed]).toEqual([14,7]);
},20000);

it.runIf(db)("applies both personal lessons to new market evidence and reuses the three-part watch",()=>{
  const {m,source,decision,bot}=recordedInvestment(db!);
  const plan=decision(444),signal=decision(450),scan=decision(451);
  const trigger=signal.answer.next;
  if(trigger.kind!=="monitor")throw Error("Expected a reference to the existing watch");
  const watch=m.work.find(w=>w.original===plan.view.id && w.id===trigger.ref)!;
  const next=watch.wake!;
  expect(new Set(plan.work.experienceRefs).size).toBe(2);
  expect(next.kind==="condition" && next.rule?.metric==="close" && next.rule.operator==="lt" &&
    same(next.and?.map(t=>[t.metric,t.window,t.operator,t.threshold]),
      [["volume_ratio",20,"gt",1],["taker_buy_ratio",1,"lt",0.45]])).toBe(true);
  for(const d of [signal,scan]){
    const {work,view,answer,last,receipts}=d,obs=source.original<Observation>(work.snapshot!);
    // A reused monitor is a reference in the answer and the resolved condition
    // in the saved report. Check both ends without relaxing the report verifier.
    const saved=source.original<Report>(work.artifact!);
    const fields=["claim","action","counter","invalidation","uses","assessments"] as const;
    expect(saved.work===work.id && saved.id===view.id && saved.revision===work.revision &&
      saved.at===view.at && saved.at<end && saved.snapshot===work.snapshot && view.snapshot===saved.snapshot &&
      same(saved.next,view.next) && same(saved.risk,view.risk) && same(saved.reviewWindow,view.reviewWindow) &&
      fields.every(k=>same(answer[k],saved[k]) && same(saved[k],view[k]))).toBe(true);
    const bars=obs.instruments.find(i=>i.product.id===next.product)!.data.bars!;
    const b=bars.at(-1)!,prior=bars.slice(-21,-1);
    const shown=(last.shown["0.bars"] as {last:Bar[]}).last.at(-1)!;
    expect(b.close_at===shown.close_at && b.c===shown.c && b.taker_buy_ratio===shown.taker_buy_ratio &&
      prior.length===20 && obs.as_of===last.observedAt && bars.slice(-21).every((t,i)=>
        t.close_at===b.close_at-(20-i)*900 && t.source===b.source && t.available_at<=obs.as_of &&
        t.flow_available_at!<=obs.as_of)).toBe(true);
    const ratio=b.v*20/prior.reduce((s,t)=>s+t.v,0);
    expect((ratio>1)===(d===scan) && b.c>next.rule!.threshold && b.taker_buy_ratio!>0.45).toBe(true);
    // The displayed SMA includes the current bar. The watch excludes it.
    const factors=last.shown["0.factors"] as {factor_name:string;value:number;close_at:number;available_at:number}[];
    const sma=factors.find(f=>f.factor_name==="VOLUME_SMA_RATIO")!;
    expect(sma.close_at===b.close_at && sma.available_at<=obs.as_of && (sma.value>1)===(ratio>1)).toBe(true);
    expect(sma.value).toBeCloseTo(b.v*20/bars.slice(-20).reduce((s,t)=>s+t.v,0),10);
    expect(authoredDecision(m,bot,view) && plan.work.experienceRefs!.every(ref=>
      answer.uses.some(u=>u.ref===ref && u.use==="adopt" && u.reason.trim())) &&
      answer.action==="wait" && answer.next.kind==="monitor" && answer.next.ref===watch.id &&
      same(view.next,{...next,reason:answer.next.reason}) && view.risk?.status==="NO_INTENT" &&
      view.risk.orders_sent===0 && !!settledPrices(view,end/1000,source.original)).toBe(true);
    const events=receipts.filter(r=>r.kind==="event" && r.at>=view.at && r.at<end);
    const recorded=events.filter(r=>r.status==="recorded" && r.ref===view.id && r.result===work.artifact);
    const reused=events.filter(r=>r.status==="reused");
    expect(recorded.length===1 && reused.length===1 && reused[0].ref===watch.id && recorded[0].at<=reused[0].at &&
      events.filter(r=>r.status==="silent" && r.ref===view.id).length===1 &&
      !receipts.some(r=>r.kind==="message" && r.ref===view.id && r.at<end)).toBe(true);
    expect(m.work.some(w=>w.original===view.id && w.wake && w.at<end)).toBe(false);
  }
});
