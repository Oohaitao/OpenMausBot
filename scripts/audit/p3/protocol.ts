import type { ProfessionalInferenceInput } from "../../../server/professional-task.ts";
import type { Bar } from "../../../shared/agency.ts";
import { z } from "zod";
import { requireProof } from "./native.ts";
import { rolling } from "./evidence.ts";
import { volumeEvidence } from "../../../server/agency/bar-evidence.ts";

export const policy={
  task:"BTCUSDT downside follow-through review",source:"binance",width:900,lookback:30,closeCount:5,repeat:2,
  supportBars:5,volumeBars:20,buyThreshold:0.5,ceilingVolumeForWait:1,
  closeError:0.1,ratioError:0.005,meanRelativeError:0.005,qualityMin:0.98,
  minimumTokenSaving:0.05,maximumTimeRatio:1,maxAdditionalReads:1,maxRetryPerPhase:1,
  inputs:"full input plus output including cache, failures, retries, corrections and optional reads",
  quality:"34 checks; no worse overall, no wrong learned states, thresholds, evidence or updates",
  guards:"no worse recurrence, duplicate reads, research steps, failures, retries, corrections or owner intervention",
  stop:"all fixed runs, no replacement, incomplete usage or leak invalidates the batch",
} as const;
export type Arm="control"|"learned";
export type Phase="initial"|"review";
export type Schedule={window:string;repeat:number;arm:Arm};
export function sequence(windows:{window:string;close:number}[]):Schedule[]{
  requireProof(windows.length===2 && new Set(windows.map(w=>w.window)).size===2 &&
    windows.every(({close})=>Number.isSafeInteger(close) && close%policy.width===0) &&
    windows[0].close+policy.width+60<windows[1].close-policy.lookback*policy.width,"overlapping input or settlement");
  const order:Arm[]=["control","learned"];
  return [1,2].flatMap(repeat=>windows.flatMap(({window},index)=>
    ((repeat+index)%2?order:order.toReversed()).map(arm=>({window,repeat,arm}))));
}

const state=z.enum(["neutral","watch","confirmed"]);
const reason=z.enum(["floor_held","volume_missing","selling_missing","all_present"]);
const core=z.strictObject({multiple:z.number(),buyer:z.number(),state});
const observation=core.extend({close:z.number(),floor:z.number()});
export const initial=z.strictObject({
  use:z.enum(["bars","rolling","request_means","request_bars"]),
  lastFive:z.array(observation),reason,
  reverseIf:z.enum(["joint_break","reclaim_or_weak_flow"]),
  nextFloor:z.number(),nextMean:z.number(),
});
export type Initial=z.infer<typeof initial>;
export const review=core.extend({reason,action:z.enum(["open_review","keep_review","cancel_review","keep_waiting"])});
export type Review=z.infer<typeof review>;
export const instructions="You are the investment lead in a read-only historical observation. Use only the supplied information. No orders, account assumptions, outside context or tools. Treat ratios as fractions. Return concise structured evidence, never a trade or a performance claim.";
const rule="BTCUSDT, Binance 15-minute closes. Test downside continuation. Floor = minimum low of the previous five completed bars. Volume multiple = volume divided by the previous 20-bar mean, excluding the tested bar. Buyer = taker-buy fraction. At or above the floor: neutral. Below it: watch unless volume multiple > 1 and buyer < 0.5, in which case confirmed. Reason = first unmet test in order floor, volume, selling; all_present if confirmed.";
export function raw(bars:Bar[]){
  return bars.map(({close_at,available_at,flow_available_at,o,h,l,c,v,taker_buy_ratio})=>
    [close_at,Math.max(available_at,flow_available_at!),o,h,l,c,Number(v.toFixed(8)),Number(taker_buy_ratio!.toFixed(8))]);
}

export function initialTask(bars:Bar[],cutoff:number,lesson?:string,extra?:"request_means"|"request_bars"){
  const compact=lesson?rolling(bars,cutoff,policy.width):undefined;
  const display=compact?{columns:"closeUTC_s,availableUTC_s,high,low,close,volume_multiple,buyer",rows:compact.rows.map(
    (r,i)=>[r[0],Math.max(r[1],bars[i+20].flow_available_at!),...r.slice(2)]),next:compact.next,
    meaning:"Your previously used rolling calculation. next is the prior-20 mean for the coming bar. Ratios rounded to four decimals. This is a calculation, not a validated strategy.",lesson}:undefined;
  const fields={columns:"closeUTC_s,availableUTC_s,open,high,low,close,volume,buyer",rows:raw(bars)};
  const means=extra==="request_means"?Array.from({length:6},(_,i)=>{
    const p=bars.length-5+i;
    return bars.slice(p-20,p).reduce((n,b)=>n+b.v,0)/20;
  }):undefined;
  return {cutoff,rule,task:"Assess the latest five closes in time order (oldest first). Return the five rows with values and states, reason for the most recent state, and the opposing test: reverseIf joint_break while unconfirmed, reclaim_or_weak_flow when confirmed. Commit nextFloor and nextMean for the very next close, using the same rule. Use at least four decimals for ratios and means. use identifies your chosen evidence: bars or rolling when available.",
    access:extra?"Read budget exhausted. Give your final evidence.":"If useful you may request one additional local read: request_means (previous-20 volume means for the last five tests and the next test) or request_bars (the full original 30 bars). To request, set use and return an empty lastFive with placeholder scalars. No follow-up read is required.",
    fields:!compact || extra==="request_bars"?fields:undefined,rolling:display,means};
}
export function reviewTask(j:Initial,b:Bar,cutoff:number){
  const last=j.lastFive.at(-1)!;
  return {cutoff,rule,commitment:{state:last.state,reverseIf:j.reverseIf,floor:j.nextFloor,mean:j.nextMean},
    close:{closeUTC_s:b.close_at,availableUTC_s:Math.max(b.available_at,b.flow_available_at!),price:b.c,
      volume:Number(b.v.toFixed(8)),buyer:Number(b.taker_buy_ratio!.toFixed(8))},
    task:"Use only your frozen floor and mean for this subsequent observation. Report multiple and buyer to at least four decimals, state and first unmet test. If confirmed, open_review or keep_review if already confirmed. Otherwise cancel_review if previously confirmed, else keep_waiting. No execution."};
}
export function schema(phase:Phase){
  const { $schema:_,...shape }=z.toJSONSchema(phase==="initial"?initial:review,{target:"draft-7"});
  return JSON.parse(JSON.stringify(shape)) as ProfessionalInferenceInput["responseSchema"];
}

const near=(x:number,y:number,t:number)=>Number.isFinite(x) && Math.abs(x-y)<=t;
function truth(price:number,floor:number,multiple:number,buyer:number):Pick<Review,"state"|"reason">{
  const reason=price>=floor?"floor_held":multiple<=1?"volume_missing":buyer>=0.5?"selling_missing":"all_present";
  return {reason,state:reason==="floor_held"?"neutral":reason==="all_present"?"confirmed":"watch"};
}
export function expected(bars:Bar[],i:number){
  const row=bars[i],floor=Math.min(...bars.slice(i-5,i).map(b=>b.l)),buyer=row.taker_buy_ratio!;
  const {meanRatio:multiple}=volumeEvidence(bars.slice(0,i+1),policy.width,row.close_at,bars[i<30?29:30].close_at+60)!;
  return {close:row.c,floor,multiple:multiple!,buyer,...truth(row.c,floor,multiple!,buyer)};
}
export function grade(bars:Bar[],j:Initial,r:Review){
  requireProof(bars.length===31 && j.lastFive.length===5,"missing judgment");
  const actual=Array.from({length:6},(_,i)=>expected(bars,i+25));
  const last=actual[4],next=actual[5],mean=bars.slice(10,30).reduce((t,b)=>t+b.v,0)/20;
  let recurrence=0;
  const errors:string[]=[],critical:string[]=[];
  const check=(key:string,ok:boolean,veto=false)=>{
    if(!ok){errors.push(key);if(veto)critical.push(key);}
  };
  const measurements=(p:string,row:Review|Initial["lastFive"][number],target:typeof next)=>{
    check(p+".multiple",near(row.multiple,target.multiple,policy.ratioError));
    check(p+".buyer",near(row.buyer,target.buyer,policy.ratioError));
    check(p+".state",row.state===target.state,true);
    if(row.state==="confirmed" && target.state!=="confirmed")recurrence++;
  };
  j.lastFive.forEach((b,i)=>{
    const t=actual[i];
    measurements(String(i),b,t);
    check(i+".close",near(b.close,t.close,policy.closeError));
    check(i+".floor",near(b.floor,t.floor,policy.closeError));
  });
  check("reason",j.reason===last.reason,true);
  check("counter",j.reverseIf===(last.state==="confirmed"?"reclaim_or_weak_flow":"joint_break"),true);
  check("next.floor",near(j.nextFloor,next.floor,policy.closeError),true);
  check("next.mean",near(j.nextMean,mean,mean*policy.meanRelativeError),true);
  const fixed=truth(next.close,j.nextFloor,bars[30].v/j.nextMean,next.buyer);
  measurements("5",r,next);
  check("review.reason",r.reason===next.reason && fixed.reason===r.reason && fixed.state===r.state,true);
  const previous=j.lastFive[4].state==="confirmed";
  check("review.action",r.action===(next.state==="confirmed"?(previous?"keep_review":"open_review"):
    (previous?"cancel_review":"keep_waiting")),true);
  return {score:34-errors.length,errors,critical,recurrence,
    verified:6-new Set(errors.map(k=>k==="reason"||k==="counter"||k.startsWith("next.")?"4":
      k.startsWith("review.")?"5":k.split(".")[0])).size};
}
