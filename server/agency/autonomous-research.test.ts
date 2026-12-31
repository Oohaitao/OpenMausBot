import { isDeepStrictEqual as same } from "node:util";
import { expect, it } from "vitest";
import type { Bar, Condition, DiscoveryEvent, Observation } from "../../shared/agency.ts";
import { db, recordedInvestment } from "../testing/investment-experience.ts";
import { authoredDecision, ownerInput } from "./continuity.ts";
import { verifiedDecision } from "./cost-proof.ts";
import { sameCutoff } from "./evidence-access.ts";
import { frozenSample } from "./method-proof.ts";
import { programEvidence } from "./program-evidence.ts";
import { toolJob } from "./reasoning.ts";
import { methodSources } from "./research-proof.ts";
import { settledPrices } from "./review-evidence.ts";
import { snapshotTiming } from "./window-evidence.ts";

const audit=it.runIf(db);
const end=Date.parse("2026-12-28T14:00:00Z");
const volume=(bs:Bar[])=>bs.reduce((sum,b)=>sum+b.v,0);
const mean=(bs:Bar[])=>volume(bs)/bs.length;

function closedBars(obs:Observation,width:number,count:number){
  const bars=obs.instruments[0].data.bars!,last=bars.at(-1)!;
  expect(obs.instruments.length===1 && obs.scope.interval===width && bars.length===count &&
    last.close_at===Math.floor(obs.as_of/width)*width && !!last.source && bars.every((b,i)=>
      b.source===last.source && b.close_at===last.close_at-(count-1-i)*width && b.t+width===b.close_at &&
      b.close_at<=b.available_at && b.available_at<=obs.as_of && b.close_at<=b.flow_available_at! &&
      b.flow_available_at!<=obs.as_of && b.v>0 && Math.abs(b.taker_buy_volume!/b.v-b.taker_buy_ratio!)<1e-10)).toBe(true);
  return bars;
}

// Match a condition already present at intake. A new threshold in the final
// report cannot serve as a forecast made before the news or signal arrived.
function research(n:396|408){
  const book=recordedInvestment(db!),{m,source,decision,rows}=book;
  const d=decision(n),{work,first,last}=d;
  const program=m.work.find(w=>w.parent===work.id && w.stage==="program")!;
  const obs=source.original<Observation>(work.snapshot!),bars=closedBars(obs,900,120);
  const event=work.scanEvents![0],key=n===396?"trigger.news":"trigger";
  const [shown]=first.shown[key] as (DiscoveryEvent & {eventId?:string;sourceId:string})[];
  expect(work.scanEvents!.length===1 && event.at<=event.available_at && event.available_at*1000<=work.at &&
    event.available_at<=obs.as_of && (shown.eventId??shown.id)===event.id && shown.sourceId===event.ref &&
    shown.at===event.at && shown.available_at===event.available_at && shown.title===event.title &&
    same(shown.trigger_value,event.trigger_value)).toBe(true);
  const monitors=first.monitors as {id:string;interval:number;condition:Condition;through:number}[];
  const prior=monitors.find(t=>t.condition.rule?.metric==="close" && t.condition.rule.operator==="gt")!;
  const registered=m.work.find(w=>w.id===prior.id)!;
  const {condition}=prior,watch=registered.wake!;
  expect(prior.interval===900 && prior.through===bars.at(-1)!.close_at &&
    registered.at<event.at*1000 && rows(registered).some(r=>r.ref===registered.original &&
      r.status==="waiting" && r.at<event.at*1000) &&
    condition.product===obs.instruments[0].product.id && same(watch,{...condition,reason:watch.reason}) &&
    condition.rule!.window===1 && same(condition.and?.map(t=>[t.metric,t.window,t.operator,t.threshold]),
      [["volume_ratio",20,"gt",1],["taker_buy_ratio",1,"gt",0.55]])).toBe(true);
  const result=last.results.find(r=>r.ref===program.id)!;
  return {...book,...d,obs,bars,program,event,watch,limit:condition.rule!.threshold,
    output:result.data as {result:unknown;orders_sent:number;orders_authorized:boolean;independent_validation:boolean}};
}

audit("attributes two new programs to the investor's first response and verifies the complete returned results",()=>{
  for(const n of [396,408] as const){
    const {m,bot,work,source,ledger,view,obs,first,last,calls,answer,program,receipts,output}=research(n);
    const [start,finish]=calls;
    const profile=m.revisions.find(r=>r.version===work.revision)!.profile;
    const prompt=source.original<{tools:{name:string}[];messages:{content:string}[]}>(start.input!);
    const chosen=source.original<{toolCalls:{name:string;arguments:string}[]}>(start.result!).toolCalls.map(toolJob);
    const children=m.work.filter(j=>j.parent===work.id);
    const code=program.inputs!.code as string;
    expect(calls.length===2 && calls.every(r=>r.status==="received" && r.model?.model===r.actualModel &&
      (!r.agent || r.agent===bot)) && profile.agent===bot && first.identity?.botId===bot && last.identity?.botId===bot &&
      (work.trigger===(n===396?"scan":"signal")) && !ownerInput(m,work) && !work.ownerAuthored && !work.replyTo &&
      !first.privateCorrection && first.goal===profile.goal && first.limits==="" && first.instruction===work.task &&
      !first.researchQuestion && !first.results.length && !first.access?.supplement && first.observedAt===obs.as_of &&
      prompt.tools.some(t=>t.name==="program") && prompt.tools.some(t=>t.name==="study")).toBe(true);
    expect(chosen.length===children.length && children.every(j=>j.state==="done" && j.snapshot===work.snapshot &&
      start.at+start.elapsedMs!<=j.at && j.finished!<=finish.at &&
      chosen.filter(action=>same(action,j.inputs)).length===1 &&
      answer.uses.some(u=>u.ref===j.id && u.use==="adopt" && u.reason.trim()))).toBe(true);
    expect(work.researchQuestion?.source==="tool" && work.researchQuestion.ref===program.id &&
      last.researchQuestion===program.task && !!code && !program.inputs!.fromMethod &&
      !prompt.messages.some(t=>t.content.includes(program.task) || t.content.includes(code) ||
        t.content.includes(JSON.stringify(code).slice(1,-1))) &&
      !m.work.some(j=>j.at<program.at && j.inputs?.code===code)).toBe(true);

    // frozenSample also reconstructs the first assignment and the original
    // decision, independently of the question stated in the final report.
    const {row,sample}=frozenSample(ledger,m,program.id)!;
    expect(row.status==="frozen" && row.at<end && sample.stance==="adopt" &&
      sample.criterion==="recomputable_output_only_v1" && sample.view===view.id &&
      same(source.original(program.artifact!),output) && output.independent_validation===false &&
      output.orders_sent===0 && output.orders_authorized===false).toBe(true);
    expect(methodSources(m,row,source.original)).toMatchObject({assigned:true,eligible:true,paper:false});
    expect(programEvidence(m,row,source.original)).toEqual({bound:true,dataset:true,output:true});
    expect(snapshotTiming(obs)).toMatchObject({missing:0,violations:0});
    expect(authoredDecision(m,bot,view) && verifiedDecision(source,work,view,receipts,end)?.outcome==="verified_wait").toBe(true);
  }
});

audit("recomputes ten rolling windows and distinguishes a price reclaim from a confirmed breakout after a headline",()=>{
  const {m,source,decision,view,rows,first,work,watch,bars,obs,limit,output,answer,event}=research(396);
  const prior=decision(395),last=bars.at(-1)!;
  const seen=(first.shown["0.bars"] as {last:Bar[]}).last;
  expect(prior.view.at<event.at*1000 && prior.answer.monitors.some(t=>same(t.condition,watch)) &&
    work.original===prior.view.id && event.kind==="news" && event.title.includes("below $48K") &&
    seen.length===1 && seen[0].close_at===last.close_at && event.available_at<last.close_at &&
    last.available_at<=obs.as_of && last.c>48000).toBe(true);
  const result=output.result as {rows:number[][];next:number};
  expect(result.rows.length).toBe(10);
  for(const [i,b] of bars.slice(-10).entries()){
    const at=bars.length-10+i,base=bars.slice(at-20,at);
    const row=result.rows[i];
    expect(same(row.slice(0,5),[b.close_at,b.available_at,b.h,b.l,b.c]) && row.length===7).toBe(true);
    expect(row[5]).toBeCloseTo(b.v/mean(base),4);
    expect(row[6]).toBeCloseTo(b.taker_buy_volume!/b.v,4);
  }
  expect(result.next).toBeCloseTo(mean(bars.slice(-20)),8);
  const ratio=last.v/mean(bars.slice(-21,-1)),share=100*last.taker_buy_volume!/last.v;
  expect(answer.claim.includes(ratio.toFixed(3)) && answer.claim.includes(share.toFixed(2)+"%") &&
    answer.change?.includes(result.next.toFixed(5)) && answer.invalidation.includes(String(limit))).toBe(true);
  const confirmed=settledPrices(prior.view,obs.as_of,source.original)!;
  expect(confirmed.closes.length===1 && confirmed.closes[0].c===last.c && confirmed.closes[0].close_at===last.close_at &&
    bars.at(-2)!.c<limit && last.c>limit && last.v<mean(bars.slice(-21,-1)) && last.taker_buy_ratio!<0.55 &&
    answer.uses.some(u=>u.ref==="trigger.news" && u.use==="reject" && u.reason.trim()) &&
    answer.uses.some(u=>u.ref==="0.bars" && u.use==="adopt") && view.next.kind==="condition" &&
    view.next.rule!.threshold>last.c && same(view.next.and,watch.and)).toBe(true);
  const retest=m.work.find(w=>w.original===view.id && w.wake?.kind==="price")!;
  const hit=retest.hit!,later=source.original<Observation>(retest.snapshot!).instruments[0].data.bars!.at(-1)!;
  expect(answer.monitors.some(t=>same(t.condition,retest.wake)) && retest.wake!.direction==="below" &&
    rows(retest).some(r=>r.status==="waiting" && r.ref===view.id) &&
    rows(retest).filter(r=>r.status==="triggered" && r.ref===view.id && r.at>=hit.available_at*1000).length===1 &&
    hit.available_at*1000>view.at && hit.observed<limit && hit.close_at===later.close_at &&
    hit.observed===later.c && later.source===last.source && later.available_at===hit.available_at).toBe(true);
});

type Series={constants:Record<string,unknown>;columns:string[];values:unknown[][]};
audit("rebuilds the parallel three-minute evidence and prior pivots, then reveals the requested close separately",()=>{
  const {m,source,rows,program,obs,work,event,view,answer,first,last,bars,limit,output}=research(408);
  const result=output.result as {pivots:number[][];baseline:number};
  const highs=bars.flatMap((b,i)=>{
    if(i<2 || i+2>=bars.length || b.h<=48500 || b.h>=49500)return [];
    return [-2,-1,1,2].every(j=>b.h>=bars[i+j].h)?[[b.close_at,b.h]]:[];
  });
  expect(highs.length===3 && same(highs,result.pivots) && first.observedAt===obs.as_of).toBe(true);
  const average=mean(bars.slice(-20));
  expect(result.baseline).toBeCloseTo(average,9);

  const job=m.work.find(j=>j.parent===work.id && j.stage==="evidence")!;
  const receipt=rows(job).find(r=>r.kind==="tool" && r.status==="returned")!;
  const extra=source.original<Observation>(job.artifact!);
  const sent=last.results.find(r=>r.ref===job.id)!;
  const window=sent.window as {as_of:number;interval:number;product:string;series:{bars:Series}};
  expect(receipt.result===job.artifact && receipt.at>=job.at && receipt.at+receipt.elapsedMs!<=job.finished! &&
    same(source.original(receipt.input!),{...job.inputs,snapshot:work.snapshot,as_of:obs.as_of}) &&
    job.at===program.at && sameCutoff(obs,extra) && !extra.later_evidence &&
    window.as_of===obs.as_of && window.interval===180 && window.product===obs.instruments[0].product.id &&
    extra.instruments[0].product.id===window.product).toBe(true);
  const short=closedBars(extra,180,24),{constants,columns,values}=window.series.bars;
  const delivered=values.map(row=>({...constants,...Object.fromEntries(columns.map((k,i)=>[k,row[i]]))}));
  expect(same(delivered,short)).toBe(true);
  const [signal]=event.trigger_value!.signals_triggered;
  const value=signal.value as {range_pct:number;baseline:number;windows:number;measure:number};
  const spike=short.at(-1)!,range=(b:Bar)=>100*(b.h-b.l)/b.l;
  const prior=short.slice(-21,-1).map(range).sort((a,b)=>a-b);
  const median=(prior[9]+prior[10])/2;
  expect(signal.metric==="range_spike" && signal.time_window==="3m" && spike.close_at===signal.observed_at &&
    event.at===spike.close_at && event.available_at>=spike.available_at && value.windows===20).toBe(true);
  expect(value.range_pct).toBeCloseTo(range(spike),10);
  expect(value.baseline).toBeCloseTo(median,10);
  expect(value.measure).toBeCloseTo(range(spike)/median,10);

  const base=bars.at(-1)!,partial=short.filter(b=>b.t>=base.close_at);
  const flow=partial.reduce((s,b)=>s+b.taker_buy_volume!,0)/volume(partial);
  const nearest=Math.min(...highs.map(([,h])=>h).filter(h=>h>limit));
  const claim=answer.claim.replaceAll(",",""),change=answer.change!.replaceAll(",","");
  expect(claim.includes(range(spike).toFixed(3)+"%") && claim.includes((range(spike)/median).toFixed(2)) &&
    change.includes(volume(partial).toFixed(3)) && change.includes(average.toFixed(5)) &&
    change.includes((volume(partial)/average).toFixed(2)) && change.includes((flow*100).toFixed(2)+"%") &&
    answer.invalidation.replaceAll(",","").includes(String(limit))).toBe(true);
  expect(partial.length===3 && base.c<limit && spike.c>limit && spike.h>nearest && spike.c<nearest &&
    volume(partial)>average && flow>0.55 && obs.as_of<base.close_at+900 &&
    answer.uses.some(u=>u.ref==="trigger" && u.use==="adopt") && answer.next.kind==="bar").toBe(true);

  // Only the market close and its reception time are needed from the later
  // observation. Do not run the old program or any follow-up operation.
  const follow=m.work.find(w=>w.original===view.id && w.wake?.kind==="bar")!,hit=follow.hit!;
  const next=source.original<Observation>(follow.snapshot!).instruments[0].data.bars!.at(-1)!;
  const close=settledPrices(view,end/1000,source.original)!.closes[0];
  expect(same(follow.wake,view.next) && rows(follow).some(r=>r.status==="waiting" && r.ref===view.id &&
    r.at>=view.at && r.at<hit.close_at*1000) && rows(follow).filter(r=>r.status==="triggered" &&
    r.ref===view.id && r.at>=hit.available_at*1000).length===1 &&
    hit.product===window.product && hit.close_at===base.close_at+900 && hit.close_at===close.close_at &&
    hit.available_at===close.available_at && hit.observed===close.c && next.c===close.c &&
    next.close_at===hit.close_at && next.source===base.source && next.available_at===hit.available_at &&
    next.c>limit && next.c<nearest && next.v>average && next.taker_buy_ratio!>0.55).toBe(true);
});
import { expect, it } from "vitest";
import { accountIndexEntity } from "./account-memory.ts";
import { authoredDecision } from "./continuity.ts";
import { verifiedDecision } from "./cost-proof.ts";
import { independentTasks, taskIdentity } from "./independence.ts";
import { paperWork } from "./records.ts";
import { programDataset } from "./program-evidence.ts";
import { brain, db, recordedInvestment } from "../testing/investment-experience.ts";
import { memoryEpoch } from "../memory-epoch.ts";
import type { Observation } from "../../shared/agency.ts";

const reuseAudit=it.runIf(db && brain.configured);
const cutoff22=Date.parse("2026-12-28T14:00:00Z");
function fieldsFor(m:any,w:any){return m.work.filter((j:any)=>j.parent===w.id&&j.stage==="fields"&&j.state==="done");}
function outFor(source:any,j:any){return source.original(j.artifact!);}
function fieldRows(source:any,j:any){return outFor(source,j).rows as Record<string,unknown>[];}

reuseAudit("reuses a verified method on an independent task, with fresh evidence and an explicit limit",async()=>{
  const {m,source,ledger,decision,bot,packet,rows}=recordedInvestment(db!);
  const first=decision(229),later=decision(243);
  const method=m.knowledge.find(k=>k.evidence?.method &&
    k.evidence.sources.includes(first.view.id) && k.evidence.work===first.work.id)!;
  const before=first.first,after=later.first;
  const firstId=taskIdentity(m,first.work)!,laterId=taskIdentity(m,later.work)!;
  const firstObs=source.original<Observation>(first.work.snapshot!);
  const laterObs=source.original<Observation>(later.work.snapshot!);
  const entity=accountIndexEntity(ledger,m,method,firstObs);
  const when=new Date(later.work.recall!.cutoff!).toISOString();
  const expanded=await brain.expandMemories({ids:["fact:"+method.remote!],level:"L2",
    entity,privateScope:true,asOf:when,knownAsOf:when});
  const body=JSON.parse(String(expanded.items[0]?.full_content));
  const recalled=later.work.recall!.items.find(i=>i.ref===method.id)!;
  const use=later.answer.uses.find(u=>u.ref===method.id)!;
  const jobs=fieldsFor(m,later.work);
  const bars=jobs.find(j=>j.inputs?.group==="bars")!;
  const factors=jobs.find(j=>j.inputs?.group==="factors")!;
  const oi=jobs.find(j=>j.inputs?.group==="derivatives")!;
  const evidence=m.work.find(j=>j.parent===later.work.id&&j.stage==="evidence")!;
  const factorRows=fieldRows(source,factors),oiRows=fieldRows(source,oi);
  expect(method.state==="committed" && !method.withdrawn && !method.reviewRequired &&
    method.evidence!.domain==="account" && method.evidence!.layer==="MEDIUM_TERM" &&
    method.evidence!.work===first.work.id && method.evidence!.sources.includes(first.view.id) &&
    method.remote && expanded.deniedCount===0 &&
    expanded.items.length===1 && body.text===method.text && body.source===method.source &&
    body.memory_epoch===memoryEpoch && body.pool===firstObs.scope.pool &&
    recalled.text===method.text && recalled.source===method.source &&
    recalled.at<=later.work.recall!.cutoff! && recalled.domain==="account" &&
    use.use==="adopt" && use.reason.includes("不因OI变化直接推断反转或新增多头")).toBe(true);
  expect(!paperWork(m,first.work.id) && !paperWork(m,later.work.id) &&
    independentTasks(firstId,laterId,first.work.finished!) &&
    firstObs.id!==laterObs.id && firstObs.as_of<laterObs.as_of &&
    first.work.id!==later.work.id && first.work.event!==later.work.event &&
    first.work.question!==later.work.question).toBe(true);
  expect(authoredDecision(m,bot,first.view) && authoredDecision(m,bot,later.view) &&
    verifiedDecision(source,first.work,first.view,first.receipts,cutoff22)?.outcome==="verified_wait" &&
    verifiedDecision(source,later.work,later.view,later.receipts,cutoff22)?.outcome==="verified_wait").toBe(true);
  expect(jobs.length===3 && jobs.every(j=>{
    const row=rows(j).find(r=>r.kind==="tool"&&r.status==="returned");
    const output=outFor(source,j),delivered=later.last.results.find(r=>r.ref===j.id);
    return row?.result===j.artifact && row.input &&
      (j.snapshot===later.work.snapshot || j.snapshot===evidence.artifact) &&
      delivered?.status==="done" && delivered.data && JSON.stringify(delivered.data)===JSON.stringify(output) &&
      later.answer.uses.some(u=>u.ref===j.id&&u.use==="adopt"&&u.reason.trim());
  })).toBe(true);
  expect(fieldRows(source,bars).length>=2 &&
    factors.inputs?.name==="TAKER_BUY_RATIO" && factorRows.length>=3 && factorRows.every(r=>
      Number(r.available_at)<=laterObs.as_of) &&
    oiRows.length>=3).toBe(true);
});

reuseAudit("rejects a remembered rule when the new evidence does not satisfy its scope",()=>{
  const {m,source,decision,packet}=recordedInvestment(db!);
  const current=decision(450);
  const rejected=m.knowledge.find(k=>k.text.startsWith("缩量反弹没有突破阻力"))!;
  const item=current.work.recall!.items.find(i=>i.ref===rejected?.id);
  const use=current.answer.uses.find(u=>u.ref===rejected?.id);
  const shown=current.last.shown[rejected.id] as {ref:string;text:string;source:string;accountEntity?:string};
  const factors=current.last.shown["0.factors"] as {factor_name:string;value:number}[];
  const ratio=factors.find(f=>f.factor_name==="VOLUME_SMA_RATIO")!;
  const buy=factors.find(f=>f.factor_name==="TAKER_BUY_RATIO")!;
  expect(item && item.text===rejected.text && use?.use==="reject" &&
    use.reason.includes("not currently triggered") &&
    ratio.value<1 && buy.value>0.45 &&
    current.answer.action==="wait" && current.view.risk?.orders_sent===0 &&
    current.view.next.kind==="condition").toBe(true);
  expect(shown.ref===item.ref && shown.text===item.text && shown.source===item.source &&
    !shown.accountEntity).toBe(true);
});
