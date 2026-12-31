// Before any market values: only coverage, identity, clocks, overlap and access metadata.
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {auditSource} from "../../../server/agency/audit-source.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {binding, requireProof as check} from "../p3/native.ts";
import {git, sha} from "../p3/register.ts";

export const root=import.meta.dirname;
export const privateRoot=join(process.cwd(),".git/p35");
export const read=(name:string)=>JSON.parse(readFileSync(name,"utf8"));
export const timestamp=(date:string)=>Date.parse(date)/1000;
export const iso=(t:number)=>new Date(t*1000).toISOString();
export const horizon=timestamp("2026-12-31T14:00:00Z");
export const calibration=["2026-11-25T00:00Z","2026-11-29T00:00Z"].map(timestamp);
export const reserve=["2026-12-06T00:00Z","2026-12-13T00:00Z"].map(timestamp);
export const anchors=[
  "12-23T18:00","12-24T06:00","12-24T18:00","12-25T06:00","12-25T18:00","12-26T07:30",
  "12-26T22:15","12-27T13:30","12-28T01:00","12-28T13:00","12-30T22:00","12-31T08:45"
].map(k=>timestamp("2026-"+k+"Z"));
export const windows=anchors.map((close,i)=>({id:"W"+String(i+1).padStart(2,"0"),
  start:close-30*900,close,steps:[close+60,close+960,close+1860],end:close+2760,
  knownExample: [7,9,10,11].includes(i)}));
export const arms=["D0","D1","D2"] as const;
export type Arm=typeof arms[number];
export const order=(i:number,j:number)=>Array.from({length:3},(_,k)=>arms[(i+j+(i%2?2:1)*k)%3]);
export const plan=windows.flatMap((w,i)=>w.steps.flatMap((at,j)=>order(i,j).map(arm=>({id:w.id,at,arm}))));
export const path=(n:string)=>join(root,n);
export const archive=(n:string)=>join(privateRoot,n);
export function assertRanges(hold:number[],friction:number[],w:typeof windows){
  const prior=read(join(root,'../p3/round-1.json'));
  const seen=[...prior.windows.map((r:{start:number;reviewCutoff:number})=>[r.start,r.reviewCutoff]),
    [timestamp("2026-12-30T00:00Z"),timestamp("2027-01-01T00:00Z")]];
  const intervals=[friction,hold,...w.map(x=>[x.start,x.end])];
  check(intervals.every(([a,b],i)=>Number.isSafeInteger(a)&&Number.isSafeInteger(b)&&a<b&&
    (i===0||intervals[i-1][1]<a)),"partition overlap");
  check(seen.every(([a,b])=>hold[1]<a||hold[0]>b),"known case in reserve");
  check(w.every(x=>x.start===x.close-27000&&x.end===x.close+2760&&x.end<horizon&&
    x.steps.length===3&&x.steps.every((v,i)=>v===x.close+60+i*900)),"lookback or follow-up");
  for(const r of prior.windows)check(w.every(x=>x.end<r.start||x.start>r.reviewCutoff),"reused P3 interval");
}

export function inventory(source:ReturnType<typeof auditSource>){
  const m=source.mandate,until=horizon*1000;
  const views=m.views.filter(v=>v.at<until),receipts=m.receipts.filter(r=>r.at+(r.elapsedMs??0)<until);
  const works=m.work.filter(w=>w.at<until);
  const drills=m.drills?.filter(d=>d.createdAt<until)??[];
  const snapshots=[...new Set(works.map(w=>w.snapshot).filter(Boolean))].map(h=>
    source.original<import("../../../shared/agency.ts").Observation>(h!)).filter(o=>o.fetched_at<horizon && o.as_of<horizon);
  const terms=snapshots.flatMap(o=>o.instruments.flatMap(i=>i.trading_terms?[o.as_of]:[]));
  const first=Math.min(...snapshots.map(o=>o.instruments.reduce((v,i)=>
    Math.min(v,...(i.data.bars??[]).map(b=>b.t)),Infinity)));
  check(first>reserve[1] && drills.every(d=>d.cutoff>reserve[1]) &&
    views.every(v=>v.at/1000>reserve[1]),"exposed history");
  const keys=[...new Set(receipts.filter(r=>!r.recallSuppressed&&["tool","model"].includes(r.kind))
    .flatMap(r=>[r.input,r.result]).filter((h):h is string=>!!h))];
  for(const k of keys){
    const data=JSON.stringify(source.original(k));
    const stamps=data.matchAll(/(?<!\d)179\d{7}(?:\d{3})?(?!\d)/g);
    check(!/2026-12-(0[6-9]|1[012])/.test(data)&&![...stamps].some(m=>{
      const t=Number(m[0].slice(0,10));return t>=reserve[0]&&t<reserve[1];
    }),"prior timestamp in protected interval");
  }
  const ages=views.slice(1).map((v,i)=>v.at-views[i].at);
  const range=(ts:number[])=>[iso(Math.min(...ts)),iso(Math.max(...ts))];
  return {judgments:views.length,judgmentTimes:range(views.map(v=>v.at/1000)),
    gapsOver24h:ages.filter(x=>x>86400000).length,longestGapMs:Math.max(...ages),
    snapshotCount:snapshots.length,snapshotTimes:range(snapshots.map(o=>o.as_of)),earliestLookback:iso(first),
    savedCosts:snapshots.filter(o=>o.scope.feeBps!=null||o.instruments.some(i=>i.study_costs!=null)).length,
    filterSnapshots:terms.length,filterSpan:range(terms),
    drills:drills.length,drillCutoffs:range(drills.map(d=>d.cutoff)),
    checkedInputsAndOutputs:keys.length,historyDigest:proofHash(keys.sort()),
    withdrawnContentRead:false,restrictedRowsExcluded:receipts.filter(r=>r.recallSuppressed).length};
}

if(import.meta.main){
  const file=process.env.OMB_L4_AUDIT_DB!;
  const source=auditSource(file),b=binding(file,source);
  const book=inventory(source);
  assertRanges(reserve,calibration,windows);
  const counts=read(path("coverage.json"));
  check(timestamp(counts.before)===horizon,"coverage bound");
  const lock={
    registered:new Date().toISOString(),base:git("rev-parse","HEAD"),route:b.route,
    coverage:sha(readFileSync(path("coverage.json"))),book,
    instrument:"CRYPTO/binance/PERPETUAL/BTCUSDT",clock:"UTC",friction:calibration.map(iso),
    historicalReserve:reserve.map(iso),reserveRule:"Never read values or outcomes here. Before 2026-12-15 source lookback. Archived latency differs. No later knowledge.",
    knownExclusions:["All original and withdrawn drill windows, mandate inputs and evaluations",
      "Both P3 round-1 windows including settlement","All 2026-12-30 and 31 cases"],
    development:windows.map(w=>({...w,start:iso(w.start),close:iso(w.close),steps:w.steps.map(iso),end:iso(w.end)})),
    order:plan.map(x=>({...x,at:iso(x.at)})),
    design:"Development diagnostic only. Include all attempts and misses. Three consecutive independent-arm decisions. Compare D0 current restricted or eligible context, D1 only eligibility set to hypothetical true, D2 eligibility plus advance plan and review. The current model and selected methods are fixed, candidate answers and future data are never supplied.",
    stopping:"End after the fixed 12 episodes. No substitutions, no optimization on the reserve. Stop on disclosure, off-route, tool access or business mutation. Diagnose loss, never promote.",
    outcomes:"Report raw matched choices, advance commitments, wait causes, terms met or moved, observed opportunity and adverse excursion, incomplete evidence, retries and costs. No trade counts as goals. No actual execution or PnL."
  };
  writeFileSync(path("partition.json"),JSON.stringify(lock,null,2)+"\n",{flag:"wx",flush:true});
  console.log(lock.registered,sha(readFileSync(path("partition.json"))),book);
}
