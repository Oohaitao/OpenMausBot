import { isDeepStrictEqual as same } from "node:util";
import { expect, it } from "vitest";
import { numberedDecision, type Bar, type Observation, type Report } from "../../shared/agency.ts";
import { brain, confirmedFact, db, recordedInvestment } from "../testing/investment-experience.ts";
import { personalDecision } from "./continuity.ts";
import { verifiedDecision } from "./cost-proof.ts";
import { digest } from "./mandate-db.ts";
import { settledPrices } from "./review-evidence.ts";

type RecordSet=ReturnType<typeof recordedInvestment>;
type Decision=ReturnType<RecordSet["decision"]>;
const until=Date.parse("2026-12-31T06:23:00Z");
const mean=(bars:Bar[])=>bars.reduce((sum,b)=>sum+b.v,0)/bars.length;
const low=(bars:Bar[])=>Math.min(...bars.map(b=>b.l));
const lesson=({m,index}:RecordSet)=>index.find(e=>e.kind==="revision" &&
  e.source.startsWith("work/"+numberedDecision(m,331)!.work+"/view/"))!;

it.runIf(db && brain.configured)("binds the revision to the author's refuted direction and independent closes",async()=>{
  const audit=recordedInvestment(db!),{m,bot,source,decision,rows}=audit;
  const old=numberedDecision(m,330)!,work=m.work.find(w=>w.id===old.work)!;
  // One unrelated citation is restricted today. Use only the recorded claim
  // and settlement here. Do not reauthorize the old answer or its inputs.
  const saved=source.original<Report>(work.artifact!),review=decision(331);
  expect(rows(work).filter(r=>r.status==="recorded" && r.ref===old.id && r.result===work.artifact).length).toBe(1);
  expect(saved.id===old.id && saved.snapshot===old.snapshot && saved.claim===old.claim &&
    saved.claim.includes("偏弱") && review.work.original===old.id).toBe(true);
  const bars=source.original<Observation>(old.snapshot!).instruments[0].data.bars!;
  const b=bars.at(-1)!,prior=bars.slice(-21,-1);
  expect(b.c>low(prior) && b.v<mean(prior) && b.taker_buy_ratio!<0.5).toBe(true);
  const prices=settledPrices(old,Number(review.first.observedAt),source.original)!;
  expect(prices.interval===900 && prices.baseline.c===b.c && prices.closes.length===2 &&
    prices.closes[1].c>prices.closes[0].c && prices.closes[0].c>b.c).toBe(true);
  expect(verifiedDecision(source,review.work,review.view,review.receipts,until)?.outcome).toBe("verified_wait");
  const entry=lesson(audit),origin=personalDecision([m],bot,entry.source.slice(5))!;
  expect(origin.author===bot && origin.decision===review.view.id && origin.review?.decision===old.id &&
    origin.review.assessment.result==="refuted" && same(origin.review.assessment,review.answer.assessments?.[0]) &&
    origin.outcome?.evidence===old.outcome!.evidence && !origin.corrections.length).toBe(true);
  const reviewed=review.receipts.filter(r=>r.kind==="memory" && r.status==="reflection_reviewed" &&
    r.ref===entry.source && r.result===old.outcome!.evidence);
  const committed=review.receipts.filter(r=>r.kind==="memory" && r.status==="committed" && r.ref===entry.ref);
  expect(reviewed.length===1 && committed.length===1 && review.view.at<=reviewed[0].at &&
    reviewed[0].at<=entry.at && entry.at<=entry.confirmedAt! && entry.confirmedAt!<=committed[0].at).toBe(true);
  const fact=await confirmedFact(entry);
  expect(digest(fact.text)===entry.hash && same(fact.episode,{at:entry.at,ref:entry.ref,hash:entry.hash,
    source:entry.source,kind:"revision",category:"incident"})).toBe(true);
});

it.runIf(db && brain.configured)("recalls the provisional lesson by the original query and separates visibility from adoption",async()=>{
  const audit=recordedInvestment(db!),{m,bot,personal,packet,rows,decision}=audit;
  const entry=lesson(audit);
  for(const n of [330,331,336,337,339,340,444]){
    const view=numberedDecision(m,n)!,w=m.work.find(w=>w.id===view.work)!;
    const calls=rows(w).filter(r=>r.kind==="model" && r.trigger!=="intake");
    const cutoff=w.recall!.cutoff!,query=w.recall!.calls![0].query;
    expect(query.trim().length>0 && !/\p{Script=Han}/u.test(query) && !query.includes(entry.ref) &&
      cutoff<=calls[0].at && Math.floor(cutoff/1000)===packet(calls[0]).observedAt).toBe(true);
    const recalled=await personal.read(bot,1200,{cutoff,query,ambient:true});
    const item=recalled.items.find(e=>e.ref===entry.ref),visible=n>331;
    expect(!["disabled","unavailable"].includes(recalled.status) && !!item===visible &&
      (entry.confirmedAt!<=cutoff)===visible && !!w.experienceRefs?.includes(entry.ref)===visible).toBe(true);
    if(item)expect(item.source===entry.source && item.version===entry.hash && digest(item.text)===entry.hash &&
      item.confirmedAt===entry.confirmedAt && same(item.support,{kind:"counterexample",receipts:[]})).toBe(true);
    for(const call of calls){
      const p=packet(call),memory=p.memory as {reportRefs?:string[]};
      expect(p.identity?.botId===bot && !!memory?.reportRefs?.includes(entry.ref)===visible &&
        same(p.shown[entry.ref],item && JSON.parse(JSON.stringify(item)))).toBe(true);
    }
    if(!visible)continue;
    const {answer}=decision(n),uses=answer.uses.filter(u=>u.ref===entry.ref);
    expect(same(uses,view.uses.filter(u=>u.ref===entry.ref)) && (n===340?!uses.length:
      uses.length===1 && uses[0].use==="adopt" && !!uses[0].reason.trim())).toBe(true);
  }
},20000);

function windowAt({m,source}:RecordSet,d:Decision,includeLast=false){
  const obs=source.original<Observation>(d.work.snapshot!),instrument=obs.instruments[0];
  const bars=instrument.data.bars!.slice(-21),b=bars.at(-1)!;
  const shown=(d.last.shown["0.bars"] as {last:(Bar & {closedUTC:string})[]}).last;
  const {closedUTC,...sent}=shown.at(-1)!;
  expect(!!closedUTC && same(sent,b) && bars.length===21 && obs.scope.interval===900 &&
    obs.as_of===d.first.observedAt && bars.every((k,i)=>k.source===b.source && k.close_at===b.close_at-(20-i)*900 &&
      k.close_at<=k.available_at && k.available_at<=obs.as_of && k.close_at<=k.flow_available_at! &&
      k.flow_available_at!<=obs.as_of)).toBe(true);
  const prior=includeLast?bars.slice(1):bars.slice(0,-1);
  const job=m.work.find(w=>w.parent===d.work.id && w.stage==="fields" && w.inputs?.group==="bars" &&
    w.inputs.aggregate==="mean")!;
  const f=source.original<{snapshot:string;as_of:number;first:number;last:number;count:number;
    missing_windows:number;values:{v:number};available_at:number}>(job.artifact!);
  expect(f.snapshot===obs.id && f.as_of===obs.as_of && f.available_at<=obs.as_of &&
    f.first===prior[0].close_at && f.last===prior.at(-1)!.close_at && f.count===20 && !f.missing_windows &&
    d.last.results.some(r=>r.ref===job.id && same(r.data,f)) &&
    d.answer.uses.some(u=>u.ref===job.id && u.use==="adopt")).toBe(true);
  expect(f.values.v/mean(prior)).toBeCloseTo(1,10);
  return {b,prior,obs,product:instrument.product.id};
}

it.runIf(db)("waits for a full bar, confirms the break and retracts continuation on the next rebound",()=>{
  const audit=recordedInvestment(db!),{source,m,decision}=audit;
  const chain=[336,337,339,340].map(decision),[alert,breakdown,rebound,follow]=chain;
  for(const [i,d] of chain.entries()){
    expect(verifiedDecision(source,d.work,d.view,d.receipts,until)?.outcome).toBe("verified_wait");
    if(!i)continue;
    const prior=chain[i-1].view,trigger=d.receipts.filter(r=>r.status==="triggered");
    const prices=settledPrices(prior,Number(d.first.observedAt),source.original)!;
    const bar=source.original<Observation>(d.work.snapshot!).instruments[0].data.bars!.at(-1)!;
    expect(bar.taker_buy_volume!/bar.v).toBeCloseTo(bar.taker_buy_ratio!,10);
    expect((bar.taker_buy_volume!+bar.taker_sell_volume!)/bar.v).toBeCloseTo(1,10);
    const assessments=d.answer.assessments!.filter(a=>a.ref===prior.id || m.questions.some(q=>q.id===a.ref && q.view===prior.id));
    expect(d.work.original===prior.id && !d.work.ownerAuthored && same(d.work.wake,prior.next) &&
      d.receipts.some(r=>r.status==="waiting" && r.ref===prior.id) && trigger.length===1 &&
      trigger[0].at>=(prior.next.at??bar.close_at*1000) && trigger[0].at<=d.calls[0].at &&
      prices.closes.length===1 && prices.closes[0].c===bar.c && prices.closes[0].close_at===bar.close_at &&
      assessments.length===1 && assessments[0].result===(d===rebound?"refuted":"supported")).toBe(true);
  }
  const before=windowAt(audit,alert,true),down=windowAt(audit,breakdown),up=windowAt(audit,rebound);
  // Parse the precommitted levels from the original report, not from the
  // subsequent low. The later news watch has a different selling threshold.
  const plan=alert.answer.invalidation.replace(/(?<=\d),(?=\d{3}\b)/g,"").replace(/\s/g,"");
  const rule=plan.match(/完整15分钟收盘低于([\d.]+)，且主动买入占比低于50%、成交量高于此前20根均量([\d.]+).*?重点观察([\d.]+)是否继续失守/);
  if(!rule)throw Error("Missing precommitted price, flow and volume test");
  const [,support,volume,nextLow]=rule.map(Number);
  expect(Math.abs(volume-mean(before.prior))<=0.05 && before.b.c>support && down.b.c<support &&
    down.b.l===nextLow && down.b.c>nextLow && up.b.c>support).toBe(true);
  const job=m.work.find(w=>w.parent===alert.work.id && w.stage==="evidence" && w.inputs?.interval===180)!;
  const fast=source.original<Observation>(job.artifact!),shock=fast.instruments[0].data.bars!.at(-1)!;
  const result=alert.last.results.find(r=>r.ref===job.id)!;
  const {columns,values}=(result.window as {series:{bars:{columns:string[];values:number[][]}}}).series.bars;
  expect(fast.as_of===before.obs.as_of && fast.instruments[0].product.id===before.product &&
    (["c","close_at","v","taker_buy_ratio","flow_available_at"] as const).every(key=>
      values.at(-1)![columns.indexOf(key)]===shock[key]) && alert.answer.uses.some(u=>u.ref===job.id && u.use==="adopt") &&
    shock.available_at<=fast.as_of && shock.flow_available_at!<=fast.as_of && shock.close_at>before.b.close_at &&
    shock.c<low(before.prior) && shock.taker_buy_ratio!<0.5 && before.b.taker_buy_ratio!>0.5 &&
    alert.view.next.kind==="time" && alert.view.next.at===Date.parse("2026-12-27T13:45:10Z")).toBe(true);
  expect(same(before.prior,down.prior) && before.product===down.product && down.product===up.product &&
    down.b.close_at>fast.as_of && down.b.c<low(down.prior) && down.b.v>mean(down.prior) &&
    down.b.taker_buy_ratio!<0.5 && breakdown.answer.claim.includes("偏空") && breakdown.view.next.kind==="bar").toBe(true);
  expect(up.b.c>down.b.c && up.b.l>=down.b.l && up.b.v>mean(up.prior) && up.b.taker_buy_ratio!>0.5 &&
    rebound.answer.claim.includes("中性") && rebound.answer.change.includes("撤销") && rebound.view.next.kind==="bar" &&
    follow.view.reviewed===rebound.view.id).toBe(true);
});
