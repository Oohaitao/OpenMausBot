import type { Bar, Mandate, Observation, Outcome, Report, SignalReview, Work } from "../../shared/agency.ts";
import {receipt, type Ledger} from "./ledger.ts";
import type {Lesson} from "./learning.ts";

function observed(b:Bar, cutoff:number, width:number) {
  return b.close_at===b.t+width && b.close_at<=cutoff && b.available_at<=cutoff &&
    Number.isFinite(b.c) && b.c>0;
}

/** A change in a quoted price can test a claim. It is never an account return. */
export function mature(ledger:Ledger, v:Report, next:Observation, matchedAt?:number):Outcome|undefined {
  if (!v.snapshot || v.scenario || v.withdrawn || (v.outcome && v.outcome.status!=="INCOMPLETE")) return;
  const c=v.next, now=next.as_of, width=next.scope.interval;
  // Wake times are milliseconds. Market evidence uses UTC seconds.
  const due=Math.min(c.kind==="time" ? c.at??Infinity : Infinity, c.deadline??Infinity, c.kind==="condition" && matchedAt?matchedAt*1000:Infinity)/1000;
  if (now<due && c.kind!=="bar" && c.kind!=="price") return;
  const prior=ledger.read<Observation>(v.snapshot);
  if (prior.scope.pool!==next.scope.pool || prior.scope.interval!==width || !prior.scope.include.includes("bars")) return;
  const start=Math.max(prior.as_of,v.at/1000);
  if (now<=start) return;
  // A decision at 10:23 observes the 11:00 close, even though that bar opened at 10:00.
  const first=(Math.floor(start/width)+1)*width;
  const series=new Map(next.instruments.map(item=>[item.product.id,
    (item.data.bars??[]).filter(b=>b.close_at>=first && observed(b,now,width))]));
  let end=due;
  if (c.kind==="bar") end=Math.min(end,first);
  if (c.kind==="price" && c.product && c.price!=null && c.direction) {
    const hit=series.get(c.product)?.find(b=>c.direction==="above"?b.c>=c.price!:b.c<=c.price!);
    if (hit) end=Math.min(end,hit.close_at);
  }
  if (now<end) return;
  const until=Math.floor(end/width)*width;
  const expected=Math.max(0,1+(until-first)/width);
  const findings:Record<string,unknown>[]=[];
  for (const prev of prior.instruments) {
    const product=prev.product.id;
    const last=prev.data.bars?.findLast(b=>observed(b,prior.as_of,width));
    const rows=series.get(product)?.filter(b=>b.close_at<=until)??[];
    if (!last || !expected || rows.length!==expected || rows.some((b,i)=>b.close_at!==first+i*width)) {
      findings.push({product,state:"INCOMPLETE",expected,observed:rows.length,first,until,
        reason:!last?"NO_BASELINE":!expected?"NO_CLOSE_BEFORE_DUE":"MISSING_CLOSED_BARS"});
      continue;
    }
    const pct=rows.map(b=>b.c/last.c-1);
    findings.push({product,from:last.close_at,to:until,observations:rows.length,
      marketChange:pct.at(-1),lowestClose:Math.min(...pct),highestClose:Math.max(...pct),
      realizedReturn:null,state:"MARKET_ONLY",costs:"NO_EXECUTION",actualFill:null});
  }
  const complete=findings.length>0 && findings.every(f=>f.state==="MARKET_ONLY");
  if (!complete && v.outcome && v.outcome.findings.filter(f=>f.state==="MARKET_ONLY").length>=
      findings.filter(f=>f.state==="MARKET_ONLY").length) return;
  return {assessedAt:now*1000,baseline:"以原快照最后可见收盘价为基准，仅比较后续收盘价变化。未核算账户收益。",
    findings,status:complete?"MARKET_ONLY":"INCOMPLETE"};
}

/** Freeze the first full period after the decision. No later wake condition
 * or missing bar can move the endpoint to a more favourable candle. */
export function signalWindow(w:Work,v:Report,obs:Observation):SignalReview|undefined {
  if(w.once || w.revisit || w.scenario)return;
  const rows:SignalReview["rows"]=[];
  for(const event of w.scanEvents??[]) {
    const hit=event.trigger_value;
    if(event.kind!=="signal" || !hit?.wake || !event.ref || event.available_at>obs.as_of)continue;
    const price=hit.signals_triggered.find(s=>s.metric==="volume_breakout");
    const move=(price?.value as {measure?:number}|undefined)?.measure;
    const direction=move && Number.isFinite(move)?Math.sign(move):undefined;
    for(const product of event.products)
      rows.push({event:event.id,trigger:event.ref,poolId:hit.pool_id,product,direction});
  }
  if(!rows.length)return;
  const {pool,interval}=obs.scope;
  const from=Math.ceil(Math.max(obs.as_of,v.at/1000)/interval)*interval;
  return {pool,interval,from,to:from+interval,status:"pending",rows};
}

export function observeSignals(m:Mandate,ledger:Ledger,observation:Observation) {
  for(const v of m.views) {
    const check=v.signalReview;
    if(!check || check.status==="observed" || v.withdrawn || check.pool!==observation.scope.pool ||
      check.interval!==observation.scope.interval || observation.as_of<check.to)continue;
    const w=m.work.find(x=>x.id===v.work);
    if(!w || w.revisit || w.once || w.scenario)continue;
    for(const row of check.rows) {
      if(row.bar)continue;
      const product=observation.instruments.find(i=>i.product.id===row.product);
      const bar=product?.data.bars?.find(b=>b.t===check.from && observed(b,observation.as_of,check.interval));
      if(!bar || !(bar.o>0))continue;
      row.bar=bar;row.observedAt=observation.as_of;row.source=bar.sources?.join("+")||bar.source;
      row.quote=bar.quote_unit??product?.product.currency;
      row.change=bar.c/bar.o-1;
    }
    if(check.rows.some(r=>!r.bar)){
      check.status="incomplete";check.gap="原窗口缺少可核实的完整收盘数据";continue;
    }
    check.status="observed";delete check.gap;delete check.retryAt;
    check.evidence=ledger.artifact({from:check.from,to:check.to,rows:check.rows});
    check.lessonPending=!!signalLesson(v) && !!m.revisions.at(-1)?.profile.memory;
    receipt(m,w,{kind:"event",action:"信号到期复盘",status:"observed",ref:v.id,result:check.evidence});
  }
}

export function signalLesson(v:Report):Lesson|undefined {
  const check=v.signalReview;
  if(!check || check.status!=="observed" || !check.evidence || v.withdrawn || v.scenario)return;
  const reversal=check.rows.find(r=>r.direction && r.change!=null && r.direction*r.change<0);
  if(!reversal)return;
  const signals=[...new Set(check.rows.filter(r=>r.product===reversal.product).map(r=>r.trigger))];
  const text=reversal.product+" · 放量"+(reversal.direction!>0?"向上":"向下")+"突破后，观察窗 "+
    new Date(check.from*1000).toISOString()+" 起 "+check.interval+" 秒，开收变化 "+
    (reversal.change!*100).toFixed(3)+"%。方向未延续，复用前核对量价与反例。单次市场现象，不代表成交收益。";
  return {text,evidence:{domain:"shared",layer:"MEDIUM_TERM",work:v.work,signals,
    product:reversal.product,interval:check.interval,window:[check.from,check.to],
    sources:[...signals.map(ref=>"signal-"+ref),check.evidence,v.id]}};
}

export function recordReview(m:Mandate, ledger:Ledger, observation:Observation) {
  observeSignals(m,ledger,observation);
  const replays=new Set(m.work.filter(w=>w.revisit).map(w=>w.id));
  for (const v of m.views) {
    if (replays.has(v.work)) continue;
    const matchedAt=m.work.find(w=>w.original===v.id && w.hit && w.wake?.kind==="condition" &&
      JSON.stringify(w.wake)===JSON.stringify(v.next))?.hit?.close_at;
    const outcome=mature(ledger,v,observation,matchedAt);
    if (!outcome) continue;
    v.outcome=outcome;
    // A delayed candle may complete a later snapshot. Ask once, only with a complete window.
    if (outcome.status==="INCOMPLETE") continue;
    const event="outcome:"+v.id;
    if (!m.questions.some(q=>q.event===event)) m.questions.push({
      id:event,event,view:v.id,at:Date.now(),text:"到期复盘，原依据是否仍成立？"+JSON.stringify(outcome),
    });
  }
}
