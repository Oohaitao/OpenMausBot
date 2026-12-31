import {execFileSync} from "node:child_process";
import {isDeepStrictEqual as same} from "node:util";
import {join} from "node:path";
import {investmentMode,type Observation} from "../../../shared/agency.ts";
import {investmentGuide,instructions} from "../../../server/agency/reasoning.ts";
import {digest} from "../../../server/agency/mandate-db.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {recordedInvestment} from "../../../server/testing/investment-experience.ts";
import {binding,requireProof as check} from "../p3/native.ts";
import {checkSlice,rolling,type Slice} from "../p3/evidence.ts";
import {sha} from "../p3/register.ts";
import {horizon,path,read,windows} from "./partition.ts";

const source=process.env.OMB_L4_AUDIT_DB;
export const lock=read(path("partition.json"));
export const fixedGuide="900e6669bb7e6eba4643bc4d113a2fe204676ddfdd3e4eb696a39b0ef36c0218";
export const query="BTC momentum breakout, reversal evidence, invalidation and account eligibility";
const permitted=["595d844057833173b1a4f095b860d1b82c2da29fb50ff74ad4b4086cfe3f42e2",
  "e0b163b9c888182c7ce051e02d6df0b921b1c8f8c3a236bb744fcffc68217669"];

export function original(){
  check(source && process.env.GBRAIN_INTERNAL_READ_ONLY==="true","explicit read-only environment required");
  const book=recordedInvestment(source),b=binding(source,book.source);
  const witness=book.m.receipts.findLast(r=>r.kind==="model" && r.source==="api" && r.input &&
    r.trigger!=="intake" && r.at<horizon*1000 && r.agent===book.bot);
  check(witness && !witness.recallSuppressed && same(b.route,lock.route),"route or authorization changed");
  // Only the current static guide and standing instructions are used. Never copy the original turn.
  const system=book.messages(witness)[0].content;
  check(sha(system)===fixedGuide && system.startsWith(instructions+investmentGuide),"changed current guide");
  return {book,b,system};
}
type Book=ReturnType<typeof original>["book"];
export async function memory(book:Book,cutoff:number){
  // Freeze once at the first cutoff. No new experience from a tested path may reenter the episode.
  const eligible=book.index.filter(x=>permitted.includes(x.hash) && x.confirmedAt && x.confirmedAt<=cutoff*1000 &&
    x.at<=cutoff*1000 && !x.withdrawn && !x.retiredBy);
  if(!eligible.length)return [];
  const result=await book.personal.read(book.bot,1200,{cutoff:cutoff*1000,query,ambient:true});
  return eligible.map(e=>{
    const item=result.items.find(k=>k.ref===e.ref && k.source===e.source);
    check(item && item.version===e.hash && item.confirmedAt===e.confirmedAt && digest(item.text)===e.hash,
      "missing historical memory");
    const lesson=item.text.split("\n").find(s=>e.kind==="revision"?s.startsWith("Revised view: "):
      e.kind==="correction" && s.startsWith("Evaluate real-money eligibility "));
    check(lesson,"no verified method excerpt");
    return {kind:e.kind,lesson,version:e.hash,visibleAt:e.confirmedAt!};
  }).sort((a,b)=>a.visibleAt-b.visibleAt);
}

export function context(book:Book,at:number){
  // Freeze the observed policy for an otherwise ordinary scan. No actual exposure or account value
  // is copied. Each arm starts the same normalized, flat research question.
  const m=book.m,rev=m.revisions.findLast(r=>r.at<=at*1000);
  check(rev && rev.profile.agent===book.bot,"unavailable owner policy");
  const work=m.work.filter(w=>w.snapshot && w.at<=at*1000 && w.revision===rev.version)
    .sort((a,b)=>b.at-a.at);
  const source=work.map(w=>({hash:w.snapshot!,o:book.source.original<Observation>(w.snapshot!)}))
    .filter(({o})=>o.accountGrant && o.accountGrant.updated<=at*1000 && o.as_of<=at && o.fetched_at<=at)
    .sort((a,b)=>b.o.as_of-a.o.as_of)[0];
  check(source,"no preceding grant evidence");
  const {o}=source;
  const mode=investmentMode(rev.profile,"active",o.accountGrant,{trigger:"scan"},undefined,at*1000);
  return {eligible:mode.eligible,authorized:mode.authorized,restricted:mode.restricted,
    revision:rev.version,sourceTime:o.as_of,source:source.hash,originalCapitalAvailable:o.portfolio?.status==="AVAILABLE"};
}

export type Minute={start:number;high:number;low:number;close:number;visible:number;
  book:[number,number,number,number,number,number,number]|null};
type Metric={t:number;available:number;oi:number;fundingIndicative:number;mark:number};
export type Frame=Slice & {cutoff:number;minutesPath:Minute[];metrics:(Metric|null)[];
  book:{minute:number;visible:number;bid:number;ask:number;depthImbalance:number;samples:number}|null};

export function checkFrame(w:number,j:number,f:Frame){
  check(windows[w] && Number.isInteger(j) && j>=0 && j<=3,"outside development");
  const t=windows[w].close+900*j;
  check(f.cutoff===t+60 && f.minutesPath.length===15 && f.metrics.length===6,"bad cutoff");
  checkSlice(f,t-27000,t,t+60,900);
  check(f.bars.every(b=>b.flow_available_at!<=f.cutoff && b.available_at<=f.cutoff) &&
    f.minutesPath.every((p,i)=>p.start===t-900+60*i && p.visible<=f.cutoff*1000 &&
      p.visible>=(p.start+60)*1000 && (!p.book || p.book[6]<=f.cutoff*1000)) &&
    (!f.book || f.book.visible<=f.cutoff && f.book.minute===t-60) &&
    f.metrics.every((m,i)=>!m||m.t>=t-(5-i)*900-60 && m.t<t-(5-i)*900 &&
      m.available>=m.t && m.available<=f.cutoff),"future sample or missing minutes");
}
export function frame(w:number,j:number){
  check(windows[w] && Number.isInteger(j) && j>=0 && j<=3,"unavailable frame");
  const s=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",path("feed.py"),windows[w].id,String(j)],
    {timeout:40000,encoding:"utf8",env:{PATH:"/usr/local/bin:/usr/bin:/bin",PYTHONPATH:join(process.cwd(),"quant")}});
  const f=JSON.parse(s) as Frame;
  checkFrame(w,j,f);
  return f;
}
export function visible(f:Frame){
  const calc=rolling(f.bars,f.cutoff,900);
  return {asOf:f.cutoff,periodSeconds:900,venue:"Binance BTCUSDT perpetual",
    columns:"closeUTC,visibleUTC,open,high,low,close,volumeBTC,buyerFraction,volumeOverPrior20",
    bars:f.bars.map((b,i)=>[b.close_at,Math.max(b.available_at,b.flow_available_at!),b.o,b.h,b.l,b.c,
      Number(b.v.toFixed(6)),Number(b.taker_buy_ratio!.toFixed(6)),i<20?null:calc.rows[i-20][5]]),
    nextVolumeMean20:calc.next,lastCompletedMinuteBook:f.book,lastSixCloseMinuteDerivatives:f.metrics,
    missing:"Null is unavailable. No external news or order flow beyond these rows. OI alone cannot establish intent."};
}
export function contextDigest(policy:ReturnType<typeof context>,lessons:Awaited<ReturnType<typeof memory>>){
  return proofHash({context:policy,lessons});
}
