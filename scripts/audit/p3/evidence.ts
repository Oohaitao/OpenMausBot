import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import type { Bar, Observation } from "../../../shared/agency.ts";
import { volumeEvidence, visibleBars } from "../../../server/agency/bar-evidence.ts";
import { digest } from "../../../server/agency/mandate-db.ts";
import { frozenSample } from "../../../server/agency/method-proof.ts";
import { methodSources } from "../../../server/agency/research-proof.ts";
import { programEvidence } from "../../../server/agency/program-evidence.ts";
import { confirmedFact, recordedInvestment } from "../../../server/testing/investment-experience.ts";
import { requireProof } from "./native.ts";

type Book=ReturnType<typeof recordedInvestment>;
export type Slice={digest:string;minutes:number;bars:Bar[]};
export const codeHash="a439d09920883e181ddd38c51f207b541ccf11c3b51b4aba0a779ac996ea496a";
export const revisionHash="595d844057833173b1a4f095b860d1b82c2da29fb50ff74ad4b4086cfe3f42e2";
export const calibration=Date.parse("2026-12-28T09:30Z")/1000;

export function checkSlice(slice:Slice,start:number,end:number,cutoff:number,width:number){
  const {bars}=slice;
  requireProof(bars.length*width===end-start && slice.minutes*60===end-start &&
    equal(visibleBars(bars,cutoff),bars) && bars.every((x,i)=>x.source==="binance" && x.quote_unit==="USDT" &&
      x.t===start+i*width && x.close_at===x.t+width && x.v>0 && x.flow_available_at!=null &&
      Number.isFinite(x.taker_buy_ratio) && Math.abs(x.taker_buy_volume!/x.v-x.taker_buy_ratio!)<1e-10),
    "invalid point-in-time window");
}
export function market(start:number,end:number,cutoff:number,width:number):Slice{
  const raw=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",join(import.meta.dirname,"market.py"),
    ...[start,end,cutoff,width].map(String)],{env:{PATH:"/usr/local/bin:/usr/bin:/bin",PYTHONPATH:join(process.cwd(),"quant")},
    encoding:"utf8",timeout:40000,stdio:["ignore","pipe","pipe"]});
  const slice=JSON.parse(raw) as Slice;
  checkSlice(slice,start,end,cutoff,width);
  return slice;
}

// Safe implementation of the author's frozen numerical procedure, never eval stored code.
export function rolling(bars:Bar[],cutoff:number,width:number){
  requireProof(bars.length===30,"incomplete lookback");
  const rows=bars.slice(-10).map(b=>{
    const basis=volumeEvidence(bars,width,b.close_at,cutoff);
    requireProof(basis?.meanRatio!=null && b.taker_buy_ratio!=null && b.flow_available_at!<=cutoff,"unverified calculation");
    return [b.close_at,b.available_at,b.h,b.l,b.c,Number(basis.meanRatio.toFixed(4)),Number(b.taker_buy_ratio.toFixed(4))];
  });
  return {rows,next:bars.slice(-20).reduce((s,b)=>s+b.v,0)/20};
}

export function method(book:Book,cutoff:number){
  const {m,ledger,source}=book,d=book.decision(396);
  const job=m.work.find(j=>j.parent===d.work.id && j.stage==="program");
  requireProof(job?.artifact && typeof job.inputs?.code==="string" && digest(job.inputs.code)===codeHash &&
    !d.view.withdrawn && !d.view.corrections?.some(c=>c.effect!=="same"),"unavailable source program");
  const proof=frozenSample(ledger,m,job.id);
  requireProof(proof && proof.row.status==="frozen" && proof.row.at<cutoff*1000 && proof.sample.view===d.view.id &&
    proof.sample.stance==="adopt" && proof.sample.criterion==="recomputable_output_only_v1" &&
    methodSources(m,proof.row,source.original).eligible && equal(programEvidence(m,proof.row,source.original),
      {bound:true,dataset:true,output:true}),"invalid source program");
  const obs=source.original<Observation>(d.work.snapshot!);
  const computed=rolling(obs.instruments[0].data.bars!.slice(-30),obs.as_of,900);
  const saved=source.original<{result:typeof computed}>(job.artifact).result;
  requireProof(equal(saved.rows,computed.rows) && Math.abs(saved.next-computed.next)<1e-8,"non-reproducible method");
  return codeHash;
}

// Only the previously confirmed revision is allowed across the model boundary.
export async function experience(book:Book,cutoff:number){
  const {m,index,bot,personal}=book;
  const rev=index.find(x=>x.kind==="revision" && x.source.startsWith("work/"+m.views[330].work+"/view/"));
  requireProof(rev && rev.confirmedAt && rev.confirmedAt<=cutoff*1000 && !rev.withdrawn &&
    !rev.retiredBy && rev.hash===revisionHash,"invalid revision");
  const query=book.decision(336).work.recall!.calls![0].query;
  const memory=await personal.read(bot,1200,{cutoff:cutoff*1000,query,ambient:true});
  const item=memory.items.find(k=>k.ref===rev.ref);
  requireProof(item && item.confirmedAt===rev.confirmedAt && item.source===rev.source &&
    item.version===rev.hash && digest(item.text)===rev.hash && item.support?.kind==="counterexample",
    "missing or altered point-in-time memory");
  const lesson=item.text.split("\n").find(l=>l.startsWith("Revised view: "));
  requireProof(lesson,"missing prior revision");
  return lesson;
}

export async function calibrate(file:string){
  const book=recordedInvestment(file),end=calibration;
  const entry=book.index.find(e=>e.hash===revisionHash);
  requireProof(entry && digest((await confirmedFact(entry)).text)===revisionHash,"unconfirmed fact receipt");
  const obs=book.source.original<Observation>(book.m.views[395].snapshot!);
  const slice=market(end-30*900,end,obs.as_of,900);
  const old=obs.instruments[0].data.bars!.slice(-30);
  for(const [i,b] of slice.bars.entries()){
    for(const key of ["close_at","available_at","flow_available_at","o","h","l","c","v","taker_buy_ratio"] as const)
      requireProof(Math.abs(b[key]!-old[i][key]!)<1e-8,"calibration mismatch "+key);
  }
  method(book,end+3600);
  await experience(book,end+3600);
  return {minutes:slice.minutes,source:slice.digest,program:codeHash,revision:revisionHash};
}
