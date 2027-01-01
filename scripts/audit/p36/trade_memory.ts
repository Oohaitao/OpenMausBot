/** Build the lead's versioned replay requests. No inference or account write path here. */
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {direct,review} from "./formation.ts";
import {type Lesson,tradingPacket} from "./learning_protocol.ts";
import {facts,stagePacket,referenceGuide,finalGuide} from "./paired_decision.ts";
import {comparisonGuide} from "./paired_review.ts";
import {ensure,prepare,repo,root,type Setup,type Options} from "./site.ts";

export type Step={id:string;at:number;text:string;receipt:string};
type Event={type:string;at:number};
type Trade={side:"short"|"long";openedAt:string;closedAt:string;reason:string;netPct:string;
  feePct:string;outcome:"loss"|"profit"|"flat"};
type State={id:string|null;n:number;rules:object;replay:{mode:string;at:string;closedTrades:Trade[]};
  summary:{at:number;active:boolean;proof:string;events:Event[];decisions:number}};
type RecordAtClose={cutoff:number;proof:string;events:Event[];closedTrades:Trade[]};
type TradePhase={kind:"formation";correction?:object}|{kind:"reference"}|
  {kind:"final";reference:object;amendment?:Lesson;correction?:object};
type ReviewPhase={kind:"review";record:RecordAtClose;correction?:object}|
  {kind:"comparison";original:RecordAtClose;revised:RecordAtClose;analysis:object;amendment:Lesson;correction?:object};

export const memoryGuide="\nUse closedTrades as the authoritative chronological record of completed trades for each path in this window only. Each side is the opening direction. netPct is the signed contribution to initial virtual equity after all fills and fees. feePct uses the same denominator and is already deducted. A stop can lock in a profit. Pending orders and open positions are separate. Check prior-trade statements against these facts, including any claims in the reference.";

export function memoryPoint(index:number,chain:Step[],stage:"trade"|"review"="trade"){
  return JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",[join(root,"trade_memory.py")],
    {cwd:repo,env:{...process.env,PYTHONDONTWRITEBYTECODE:"1",PYTHONPATH:"quant"},timeout:30000,
      input:JSON.stringify({index,chain,stage}),encoding:"utf8",stdio:["pipe","pipe","pipe"]}));
}

export function verifyFacts(trades:Trade[],events:Event[],start:number,cutoff:number){
  const entries=events.filter(e=>e.type==="entered"),exits=events.filter(e=>e.type==="exited");
  ensure(Array.isArray(trades) && exits.length===trades.length && entries.length>=exits.length &&
    entries.length<=exits.length+1 && events.every(e=>e.at>=start+3600 && e.at<=cutoff),"Missing or future facts");
  let last=start+3600;
  for(const [i,t] of trades.entries()){
    const open=Date.parse(t.openedAt)/1000,close=Date.parse(t.closedAt)/1000;
    ensure(same(Object.keys(t).sort(),["closedAt","feePct","netPct","openedAt","outcome","reason","side"]) &&
      ["long","short"].includes(t.side) && ["exit","time","stop","take","gap_stop","gap_take"].includes(t.reason) &&
      open===entries[i].at && close===exits[i].at && last<=open && open<=close && close<=cutoff &&
      /^-?\d+(\.\d+)?$/.test(t.netPct) && /^\d+(\.\d+)?$/.test(t.feePct) && Number(t.feePct)>0 &&
      t.outcome===(Number(t.netPct)>0?"profit":Number(t.netPct)<0?"loss":"flat"),"Invalid closed trade");
    last=close;
  }
}

export function tradeInput(s:Setup,p:State,phase:TradePhase){
  const {market}=s.frame;
  ensure(s.learning && p.id && p.n===s.n && p.summary.at===market.asOf &&
    Date.parse(p.replay.at)===market.asOf*1000,"Wrong trading cutoff");
  verifyFacts(p.replay.closedTrades,p.summary.events,market.start,market.asOf);
  const input=tradingPacket(p.replay,p.rules,phase.kind==="reference"?undefined:phase.correction);
  if(phase.kind==="formation")return {guide:direct+memoryGuide,packet:input};
  const stripped=facts(input);
  if(phase.kind==="reference")return {guide:referenceGuide+memoryGuide,packet:stagePacket(stripped)};
  ensure(phase.kind==="final" && phase.reference,"Missing same-cutoff reference");
  return {guide:finalGuide+memoryGuide,packet:{...stripped,amendment:phase.amendment,reference:phase.reference}};
}

export function reviewInput(s:Setup,phase:ReviewPhase){
  ensure(s.learning && s.n===240 && s.frame.market.asOf===s.frame.end,"Premature review");
  for(const record of phase.kind==="review"?[phase.record]:[phase.original,phase.revised]){
    ensure(record.cutoff===s.frame.end && record.events.filter(e=>e.type==="entered").length===
      record.closedTrades.length,"Unsettled review");
    verifyFacts(record.closedTrades,record.events,s.frame.market.start,s.frame.end);
  }
  if(phase.kind==="review")return {guide:review+memoryGuide,
    packet:{stage:"development_review",record:phase.record,correction:phase.correction}};
  const {kind,...data}=phase;
  return {guide:comparisonGuide+memoryGuide,packet:{stage:"development_validation_review",...data}};
}

export function memoryRequest(s:Setup,q:ReturnType<typeof tradeInput>|ReturnType<typeof reviewInput>,
  output:number,previous?:Options["previous"]){
  const first=prepare(s,{...q,output});
  if(!previous)return first;
  ensure(previous.length>2 && same(previous.slice(0,2),first.messages),"Tool continuation changed its question");
  return prepare(s,{...q,output,previous});
}
