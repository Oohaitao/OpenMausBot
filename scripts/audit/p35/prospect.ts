// No trading tools. Each lead response is a single hypothetical allocation decision.
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {z} from "zod";
import {requireProof as check} from "../p3/native.ts";
import type {memory} from "./context.ts";
import {type Version,armAllowed} from "./contest.ts";
import {path,read,timestamp} from "./partition.ts";
import {grid} from "./prospect-calendar.ts";

export const name="prospect-1",ablation=name+"-v1";
const calibration=read(path("prospect-lag.json"));
type Window=(typeof grid)[number];
type Facts={
  cut:number;activate:number;expiry:number;exit:number;
  three:number[][];fifteen:number[][];
  metrics:({t:number;available:number}|null)[];recentBook:number[][];
  quote:{observed:number;visible:number;bid:number;ask:number;depthBid:number;depthAsk:number};
  costAtCurrentDepth:number[];bucket:string;
};
type Frame={facts:Facts;prefix:string};
type Lessons=Awaited<ReturnType<typeof memory>>;
export function arms(study:string,i:number,step:number,waiting:Version[]):Version[]{
  check([name,ablation].includes(study)&&Number.isSafeInteger(i)&&!!grid[i]&&[0,1,2].includes(step),
    "outside the registered study");
  const first:Version[]=study===ablation?["V1"]:i%2?["V2","V0"]:["V0","V2"];
  return first.filter(a=>step===0||waiting.includes(a));
}
export function verifyFrame(frame:Frame,s:Window,step:number){
  const {facts:f,prefix}=frame,q=f.quote;
  const cut=s.cuts[step],end=cut-60;
  for(const [width,rows] of [[180,f.three],[900,f.fifteen]] as const){
    check(rows.length*width===end-s.start&&rows.every(([t,seen,o,h,l,c,v,buyer,multiple],i)=>
      t===s.start+(i+1)*width&&t<=seen&&seen<=cut&&l>0&&l<=Math.min(o,c)&&Math.max(o,c)<=h&&
      v>0&&buyer>=0&&buyer<=1&&(i<20?multiple===null:multiple>0)),"unavailable or malformed candles");
  }
  check(f.cut===cut&&f.activate===cut+120&&f.expiry===cut+2640&&f.exit===s.exit&&f.exit>f.expiry&&
    f.three.at(-1)![5]===f.fifteen.at(-1)![5]&&f.metrics.length===6&&
    f.metrics.every((x,i)=>!x||x.t>=Math.max(s.start,end-60-900*(5-i))&&x.t<end-900*(5-i)&&
      x.t<=x.available&&x.available<=cut)&&q.observed>=(end-60)*1000&&q.observed<end*1000&&
    q.visible>=q.observed&&q.visible<=cut*1000&&q.bid>0&&q.ask>q.bid&&q.depthBid>0&&q.depthAsk>0&&
    f.recentBook.length===16&&f.recentBook.every(([t,u,mid,b],i)=>t>=(end-960+60*i)*1000&&
      t<(end-900+60*i)*1000&&u>=t&&u<=cut*1000&&mid>0&&Math.abs(b)<=1)&&
    Math.abs(f.recentBook.at(-1)![2]-(q.ask+q.bid)/2)<1e-6&&/^[a-f0-9]{64}$/.test(prefix),
    "wrong cutoff, market or price");
}
export function loadFrame(study:string,i:number,step:number){
  const dev=study==="development";
  if(dev)check(i===0&&[0,1,2].includes(step),"development only");
  else arms(study,i,step,[]);
  const env={PATH:"/usr/local/bin:/usr/bin:/bin",PYTHONPATH:join(process.cwd(),"quant")+":"+path(".")};
  const f=JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",
    ["-B",path("prospect_read.py"),study,String(i),String(step)],{env,encoding:"utf8",timeout:40000})) as Frame;
  const start=timestamp("2026-12-30T19:00Z");
  verifyFrame(f,dev?{i:0,start,exit:start+216*60,end:start+225*60,cuts:[76,121,166].map(m=>start+m*60)}:grid[i],step);
  return f;
}
export const form=z.strictObject({
  choice:z.enum(["act","commit","wait","pass","uncertain"]),
  bias:z.enum(["long","short","neutral"]),
  reason:z.enum(["edge","confirmation","payoff","invalidation","no_edge","missing","timing"]),
  caseFor:z.string(),counter:z.string(),why:z.string(),
  watch:z.strictObject({field:z.enum(["mid","close3","buyer3","volume3","close15","buyer15"]),
    op:z.enum(["gt","lt"]),value:z.number()}).nullable(),
  ticket:z.strictObject({side:z.enum(["long","short"]),mode:z.enum([
    "now","above","below","confirmAbove","confirmBelow","range","calibrated"]),
    trigger:z.number(),limit:z.number(),stop:z.number(),take:z.number(),lots:z.number()}).nullable(),
});
export type Answer=z.infer<typeof form>;
type Ticket={side:"long"|"short";lots:number;price:number;limit:number;stop:number;take:number;
  direction:"now"|"above"|"below";life:number;source:"ask"|"bid"|"close"|"none"};
const mid=(f:Facts)=>(f.quote.ask+f.quote.bid)/2;
export function review(f:Frame,a:Answer){
  const w=a.watch,x=f.facts,p=x.three.at(-1)!,q=x.fifteen.at(-1)!;
  check(a.choice==="wait"&&w,"no earlier watch");
  const observed={mid:mid(x),close3:p[5],buyer3:p[7],volume3:p[8],close15:q[5],buyer15:q[7]}[w.field];
  check(Number.isFinite(observed),"unavailable review");
  return {answer:a,observed,met:w.op==="gt"?observed>w.value:observed<w.value};
}
function cell(step:number,side:string){
  const row=calibration.cells[step*2+Number(side==="short")];
  check(row?.step===step&&row.side===side&&row.tolerance===Math.ceil(row.early.headroom[2]+4),
    "wrong historical cohort");
  return row;
}
export function offers(f:Frame,step:number,usePast:boolean){
  const last=f.facts.three.slice(-5);
  return (usePast?["range","calibrated"]:["range"]).flatMap(mode=>
    (["long","short"] as const).map(side=>{
      const sign=side==="long"?1:-1;
      const gate=sign>0?Math.max(...last.map(b=>b[3])):Math.min(...last.map(b=>b[4]));
      const tolerance=mode==="range"?4:cell(step,side).tolerance;
      const limit=Math.floor((Math.round(gate*10)*(10000+sign*tolerance)+5000)/10000)/10;
      const stopBoundary=sign*Math.floor(sign*limit*(1-sign*.0045)*10)/10;
      const takeBoundary=sign*Math.ceil(sign*limit*(1+sign*.005)*10)/10;
      return {mode,side,gate,tolerance,limit,stopBoundary,takeBoundary,notionalLots:Math.floor(2000000/limit)};
    }));
}
export function decision(arm:Version,f:Frame,step:number,a?:Answer){
  const fail=(error:string|null)=>({choice:a?.choice??null,error,follow:false,instruction:null as Ticket|null,
    alternative:null as Ticket|null,affected:false});
  if(!a)return fail("missing");
  if(!armAllowed(arm,a.choice)||![a.caseFor,a.counter,a.why].every(x=>x.trim()))return fail("incompatible");
  const following=a.choice==="wait"&&step<2,active=a.choice==="act"||a.choice==="commit";
  const w=a.watch;
  if((following&&!w)||(w&&(a.choice!=="wait"||
    (w.field.startsWith("buyer")?(w.value<0||w.value>1):w.value<=0))))return fail("bad_watch");
  const t=a.ticket;
  if(!t)return active?fail("unsigned"):{...fail(null),follow:following};
  const sign=t.side==="long"?1:-1,now=t.mode==="now";
  if(!active&&(a.choice!=="wait"||arm==="V0")||active&&(a.choice==="act")!==now||
     arm==="V0"&&!now||arm!=="V2"&&t.mode==="calibrated")return fail("unsupported");
  const predefined=t.mode==="range"||t.mode==="calibrated";
  const option=predefined?offers(f,step,arm==="V2").find(x=>x.mode===t.mode&&x.side===t.side):undefined;
  if(predefined&&(!option||t.limit!==0||t.trigger!==0))return fail("conflicting_terms");
  const limit=option?.limit??t.limit,price=option?.gate??t.trigger,{lots,take,stop}=t;
  const close=predefined||t.mode.startsWith("confirm");
  const up=predefined?sign>0:t.mode==="above"||t.mode==="confirmAbove";
  const reference=close?f.facts.three.at(-1)![5]:mid(f.facts);
  if(now?price!==0:((price-reference)*(up?1:-1)<0||!predefined&&price===reference||
    price<=Math.min(stop,take)||price>=Math.max(stop,take)))return fail("trigger");
  if(!Number.isSafeInteger(lots)||lots<1||![price,limit,stop,take].every(x=>Number.isSafeInteger(x*10))||
     Math.min(limit,take,stop)<=0||lots*limit>2000000+1e-7||
     lots*(Math.abs(limit-stop)+.0044*limit)>25000+1e-7||
     (limit-stop)*sign*10000+1e-6<45*limit||(take-limit)*sign*10000+1e-6<50*limit)return fail("study_terms");
  const ticket:Ticket={side:t.side,lots,price,limit,stop,take,direction:now?"now":up?"above":"below",
    life:now?3:42,source:now?"none":close?"close":sign>0?"ask":"bid"};
  return {choice:a.choice,follow:following,error:null,instruction:active?ticket:null,alternative:active?null:ticket,
    affected:active&&t.mode==="calibrated"&&limit!==offers(f,step,false).find(x=>x.side===t.side)!.limit};
}

export function request(arm:Version,f:Frame,step:number,goal:string,lessons:Lessons,last?:Answer){
  const tools=arm!=="V0",historical=arm==="V2";
  check((step===0)===!last&&lessons.length===2&&lessons.every(x=>x.visibleAt<=f.facts.cut*1000),
    "prior or lesson outside the session");
  const question=[
    "You are the investment lead. Pursue the standing goal within this single normalized Binance BTCUSDT perpetual decision. Choose the best available allocation including cash. This is a research recommendation, never an instruction to trade or notify. Flat hypothetical book, fully eligible for independent precheck, no alert, no pending order. The offline response form replaces live tools and reports. Do not use outside information.",
    "Decide whether to take risk now, defer it for specific evidence or avoid it. Distinguish direction, entry timing and loss if wrong. Consider both missing a move and paying for a false signal. Compare realistic exits net of costs, including the time exit. No preference for action or for waiting. Give one short English sentence each for caseFor, counter and why, citing decisive measurements, invalidation and any changed terms.",
    "act means your immediate protected proposal. wait is an observation, pass closes the question, uncertain means evidence is unavailable. These are final except a valid wait before the last review. A directional bias alone is not a trade. No quotas.",
    step<2?"There is a 45 minute gap to your next decision. To wait, give a watch: field, op and value at that next review. It cannot execute. State the benefit and the price you might lose by then.":"Last decision. No further review. Waiting leaves the book in cash to exit. Evaluate any earlier evidence you requested.",
    "watch is null except for wait. mid uses the last quote. close3, buyer3, volume3 mean last completed 3m close, taker buy fraction, and volume relative to the preceding 20 bars. close15 and buyer15 use the last 15m close. A final wait may leave watch null.",
    "act requires a ticket with mode now, trigger 0, your worst entry limit, stop, take, side and integer lots. Activation is 120s after cut. First acceptable sampled quote within 180s, single IOC, cancel any remainder. No more entries. Standing protective stop, take profit and time exit use the first available exit-side quote, including gaps. No funding settlement in this session. No authority is conferred by this study.",
    tools?"commit signs a conditional ticket now, while remaining flat until the condition and checks pass. It is final, active for 42 minutes from activation. A fresh acceptable quote must follow the first trigger within 180s and before expiry. A stop or target on the trigger source before entry invalidates. Trigger is never a fill. You can sign before the move if the conditional case justifies it, or decline. A wait on a priced idea must include its ticket as a non-operative comparison only. Other waits, pass and uncertain use null ticket.":
      "Only act can have a ticket. All other choices use null. No advance commitment is available.",
    tools?"Own conditional tickets: mode above or below uses a strict threshold on ask for a buy or bid for a short, beyond the current mid. confirmAbove or confirmBelow uses a strict 3m close beyond the trigger relative to the last close. All close triggers also require volume above its prior 20-bar mean and buyer fraction >0.55 for long or <0.45 for short. Supply trigger and limit prices. Trigger must lie strictly between stop and take. No retrospective trigger." : "",
    tools?"Optional range ticket uses the last five 3m highs or lows as a strict close trigger with the same volume and buyer tests. For a listed option use the exact mode and side, set trigger and limit to 0 to bind its gate and limit, select your own stop, take and lots. stopBoundary and takeBoundary are the closest permitted prices, not advice. You need not use a listed option.": "",
    historical?"calibrated is the same range ticket with an alternative limit learned from prior confirmation delays. This estimates price tolerance only. It establishes no return advantage. Compare your remaining edge at that price against using a tighter limit, acting now or waiting.":""
  ].filter(Boolean).join("\n");
  return {goal,question,lessons,previous:last?review(f,last):undefined,
    budget:{initial:10000,maximumNotional:2000,maximumLoss:25,tick:.1,lotBTC:.001,
      rule:"No leverage. lots * .001 * (abs(limit-stop) + .0044 * limit) <= 25. Stop at least 45bp away and target at least 50bp away from limit. Costs include fees of 5bp per side, spread and slippage. costAtCurrentDepth is indicative base and stress round trip bp before spread. Price and depth can change. Eligibility and risk are checked again at execution."},
    facts:f.facts,
    legend:"UTC seconds except quote and recentBook times in milliseconds. three and fifteen: close time, visible time, open, high, low, close, volume BTC, taker buyer fraction, volume over prior 20, VWAP. recentBook: observed, visible, mid, five-level depth imbalance. Metrics sampled in each final minute if visible. OI does not identify direction. Null means unavailable.",
    options:tools?offers(f,step,historical):undefined,
    evidence:historical?["long","short"].map(side=>{
      const c=cell(step,side);
      return {side,source:"Same venue/product 2024-25. Conditional next-minute close displacement from gate in adverse bp, quartiles. Limit uses Q75 plus 4bp, rounded up. Jan-Oct 2026 shown separately. Minute proxies only.",
        older:[c.early.signals,c.early.n,c.early.headroom],later:[c.recent.signals,c.recent.n,c.recent.headroom]};
    }):undefined};
}
