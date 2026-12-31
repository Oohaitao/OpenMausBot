// Timestamp-only coverage of the actual objective. Do not read future-market observations here.
import {writeFileSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import type {Observation} from "../../../shared/agency.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {requireProof as check} from "../p3/native.ts";
import {original} from "./context.ts";
import {actualGoal} from "./goal.ts";
import {windows,timestamp,horizon,path,read} from "./partition.ts";
import {digestFile} from "./run.ts";
const first=timestamp("2027-01-01T00:00Z");
export const grid=[0,4,8].map((h,i)=>{
  const start=first+h*3600,end=start+(i===2?5:4)*3600-60;
  return {i,start,end,exit:end-540,cuts:[75,120,165].map(m=>start+60*m+60)};
});
const used=read(path("../p3/round-1.json")).windows;
export const earlier=[[windows.at(-3)!.end,used[0].start],[used[1].reviewCutoff,timestamp("2026-12-30T00:00Z")]];
export function checkGrid(items:typeof grid){
  check(items.length===3&&items.every((r,i)=>r.i===i&&r.start===first+i*14400&&
    r.end===r.start+(i===2?17940:14340)&&r.exit===r.end-540&&r.start>=first&&
    (!i||items[i-1].end<r.start)&&Math.floor(r.end/28800)===Math.floor(r.start/28800)&&
    same(r.cuts,[4560,7260,9960].map(x=>x+r.start))),"invalid forward blocks");
}
export function coverage(book:ReturnType<typeof original>["book"]){
  const from=actualGoal(book).at,series:{t:number[];at:number}[]=[];
  for(const w of book.m.work){
    if(!w.snapshot||w.at<from||w.at>=horizon*1000)continue;
    const o=book.source.original<Observation>(w.snapshot);
    for(const x of o.instruments){
      const t=x.data?.bars?.map(z=>z.t);
      if(x.product.id==="CRYPTO/binance/PERPETUAL/BTCUSDT"&&t?.length)series.push({t,at:o.as_of});
    }
  }
  const times=[...new Set(series.flatMap(x=>x.t))].sort((a,b)=>a-b);
  return {btcInputs:series.length,until:horizon,goalFrom:from,hash:proofHash(series),
    ranges:earlier.map(([start,end])=>{
      const r=times.filter(x=>x>=start&&x<end);
      return {start,end,n:r.length,first:r[0],last:r.at(-1),
        gapSeconds:Math.max(...r.slice(1).map((t,i)=>t-r[i])),
        spanning:series.filter(x=>Math.min(...x.t)<=start&&x.at>=end).length};
    })};
}
export function roster(){
  checkGrid(grid);
  const {book}=original(),exposure=coverage(book);
  check(exposure.ranges.every(r=>r.spanning>0&&r.gapSeconds<=900&&r.first-r.start<900&&
        r.end-r.last!<=900),"recheck historical availability");
  return {row:"P3.5-06",objective:actualGoal(book).hash,thresholds:digestFile(path("promotion.json")),
    exclusion:exposure,grid,utc:grid.map(x=>[x.start,...x.cuts,x.exit,x.end].map(t=>new Date(t*1000).toISOString())),
    use:"Unseen BTCUSDT perpetual UTC blocks after all previously disclosed observation dates. One contiguous sequence. Full original goal already established. Use only if the previous paired gate fails. Scheduled openings are not signals. Include every block, all lookbacks and outcomes; no replacement. Separate registration required before any experimental price, decision or outcome is read."};
}
if(import.meta.main){
  const s=roster();
  check(process.argv[2]==="--freeze"&&Date.now()<first*1000,"only before the first observation");
  writeFileSync(path("prospect-calendar.json"),JSON.stringify({frozen:new Date().toISOString(),...s},null,2)+"\n",
    {flag:"wx",flush:true});
}
