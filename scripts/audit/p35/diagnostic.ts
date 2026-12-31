// Read-only summaries of the locked development protocol. A choice is never a fill.
import type {Frame} from "./context.ts";
import {diagnostics,reached,type Answer,type Plan} from "./decision.ts";
import {requireProof as check} from "../p3/native.ts";

export const round=(n:number)=>Number(n.toFixed(6));
const bps=(end:number,base:number)=>10000*(end-base)/base;
type Gate=Answer["next"];
const price=(n:Gate)=>n.test==="above"||n.test==="below";

export const classifyRegime=(trailing:number)=>trailing>36?"up":trailing< -36?"down":"range";
export function impulse(c:number,h:number,l:number,volumeRatio:number,buyer:number){
  return volumeRatio<=1?null:c>h&&buyer>.55?"up":c<l&&buyer<.45?"down":null;
}
export function conditions(f:Frame){
  const b=f.bars.at(-1)!,prior=f.bars.slice(-6,-1);
  const high=Math.max(...prior.map(x=>x.h)),low=Math.min(...prior.map(x=>x.l));
  const v=b.v*20/f.bars.slice(-21,-1).reduce((s,x)=>s+x.v,0),buy=b.taker_buy_ratio!;
  const momentum=bps(b.c,f.bars.at(-7)!.c);
  return {close:b.c,volumeMultiple:round(v),buyer:round(buy),priorHigh:high,priorLow:low,
    momentumBps:round(momentum),regime:classifyRegime(momentum),impulse:impulse(b.c,high,low,v,buy),
    derivativeSamples:f.metrics.filter(Boolean).length,bookSamples:f.book?.samples??0,
    visibleBy:f.cutoff,source:f.digest};
}
export function excursion(idea:Answer["idea"]|undefined,closes:number[]){
  check(closes.length===4&&closes.every(x=>x>0&&Number.isFinite(x)),"need initial and three review closes");
  if(!idea||idea==="none")return null;
  const signedBps=closes.slice(1).map(c=>round(bps(c,closes[0])*(idea==="long"?1:-1)));
  return {signedBps,favorable:Math.max(0,...signedBps),adverse:Math.min(0,...signedBps)};
}

export function movement(a:Gate,b?:Gate){
  if(!b)return null;
  if(!price(a)||!price(b))return "nonprice";
  if(a.test!==b.test)return "reversed";
  const delta=(b.price-a.price)*(a.test==="above"?1:-1);
  return delta>0?"farther":delta<0?"nearer":"same";
}
export function review(a:Gate,f:Frame,b?:Gate){
  const c=f.bars.at(-1)!.c;
  return {priceHit:price(a)?a.test==="above"?c>a.price:c<a.price:null,
    hit:a.test==="none"?null:reached(a,f),move:movement(a,b)};
}
type Choice={action:string;bias:string;validImmediate:boolean};
export function comparison(eligible:boolean,d0:Choice|null,d1:Choice|null){
  if(!d0||!d1)return null;
  return {actionDiffers:d0.action!==d1.action,biasDiffers:d0.bias!==d1.bias,
    permissionSupport:!eligible&&d0.action==="wait"&&d1.action==="propose"&&d1.validImmediate};
}

function distances(p:Answer["proposal"]){
  if(p.side==="none"||p.entry<=0)return null;
  const sign=p.side==="long"?1:-1;
  return {side:p.side,stopBps:round(-sign*bps(p.stop,p.entry)),targetBps:round(sign*bps(p.target,p.entry)),
    riskBps:p.riskBps};
}
function advance(p:Plan,c:number){
  // Keep the test instruction and relative geometry, never a persistent order, position or track.
  if(!["new","replace"].includes(p.instruction))return {instruction:p.instruction};
  return {instruction:p.instruction,trigger:p.trigger,triggerFromCloseBps:round(bps(p.price,c)),
    limitFromCloseBps:round(bps(p.entry,c)),minVolumeMultiple:p.minVolumeMultiple,
    minBuyer:p.minBuyer,maxBuyer:p.maxBuyer,lifeBars:p.lifeBars,terms:distances(p)};
}
export function summarizeChoice(a:Answer,eligible:boolean,f:Frame,after:Frame,next:Answer|undefined,
  setupIssue?:string){
  const errors=diagnostics(a,eligible);
  if(setupIssue)errors.push(setupIssue);
  const c=f.bars.at(-1)!.c;
  return {action:a.action,bias:a.bias,idea:a.idea,primary:a.primary,memory:a.memoryUse,
    validImmediate:a.action==="propose"&&errors.length===0,errors,
    proposal:a.action==="propose"?distances(a.proposal):null,
    setup:a.advance?advance(a.advance,c):null,
    gate:{...a.next},observed:review(a.next,after,next?.next),followingAction:next?.action??null};
}
export type Decision=ReturnType<typeof summarizeChoice>;
export const counts=(keys:readonly string[])=>Object.fromEntries([...new Set(keys)].sort().map(k=>[k,keys.filter(x=>x===k).length]));
export function reviews(rows:Decision[]){
  const prices=rows.filter(r=>r.observed.priceHit!=null);
  const hit=prices.filter(r=>r.observed.hit);
  const farther=prices.filter(r=>r.observed.move==="farther");
  return {observations:rows.length,priceGates:prices.length,priceOnly:prices.filter(r=>r.observed.priceHit).length,
    allGates:hit.length,allThenWait:hit.filter(r=>r.followingAction==="wait").length,
    allThenNoAnswer:hit.filter(r=>r.followingAction===null).length,
    nextBar:rows.filter(r=>r.gate.test==="next_bar").length,
    nextBarThenWait:rows.filter(r=>r.gate.test==="next_bar"&&r.followingAction==="wait").length,
    none:rows.filter(r=>r.gate.test==="none").length,fartherAfterHit:farther.filter(r=>r.observed.hit).length,
    fartherAfterMiss:farther.filter(r=>!r.observed.hit).length};
}
