// Study form only. A review is never a conditional order.
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {z} from "zod";
import {requireProof as check} from "../p3/native.ts";
import {form,armAllowed,type Ticket,type Version} from "./contest.ts";
import {path,read} from "./partition.ts";

export const round="flow-1",third=round+"-v1";
export const starts:number[]=read(path("flow-clocks.json")).starts;
export function order(name:string,i:number):Version[]{
  check([round,third].includes(name)&&Number.isSafeInteger(i)&&i>=0&&i<starts.length,"not registered");
  return name===third?["V1"]:i%2?["V2","V0"]:["V0","V2"];
}
export const positions=(name:string,i:number,step:0|1,waits:Set<Version>)=>
  order(name,i).filter(a=>!step||waits.has(a));
export const sheet=form.extend({
  observe:z.enum(["mid","buyer15","relativeVolume","change15","none"]),
  operator:z.enum(["gt","lt","none"]),threshold:z.number()
});
export type Response=z.infer<typeof sheet>;
type Offer=Omit<Ticket,"lots">&{id:string;maxLots:number;net:number[][]};
export type Evidence={facts:{symbol:string;cutoff:number;activate:number;timeExit:number;series:number[][];
  features:{change15:number;relativeVolume:number;buyer15:number};
  metrics:({t:number;available:number}|null)[];last15:number[][];
  quote:{observedMs:number;visibleMs:number;ask:number;bid:number;fiveAskBTC:number;fiveBidBTC:number}};
  method:{odds:unknown[][];menu:Offer[];sources:string[];maxDistance:number[];gates:Record<string,number>};
  prefix:string};

export function validate(frame:Evidence,t:number,step:0|1){
  const {facts:f,method:m}=frame;
  const q=f.quote,end=t+5400+step*1800;
  check(f.cutoff===end+30&&f.activate===end+150&&f.timeExit===t+230*60&&f.symbol==="Binance BTCUSDT perpetual"&&
    f.series.length===6&&f.series.every(([ts,ms,v,h,l,vol,buy],i)=>ts===end-900*(5-i)&&
      ts*1000<=ms&&ms<=f.cutoff*1000&&l>0&&l-.01<=v&&v<=h+.01&&vol>0&&buy>=0&&buy<=1)&&
    f.metrics.length===6&&f.metrics.every((v,i)=>!v||v.t>=end-60-900*(5-i)&&v.t<end-900*(5-i)&&
      v.available>=v.t&&v.available<=f.cutoff)&&f.last15.length===15&&
    q.observedMs>=(end-60)*1000&&q.observedMs<end*1000&&q.observedMs<=q.visibleMs&&
    q.visibleMs<=end*1000&&q.ask>=q.bid&&Math.min(q.bid,q.fiveAskBTC,q.fiveBidBTC)>0&&
    Math.abs(f.last15[14][3]-(q.ask+q.bid)/2)<1e-6&&m.odds.length===8&&m.menu.length===8&&
    m.menu.every((a,i)=>a.id===m.odds[i][0]&&a.maxLots>0)&&new Set(m.menu.map(a=>a.id)).size===8&&
    [frame.prefix,...m.sources].every(x=>/^[a-f0-9]{64}$/.test(x)),"bad stage, source or availability");
}
export function loadFrame(name:string,i:number,step:0|1){
  if(name==="development")check(i===0,"development only");
  else order(name,i);
  const env={PATH:"/usr/local/bin:/usr/bin:/bin",PYTHONPATH:join(process.cwd(),"quant")+":"+path(".")};
  const f=JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",
    ["-B",path("flow_read.py"),name,String(i),String(step)],{env,encoding:"utf8",timeout:40000})) as Evidence;
  validate(f,name==="development"?1798043400:starts[i],step);
  return f;
}
const list=(arm:Version,f:Evidence)=>arm==="V0"?undefined:
  f.method.menu.filter(row=>arm==="V2"||!row.id.endsWith("-tail"));
function previous(f:Evidence,x:Response){
  const observed=x.observe==="none"?null:x.observe==="mid"?(f.facts.quote.ask+f.facts.quote.bid)/2:f.facts.features[x.observe];
  return {answer:x,observed,met:observed===null?null:x.operator==="gt"?observed>x.threshold:observed<x.threshold};
}
export function prompt(arm:Version,f:Evidence,last?:Response){
  const tools=arm!=="V0";
  const question=[
    "You manage a flat, eligible BTC study book. Make your own risk-bounded net return decision, including the value of staying in cash. No preferred action or direction. Independent precheck assumed, no pending order or alert. This offline JSON form replaces the live report. No outside input, tools, trading, writing or messages.",
    "Choose act for an immediate protected proposal, wait to observe, pass to close the question, or uncertain for a material gap. Use one concise English sentence each for caseFor, counter, why. Weigh concrete numbers, disconfirmation, costs and the price of waiting. Explain any chosen terms. Never equate price contact with a fill.",
    last?"Final review. Evaluate your sealed answer against new evidence. No further call. If the case survives, choose on today's evidence. Waiting leaves the book flat until timeExit.":"Only wait returns for a single review in 30 minutes. Select the specific new evidence worth waiting for and what would refute it. Every other choice is final.",
    "For wait set observe to mid, buyer15, relativeVolume or change15, operator gt or lt, and threshold in its units. This measures the next review, never an entry. On the final review you may use none, none, 0. For other choices use none, none, 0.",
    "For act use side long or short, positive integer lots of 0.001 BTC, maximum or minimum entry limit, protective stop and take. Activate 120 seconds after cutoff, three minutes to find a fresh acceptable entry. Exit at the first stop, target or timeExit on sampled quotes, with gaps and costs. No holding beyond exit. Quant checks price, risk, authorization, depth and available position independently.",
    tools?"You may also commit in advance, before a move. A strict price crossing after activation allows up to 180s within life for a later executable quote. Crossing stop or goal first cancels. One plan only. For wait on a specific trade idea freeze a priced alternative for measurement. It cannot execute. If waiting without an idea, no ticket.":"No advance ticket. For act use select custom, trigger now, price 0, life 3. For wait no ticket.",
    tools?"For a menu item set select to its id, side to its side and lots to 1..maxLots. Leave trigger none and price, limit, stop, take, life all zero. For your own terms set select custom. Immediate custom uses trigger now, price 0, life 3. A conditional custom uses trigger above or below, price above or below current mid respectively, on ask for long or bid for short, life 3..90 minutes from activation. A priced alternative uses the same rules.":"",
    "No ticket means select, side and trigger none and every price, life and lots zero. Never manufacture evidence. A directional lean alone need not be an executable idea."
  ].filter(Boolean).join("\n");
  const reference=arm==="V2"?{
    source:"Already published Binance BTCUSDT 1m. 80 nonoverlapping 4h analogues each in 2024-25 and Jan-Oct 2026. Matched on 90m VWAP volatility, 90m & 15m return, range location, volume ratio and buyer15 only. Ladder/depth, current order flow detail, OI and news are not matched. Sparse, dependent and uncertain. Not an automatic veto or signal.",
    meaning:"Same offsets from last VWAP. Minute closes are proxies, not tradable quotes. After strict crossing, a later close must still fit the limit after 4/17bp per leg. Stop/goal or time exit. Fees 10bp. netMean per eligible proxy, allMean includes cash for misses, in bp of notional. Tail gate uses 75th percentile adverse excursion over the watch in older matches. Review both periods and sample sizes. Use or reject for concrete reasons.",
    columns:"id, hits including immediate, eligible, netWins, stop, target, time, netMean, net quartiles, allMean, older [eligible,netMean], recent [eligible,netMean], stressEligible, stressNetMean, stressAllMean",
    rows:f.method.odds,maxDistance:f.method.maxDistance}:undefined;
  return {question,budget:{initial:10000,tick:.1,maximumNotional:2000,maximumLoss:25,
    rule:"lots * .001 * (abs(limit-stop) + .0044 * limit) <= 25. Minimum stop distance 45bp, goal distance 50bp, both from limit. No leverage. 5bp fee each way plus spread and slippage. Illustrative round trip 18bp, pressure 44bp. No scheduled settlement before exit."},
    previous:last?previous(f,last):undefined,
    facts:f.facts,legend:"UTC seconds except Ms. series: 15m end, latest available ms, VWAP, high, low, BTC volume, buyer share, buy/sell counts, large notional buyer share (dynamic threshold). Observed trades, not official candles. last15: one-minute VWAP, volume, buyer share, sampled mid, five-level depth imbalance. RV is 90m root sum of squared minute log moves, change90 and change15 are VWAP changes in bp. Relative volume is last 15m vs prior five intervals. Metrics at interval end if visible. OI cannot infer side. No external news. Null is unavailable.",
    menu:list(arm,f),menuKey:tools?"Optional price comparisons. now = act, break = range escape, pull = retrace. Others are conditional. net lists reward and loss bp at worst limit under 18 then 44bp. Review hit probability, time exits and actual flow. You can set your own price or reject all.":undefined,reference};
}

export function decide(arm:Version,f:Evidence,v:Response|undefined,step:0|1){
  const fail=(error:string|null)=>({choice:v?.choice??null,error,follow:false,
    instruction:null as Ticket|null,alternative:null as Ticket|null,affected:false});
  if(!v)return fail("missing");
  if(!armAllowed(arm,v.choice)||![v.caseFor,v.counter,v.why].every(x=>x.trim()))return fail("incompatible");
  const waiting=v.choice==="wait",follow=waiting&&!step,open=v.choice==="act"||v.choice==="commit";
  if(v.observe==="none"?follow||v.operator!=="none"||v.threshold!==0:
    !waiting||v.operator==="none"||v.observe==="buyer15"&&(v.threshold<0||v.threshold>1)||
    ["relativeVolume","mid"].includes(v.observe)&&v.threshold<=0)return fail("bad_watch");
  const empty=[v.price,v.limit,v.stop,v.take,v.life].every(n=>n===0);
  if(v.side==="none"&&v.select==="none"&&!open&&v.lots===0&&v.trigger==="none"&&empty)return {...fail(null),follow};
  if(v.side==="none"||!open&&(!waiting||arm==="V0"))return fail("ticket_not_allowed");
  const item=list(arm,f)?.find(x=>x.id===v.select),sign=v.side==="long"?1:-1;
  if(v.select!=="custom"&&(!item||item.side!==v.side||!empty||v.trigger!=="none"))return fail("term_conflict");
  const {price,limit,life,take,stop}=item??v,direction=item?.direction??v.trigger,now=direction==="now";
  const ticket:Ticket={price,limit,life,stop,take,side:v.side,lots:v.lots,direction,source:now?"none":sign>0?"ask":"bid"};
  const ref=(f.facts.quote.ask+f.facts.quote.bid)/2;
  if(!Number.isSafeInteger(v.lots)||v.lots<1||![price,limit,stop,take].every(x=>Number.isSafeInteger(10*x))||
    v.lots*limit>2000000+1e-7||v.lots*(Math.abs(limit-stop)+limit*.0044)>25000+1e-7||
    item&&v.lots>item.maxLots||Math.min(limit,stop,take)<=0||(limit-stop)*sign*10000+1e-6<45*limit||
    (take-limit)*sign*10000+1e-6<50*limit)return fail("study_terms");
  if(!Number.isSafeInteger(life)||open&&(v.choice==="act")!==now||
    (now?price!==0||life!==3:!["above","below"].includes(direction)||life<3||life>90||
     (price-ref)*(direction==="above"?1:-1)<=0||price<=Math.min(stop,take)||price>=Math.max(stop,take)))return fail("entry");
  const affected=open&&v.select===v.side+"-tail"&&item!==undefined&&
    ticket.price!==f.method.menu.find(x=>x.id===v.side+"-pull")!.price;
  return {choice:v.choice,error:null,follow,instruction:open?ticket:null,alternative:open?null:ticket,affected};
}
