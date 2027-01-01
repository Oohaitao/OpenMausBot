/** Declarative closed-bar event studies for program and skill. No script evaluation or orders. */
import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {z} from "zod";
import type {Bar,Observation,SkillInput} from "../../shared/agency.ts";
import {encoded,programDataset} from "./program-evidence.ts";

export const pairedPrefix="paired/1 ";
const price=["changeBps","rangeBps","closeLocation","fromHighBps","fromLowBps"] as const;
const flow=["deltaShare","buyShare","delta","buy","sell"] as const;
const test=z.strictObject({feature:z.enum([...price,...flow,"volume","volumeRatio"]),
  bars:z.number().int().positive().max(2000),lag:z.number().int().nonnegative().max(2000),
  op:z.enum(["gte","lte","gt","lt"]),value:z.number().finite()});
const rules=z.strictObject({horizon:z.number().int().positive().max(2000),long:z.array(test).max(12),short:z.array(test).max(12)});
type Test=z.infer<typeof test>;
export const pairedFields=["o","h","l","c","v","taker_buy_volume","taker_sell_volume","flow_available_at"].map(k=>"bars."+k);
export const pairedHelp="For paired closed OHLCV and taker research without Python, code may be 'paired/1 ' followed by JSON {horizon,long,short}. horizon is a positive bar count. Each side is [] (off) or a conjunction of {feature,bars,lag,op,value}, up to 12 tests including price and flow. bars>0 and lag>=0 count bars ending at signal minus lag. op gte/lte/gt/lt. Price: changeBps, rangeBps, closeLocation (0 to 1), fromHighBps, fromLowBps. Flow: deltaShare (delta/volume), buyShare, delta, buy, sell. Also volume, volumeRatio (to preceding equal window). Use single fixed inputs with requiredFields "+pairedFields.join(", ")+". Nonoverlapping next-open signal study only.";

export function pairedDefinition(code:string){
  if(!code.startsWith(pairedPrefix) || code.length>30000)throw Error("EXPECTED_PAIRED_DEFINITION");
  const spec=rules.parse(JSON.parse(code.slice(pairedPrefix.length)));
  if(!(spec.long.length+spec.short.length))throw Error("MISSING_DIRECTION");
  for(const side of [spec.long,spec.short]){
    if(side.length && !(side.some(t=>price.some(x=>x===t.feature)) && side.some(t=>flow.some(x=>x===t.feature))))
      throw Error("NEED_PRICE_AND_FLOW");
  }
  return spec;
}
export function pairedSignal(long:boolean|null,short:boolean|null){
  return long==null || short==null?"insufficient":long && short?"conflict":long?"long":short?"short":"none";
}

function measure(rows:Bar[],i:number,t:Test){
  const end=i+1-t.lag,begin=end-t.bars;
  if(begin<0 || t.feature==="volumeRatio" && begin<t.bars)return null;
  const first=rows[begin],last=rows[end-1];
  let peak=first.h,trough=first.l,buy=0,sell=0,v=0,prior=0;
  for(let k=begin;k<end;k++){
    const r=rows[k];
    peak=Math.max(peak,r.h);trough=Math.min(trough,r.l);
    v+=r.v;buy+=r.taker_buy_volume!;sell+=r.taker_sell_volume!;
    if(t.feature==="volumeRatio")prior+=rows[k-t.bars].v;
  }
  switch(t.feature){
    case "changeBps":return (last.c-first.o)*10000/first.o;
    case "rangeBps":return (peak-trough)*10000/first.o;
    case "closeLocation":return peak===trough?null:(last.c-trough)/(peak-trough);
    case "fromHighBps":return (last.c-peak)*10000/peak;
    case "fromLowBps":return (last.c-trough)*10000/trough;
    case "deltaShare":return v?(buy-sell)/v:null;
    case "buyShare":return v?buy/v:null;
    case "delta":return buy-sell;
    case "buy":return buy;
    case "sell":return sell;
    case "volume":return v;
    case "volumeRatio":return prior?v/prior:null;
  }
}

const matches=(tests:Test[],values:(number|null)[])=>values.includes(null)?null:
  !!tests.length && tests.every((t,i)=>{
    const v=values[i]!;
    return t.op==="gte"?v>=t.value:t.op==="lte"?v<=t.value:t.op==="lt"?v<t.value:v>t.value;
  });
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
export const runtime={engine:"paired/1",version:1};
export function pairedProgram(obs:Observation,code:string,question:string,inputs?:SkillInput,product?:string,
                              expected?:Record<string,unknown>){
  const spec=pairedDefinition(code);
  if(!inputs || inputs.inputMode!=="single" || inputs.intervalMode!=="fixed" ||
      !isDeepStrictEqual(inputs.requiredFields.toSorted(),pairedFields.toSorted()))
    throw Error("BAD_PAIRED_INPUTS");
  const source=programDataset(obs,inputs,product);
  const item=obs.instruments.find(i=>i.product.id===source.products[0])!;
  const rows=item.data.bars!;
  const period=obs.scope.interval;
  if(!Number.isSafeInteger(period) || period<=0 || item.gaps || rows.length>2000 || !rows.length ||
    rows.some((r,i)=>!Number.isSafeInteger(r.t) || r.close_at!==r.t+period || r.t%period!==0 ||
      (i>0 && rows[i-1].close_at!==r.t) || !(r.close_at<=r.available_at && r.available_at<=obs.as_of &&
      r.close_at<=r.flow_available_at! && r.flow_available_at!<=obs.as_of) ||
      ![r.o,r.h,r.l,r.c,r.v,r.taker_buy_volume,r.taker_sell_volume].every(Number.isFinite) ||
      !(r.l>0 && r.h>=Math.max(r.o,r.c) && r.l<=Math.min(r.o,r.c) &&
        Math.min(r.v,r.taker_buy_volume!,r.taker_sell_volume!)>=0) ||
      Math.abs((r.taker_buy_volume!+r.taker_sell_volume!)-r.v)>Math.max(1e-8,r.v*8*Number.EPSILON)))
    throw Error("INCOMPLETE_CLOSED_PAIRS");
  const units=item.units as Record<string,string>;
  const signature={schema:"paired/1",product:item.product.id,interval:period,fields:pairedFields,
    time:units.time,price:units.price,volume:units.volume};
  if(expected && !isDeepStrictEqual(signature,expected))throw Error("SKILL_INCOMPATIBLE_INPUT");
  const {feeBps,slippageBps}=obs.scope;
  const cost=feeBps!=null && slippageBps!=null && [feeBps,slippageBps].every(n=>Number.isFinite(n)&&n>=0);
  const all=[...spec.long,...spec.short];
  const signals=rows.map((bar,i)=>{
    const values=all.map(t=>measure(rows,i,t));
    const side=pairedSignal(matches(spec.long,values.slice(0,spec.long.length)),matches(spec.short,values.slice(spec.long.length)));
    return {at:bar.close_at,side,values};
  });
  let busy=-1,pending=0,overlap=0,skippedLate=0;
  const examples:{at:number;side:string;entryAt:number;exitAt:number;grossBps:number;netBps:number|null}[]=[];
  const round=(x:number)=>Number(x.toFixed(8));
  const ready=rows.map(r=>Math.max(r.available_at,r.flow_available_at!));
  for(const [i,s] of signals.entries()){
    if(!["long","short"].includes(s.side))continue;
    // Never use a later receipt to attribute a signal to an earlier cutoff.
    if(ready.slice(0,i+1).some(at=>at>s.at)){skippedLate++;continue;}
    if(i<busy){overlap++;continue;}
    const a=i+1,b=a+spec.horizon;
    if(b>=rows.length){pending++;continue;}
    const direction=s.side==="long"?1:-1;
    const change=rows[b].o/rows[a].o;
    const entry=1+direction*(slippageBps??0)/10000,exit=change*(1-direction*(slippageBps??0)/10000);
    const net=cost?round(direction*(exit-entry)*10000-(entry+exit)*feeBps):null;
    examples.push({at:s.at,side:s.side,entryAt:rows[a].t,exitAt:rows[b].t,
      grossBps:round(direction*(change-1)*10000),netBps:net});
    busy=b;
  }
  const latest=signals.at(-1)!;
  const result={scope:"Non-overlapping closed-minute signal study only. No size, orders, fills or realized P&L.",
    start:rows[0].t,end:latest.at,count:rows.length,horizon:spec.horizon,period,feeBps:feeBps??null,
    slippageBps:slippageBps??null,overlap,pending,skippedLate,latest,
    events:examples.length,positive:cost?examples.filter(x=>x.netBps!>0).length:null,
    meanNetBps:cost && examples.length?round(examples.reduce((x,y)=>x+y.netBps!,0)/examples.length):null,
    examples:examples.slice(-32),history:sha(JSON.stringify(examples))};
  const code_hash=sha(code),dataset_hash=source.digest,result_hash=encoded(result);
  return {version:"program/1",status:"COMPLETED",input:obs.id,as_of:obs.as_of,question,code_hash,dataset_hash,
    run_id:sha(JSON.stringify([code_hash,dataset_hash,result_hash,question])),runtime,signature,products:source.products,
    result,result_hash,nonfinite_values:0,independent_validation:false,realized_profit:null,orders_sent:0,orders_authorized:false};
}

export type ProgramRequest={code:string;question:string;product?:string;inputs?:SkillInput;expected?:Record<string,unknown>};
export function runPairedProgram(obs:Observation,request:ProgramRequest){
  const {code,question,product,inputs,expected}=request;
  return pairedProgram(obs,code,question,inputs,product,expected);
}
