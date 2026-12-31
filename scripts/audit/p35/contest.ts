// Isolated P3.5-06 decision form. Quotes can only express choices inside a read-only study.
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {z} from "zod";
import {quote} from "../../../server/agency/opportunities.ts";
import {requireProof as check} from "../p3/native.ts";
import {path,read} from "./partition.ts";
import {standard} from "./decision.ts";

export const roster:number[]=read(path("reserve-clocks.json")).starts;
export const rank=(n:number,i:number)=>Math.floor(i*3/n);
export type Version="V0"|"V1"|"V2";
export function turns(name:string,i:number):Version[]{
  check(["reserve-1","reserve-1-v1"].includes(name)&&Number.isInteger(i)&&i>=0&&i<roster.length,"unregistered position");
  return name.endsWith("-v1")?["V1"]:i%2?["V2","V0"]:["V0","V2"];
}
export const armAllowed=(arm:Version,choice:string)=>["act","commit","wait","pass","uncertain"].includes(choice)
  && !(arm==="V0"&&choice==="commit");

type Level={t:number;available:number;mark:number;oi:number;fundingIndicative:number};
export type Frame={evidence:{symbol:string;asOf:number;rows:number[][];recentMid:number[];
  quote:{observedMs:number;availableMs:number;ask:number;bid:number;fiveBidBTC:number;fiveAskBTC:number};
  lastSixCloseMinuteMetrics:(Level|null)[]};
  rms:number;history:{state:string;n:number;positive:number;endMean:number;end:number[];up:number[];down:number[]};
  prefix:string};

export function checkFrame(f:Frame,at:number){
  const {evidence:e,history:{state,...distribution}}=f;
  const q=e.quote;
  check(e.symbol==="Binance BTCUSDT perpetual"&&e.asOf===at&&e.rows.length===12&&
    e.rows.every(([t,o,h,l,c,d],i)=>t===at-(11-i)*900&&0<l&&l<=Math.min(o,c)&&Math.max(o,c)<=h&&Math.abs(d)<=1)&&
    (at-60)*1000<=q.observedMs&&q.observedMs<=q.availableMs&&q.availableMs<=at*1000&&q.observedMs<at*1000&&
    q.ask>q.bid&&q.bid>0&&Math.min(q.fiveAskBTC,q.fiveBidBTC)>0&&e.recentMid.length===15&&
    Math.abs(e.recentMid[14]-(q.bid+q.ask)/2)<.0001&&e.recentMid[14]===e.rows[11][4]&&
    e.lastSixCloseMinuteMetrics.length===6&&e.lastSixCloseMinuteMetrics.every((m,i)=>!m||
      (m.t>=at-60-(5-i)*900&&m.t<at-(5-i)*900&&m.t<=m.available&&m.available<=at))&&
    /^[a-f0-9]{64}$/.test(f.prefix)&&f.rms>=0&&same(distribution,read(path("past-market.json")).cells[state]),
    "clock, prefix or historical source changed");
}
export function loadPrefix(index:number,name:string){
  const dev=name==="development";
  if(!dev)turns(name,index);
  else check(index===0,"development fixture only");
  const args=dev?["-B","-c",[
    "from reserve_read import frame,get_clickhouse_client,json","from feed import bounds",
    "print(json.dumps(frame(get_clickhouse_client(),bounds('W03',0)[1]-10800)))"].join("\n")]:
    ["-B",path("reserve_read.py"),name,String(index)];
  const frame=JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",args,{
    cwd:process.cwd(),encoding:"utf8",timeout:40000,env:{PATH:"/usr/local/bin:/usr/bin:/bin",
      PYTHONPATH:join(process.cwd(),"quant")+":"+path(".")}})) as Frame;
  checkFrame(frame,dev?1798135200:roster[index]+10800);
  return frame;
}

const round=(n:number)=>Math.round(n*10)/10;
const reference=(f:Frame)=>f.evidence.recentMid.at(-1)!;
type Side="long"|"short";
type LevelPlan={side:Side;limit:number;stop:number;take:number;price:number;
  source:string;direction:string;life:number};
export type Ticket=LevelPlan&{lots:number};
function sizing(t:LevelPlan){
  const riskPerLot=(Math.abs(t.limit-t.stop)+.0044*t.limit)*.001;
  return Math.floor(Math.min(2000/(.001*t.limit),25/riskPerLot));
}
export function offers(f:Frame,prior:boolean){
  const mid=reference(f),range=f.evidence.rows.slice(-4);
  const width=Math.min(115,Math.max(60,Math.ceil(f.rms*.7)));
  const out=[];
  for(const side of ["long","short"] as const){
    const sign=side==="long"?1:-1,source=sign>0?"ask":"bid";
    // All styles are symmetric, advisory and mutually exclusive. The lead may instead price its own.
    const make=(label:string,gate:number,direction:string,life:number)=>{
      const immediate=direction==="now";
      const limit=round((immediate?mid:gate)*(1+sign*.0025));
      const stop=round(limit*(1-sign*width/10000));
      const take=round(limit*(1+sign*2*width/10000));
      const plan={side,source:immediate?"none":source,price:gate,direction,limit,stop,take,life};
      const maxLots=sizing(plan);
      const net=[18,44].map(cost=>{
        const p=quote({side,entry:limit,stop,target:take,weight:maxLots*.001*limit/10000,
          condition:{direction:sign===1?"above":"below",price:gate||limit},until:f.evidence.asOf+life*60,
          holdBars:16},limit,cost);
        return [round(p.netRewardBps),round(p.lossBps),Number(p.breakEvenProbability!.toFixed(4))];
      });
      return {id:side+"-"+label,...plan,maxLots,net};
    };
    out.push(make("now",0,"now",3));
    const high=Math.max(...range.map(row=>row[2]),mid*1.001),low=Math.min(...range.map(row=>row[3]),mid*.999);
    out.push(make("break",round(sign===1?high:low),sign===1?"above":"below",60));
    const retreat=(distance:number)=>round(mid*(1-sign*distance/10000));
    out.push(make("pull",retreat(Math.max(35,.6*f.rms)),sign===1?"below":"above",90));
    if(prior){
      const adverse=sign>0?f.history.down:f.history.up;
      out.push(make("history",retreat(adverse[1]),sign===1?"below":"above",90));
    }
  }
  return out;
}
export const form=z.strictObject({choice:z.enum(["act","commit","wait","pass","uncertain"]),
  outlook:z.enum(["up","down","neutral","uncertain"]),caseFor:z.string(),counter:z.string(),why:z.string(),
  side:z.enum(["long","short","none"]),select:z.string(),lots:z.number(),
  trigger:z.enum(["now","above","below","none"]),price:z.number(),limit:z.number(),stop:z.number(),
  take:z.number(),life:z.number()});
export type Choice=z.infer<typeof form>;
const budget={initial:10000,lotBTC:.001,tick:.1,notionalCap:2000,riskCap:25,
  minimumStopBps:standard.minimumStopBps,minimumTargetBps:standard.minimumTargetBps,
  cost:"Study only. Fee 5bp each way, plus spread and slippage. Compare indicative 18 and 44bp all-in round trips. No scheduled funding within the holding time. No leverage."};
export function task(arm:Version,f:Frame){
  const tools=arm!=="V0",history=arm==="V2";
  const question=[
    "Make your investment choice for the next four hours. This is a single sealed offline decision. Use this English answer form instead of a live report. No outside tools, messages, orders, records or other input. There is no preferred direction or action. Optimize net return with bounded downside.",
    "Assume a flat, eligible normalized study book, no outstanding order or alert, and independent precheck. This is a hypothetical choice, never authorization. No discretionary second decision. An uncommitted observation stays flat through the deadline. A pre-authorized study ticket has a protective stop, target and time exit. No fill assumption.",
    "Choose act (immediate proposal), wait (more information), pass (no suitable opportunity) or uncertain (insufficient evidence). State outlook, caseFor, counter and why in one short sentence each, using numbers and the invalidating evidence. Compare waiting with acting, net of costs. No essay.",
    tools?"You can also choose commit for a binding advance plan before a price move. An overrun, pretended fill or past trigger is invalid. If waiting on a specific idea, freeze a priced alternative for measurement only. The observation cannot execute.":"No advance commitment. A price watch can express a future review in why, never an entry.",
    "For act use side long or short and a positive integer number of 0.001 BTC lots. At minute 2 after the cutoff the choice becomes active. Three minutes allowed for entry. Use limit as worst entry, stop and take as absolute prices at tick precision. Time exit at minute 240 or first executable stop or target. Earlier of the two barriers wins. Every entry is independently checked. Minimum stop and target distances are from limit. Budget check in quote currency: lots * .001 * (absolute limit to stop distance + .0044 * limit) <= 25.",
    tools?"Choose an optional calculator id in select with the matching side and 1..maxLots. Fields trigger, price, limit, stop, take, life must then be none or now and zeros respectively. Or set select=custom. A custom commitment or priced wait uses trigger above or below and price for a subsequent strict ask crossing for long or bid for short, life 3 to 90 minutes from activation. The first hit permits at most 3 minutes within life to find an acceptable fresh quote. Stop or goal reached on that source before entry cancels. An immediate custom act uses trigger now, price 0, life 3. Explain any selected terms.":"For act set select=custom, trigger=now, price=0 and life=3.",
    "When no ticket is needed, use select, side and trigger none and all numeric fields zero. Do not invent volume, candle closes or future information."
  ].join("\n");
  const reference=history?{...f.history,
    meaning:"Earlier published Binance BTCUSDT perpetual 2024-2025. Six cells from prior three-hour change +/-50bp and realized one-minute root sum of squares >=80bp fast. Past four-hour terminal change and maximum upward/downward excursions in bp from initial price: quartiles, positive count and mean. Minute closes proxy sampled mids imperfectly. History quotes anchor a retracement to the median adverse excursion instead of current volatility. No proof of conditional profit. Accept or reject its relevance."}:undefined;
  return {question,budget,evidence:f.evidence,reference,calculator:tools?offers(f,history):undefined,
    calculatorNotes:tools?"One ticket at most. net = [net reward bp, loss bp, break-even win fraction] at the limit under 18 then 44bp. Now allows 25bp of price drift; break uses the recent hour boundary with a minimum gap; pull uses current volatility. Stop is 60-115bp from limit and gross reward twice that. Levels are arithmetic comparisons, not advice. Reject any that lack an edge.":undefined};
}
export function normalize(arm:Version,f:Frame,v:Choice|undefined){
  const miss=(error:string)=>({error,choice:v?.choice??null,instruction:null as Ticket|null,
    alternative:null as Ticket|null,affected:false});
  if(!v)return miss("missing");
  if(!armAllowed(arm,v.choice)||![v.why,v.caseFor,v.counter].every(t=>t.trim()))return miss("incompatible");
  const open=v.choice==="act"||v.choice==="commit",manual=v.select==="custom";
  const spare=[v.price,v.limit,v.stop,v.take,v.life].every(x=>x===0);
  if(!open&&v.select==="none"&&v.side==="none"&&v.lots===0&&spare&&["none","now"].includes(v.trigger)){
    return {...miss(""),error:null};
  }
  if(v.side==="none"||(!open&&(v.choice!=="wait"||arm==="V0")))return miss("not_a_priced_choice");
  const side=v.side,sign=side==="long"?1:-1;
  const item=arm==="V0"?undefined:offers(f,arm==="V2").find(x=>x.id===v.select);
  if(!manual&&(!item||item.side!==side||!spare||!["none","now"].includes(v.trigger)))return miss("conflicting_terms");
  const {limit,stop,take,life,price,direction,source}=item??
    {...v,direction:v.trigger,source:v.trigger==="now"?"none":sign>0?"ask":"bid"};
  const ticket={side,limit,stop,take,life,price,direction,source,lots:v.lots};
  const now=direction==="now";
  if((open&&(v.choice==="act")!==now)||!Number.isInteger(life)||!Number.isInteger(v.lots)||
      v.lots<1||v.lots>sizing(ticket)||![price,limit,stop,take].every(x=>Number.isSafeInteger(x*10))||
      Math.min(limit,stop,take)<=0||(limit-stop)*sign*10000+1e-6<45*limit||
      (take-limit)*sign*10000+1e-6<50*limit)return miss("invalid_price_or_size");
  if(now?price!==0||life!==3:!["above","below"].includes(direction)||life<3||life>90||
      (price-reference(f))*(direction==="above"?1:-1)<=0||price<=Math.min(stop,take)||price>=Math.max(stop,take))
    return miss("invalid_trigger");
  const pull=arm==="V2"?offers(f,false).find(x=>x.id===side+"-pull"):undefined;
  const affected=!!(open&&pull&&v.select===side+"-history"&&pull.price!==ticket.price);
  return {choice:v.choice,error:null,instruction:open?ticket:null,alternative:open?null:ticket,affected};
}
type Cost={usage:{input:number;output:number;cachedInput?:number}|null;
  elapsedMs:number;error:string|null;wait:number;usd?:number|null};
export function summary(rows:Array<{attempts:Cost[];decision:unknown}>){
  const all=rows.flatMap(r=>r.attempts);
  const tokens=(r:Cost)=>r.usage?r.usage.input+r.usage.output:0;
  return {positions:rows.length,requests:all.length,retries:all.length-rows.length,failed:all.filter(r=>r.error).length,
    absent:rows.filter(r=>!r.decision).length,unknown:all.filter(r=>!r.usage).length,
    input:all.reduce((s,r)=>s+(r.usage?.input??0),0),output:all.reduce((s,r)=>s+(r.usage?.output??0),0),
    knownTokens:all.reduce((s,r)=>s+tokens(r),0),cached:all.reduce((s,r)=>s+(r.usage?.cachedInput??0),0),
    rejectedTokens:all.reduce((s,r)=>s+(r.error?tokens(r):0),0),
    inferenceMs:all.reduce((s,r)=>s+r.elapsedMs,0),hostMs:all.reduce((s,r)=>s+r.wait,0),
    usd:all.every(a=>a.usd!=null)?all.reduce((s,a)=>s+a.usd!,0):null};
}
