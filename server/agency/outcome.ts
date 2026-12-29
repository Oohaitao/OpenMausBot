import type { Bar, Mandate, Observation, Outcome, PoolHit, Question, Report, SignalComparison, SignalReview, Work } from "../../shared/agency.ts";
import {receipt, type Ledger} from "./ledger.ts";
import {outcomeProof,type ReviewProof} from "./outcome-proof.ts";
import type {Lesson} from "./learning.ts";

function observed(b:Bar, cutoff:number, width:number) {
  return b.close_at===b.t+width && b.close_at<=cutoff && b.close_at<=b.available_at && b.available_at<=cutoff &&
    Number.isFinite(b.c) && b.c>0;
}

export type QuestionDisposition = "disposed" | "answered" | "inconclusive" | "missing_evidence" |
  "owner_pending" | "obligation_pending" | "domain_restricted" | "unresolved";
type Assessment = NonNullable<Report["assessments"]>[number];

/** No mutation or inferred answers. Read the late obligations again at commit. */
export function questionDisposition(m:Mandate,q:Question,reviewer?:Work,assessment?:Assessment,proof?:ReviewProof):
    {kind:QuestionDisposition;canClose:boolean;reason:string;review?:string} {
  if(q.disposition || q.state==="answered" || q.state==="abandoned" || q.state==="merged")
    return {kind:"disposed",canClose:false,reason:"The original question was already disposed."};
  if(!q.view || q.event!=="outcome:"+q.view)
    return {kind:"unresolved",canClose:false,reason:"The question has no matching outcome record."};
  const valid=(v:Report)=>!v.withdrawn && !v.scenario && !v.corrections?.some(c=>c.effect!=="same");
  const view=m.views.find(v=>v.id===q.view && valid(v));
  if(!view?.outcome?.evidence || view.outcome.status!=="MARKET_ONLY")
    return {kind:"missing_evidence",canClose:false,reason:"The market outcome is incomplete or its evidence is missing."};
  const matches=(a:Assessment)=>a.ref===q.id || a.ref===q.view;
  const settled=view.outcome.assessedAt;
  const review=assessment?undefined:m.views.findLast(v=>
    v.at>view.at && v.at>=settled && v.at>=q.at && v.assessments?.some(matches));
  const latest=assessment??review?.assessments?.findLast(matches);
  if(!latest)return {kind:"owner_pending",canClose:false,reason:"The settled outcome still needs the owner's explicit assessment."};
  const pending=(kind:QuestionDisposition,reason:string)=>({kind,canClose:false,reason,review:review?.id});
  if(!matches(latest) || review && (!valid(review) || review.assessments!.filter(matches).length!==1))
    return pending("missing_evidence","The last assessment is invalid or ambiguous.");
  if(latest.result==="inconclusive")return pending("inconclusive","The assessment is inconclusive and must remain open.");
  // The discovery is committed before its separately scoped position review
  // exists. Never let this same report dispose the obligation it introduces.
  if(assessment?.result==="refuted" && assessment.positionInvalidated && assessment.refs.includes("capital"))
    return pending("obligation_pending","This assessment introduces a separate position review.");
  if(m.work.some(w=>w.id!==reviewer?.id && w.state!=="done" && w.state!=="cancelled" &&
    (w.question===q.id || w.anchors?.includes(q.id) || w.alsoTriggered?.some(a=>a.question===q.id) ||
      w.riskReview?.prior===view.id || w.linkedViews?.includes(view.id) ||
      w.original===view.id && (w.riskReview || w.wake || w.trigger==="risk"))))
    return pending("obligation_pending","A separate obligation linked to this outcome is still open.");
  try{
    const error=proof?outcomeProof(m,q,view,latest,review,reviewer,proof):"original";
    if(error==="domain")return pending("domain_restricted","The assessment includes paper, reconstructed or unverified sources.");
    if(error==="scope")return pending("domain_restricted","The original revision, product, scope or review cutoff does not match.");
    if(error==="reference")return pending("missing_evidence","Cite the matching reviewResult or the observed bars for the original window.");
    if(error==="receipt")return pending("missing_evidence","The original assessment receipt is missing or inconsistent.");
    if(error)return pending("missing_evidence","The original decision or market evidence cannot be verified.");
    return {kind:"answered",canClose:true,review:review?.id,reason:"The original outcome and explicit assessment are verified."};
  }catch{
    return pending("missing_evidence","An original could not be read or verified.");
  }
}

/** A change in a quoted price can test a claim. It is never an account return. */
export function mature(ledger:Ledger, v:Report, next:Observation, matchedAt?:number):Outcome|undefined {
  if (!v.snapshot || v.scenario || v.withdrawn || v.reviewWindow?.gap==="NO_BASELINE" ||
      (v.outcome && (v.outcome.status!=="INCOMPLETE" || v.outcome.findings.every(f=>
        f.state==="MARKET_ONLY" || f.reason==="NO_BASELINE" || f.reason==="NO_CLOSE_BEFORE_DUE"))))return;
  const c=v.next, now=next.as_of, width=next.scope.interval;
  // Wake times are milliseconds. Market evidence uses UTC seconds.
  const due=v.reviewWindow?.until??Math.min(c.kind==="time" ? c.at??Infinity : Infinity, c.deadline??Infinity, c.kind==="condition" && matchedAt?matchedAt*1000:Infinity)/1000;
  if (now<due && c.kind!=="bar" && c.kind!=="price") return;
  const prior=ledger.read<Observation>(v.snapshot);
  if (prior.scope.pool!==next.scope.pool || prior.scope.interval!==width || !prior.scope.include.includes("bars")) return;
  const window=v.reviewWindow;
  if(window && (window.pool!==next.scope.pool || window.interval!==width || window.until%width!==0 ||
    !window.products.every(p=>prior.instruments.some(i=>i.product.id===p) && next.scope.products.includes(p))))return;
  const start=Math.max(prior.as_of,v.at/1000);
  if (now<=start) return;
  // A decision at 10:23 observes the 11:00 close, even though that bar opened at 10:00.
  const first=(Math.floor(start/width)+1)*width;
  const series=new Map(next.instruments.map(item=>[item.product.id,
    (item.data.bars??[]).filter(b=>b.close_at>=first && observed(b,now,width))]));
  let end=due;
  if (!v.reviewWindow && c.kind==="bar") end=Math.min(end,first);
  if (!v.reviewWindow && c.kind==="price" && c.product && c.price!=null && c.direction) {
    const hit=series.get(c.product)?.find(b=>c.direction==="above"?b.c>=c.price!:b.c<=c.price!);
    if (hit) end=Math.min(end,hit.close_at);
  }
  if (now<end) return;
  const until=Math.floor(end/width)*width;
  const expected=Math.max(0,1+(until-first)/width);
  const findings:Record<string,unknown>[]=[];
  const samples:{product:string;baseline?:Bar;closes:Bar[]}[]=[];
  for (const prev of prior.instruments) {
    const product=prev.product.id;
    const last=prev.data.bars?.findLast(b=>observed(b,prior.as_of,width));
    const rows=series.get(product)?.filter(b=>b.close_at<=until)??[];
    samples.push({product,baseline:last,closes:rows});
    if(last?.quote_unit && rows.some(b=>b.quote_unit && b.quote_unit!==last.quote_unit)){
      findings.push({product,state:"INCOMPLETE",expected,observed:rows.length,first,until,reason:"QUOTE_UNIT_CHANGED"});
      continue;
    }
    if (!last || !expected || rows.length!==expected || rows.some((b,i)=>b.close_at!==first+i*width)) {
      findings.push({product,state:"INCOMPLETE",expected,observed:rows.length,first,until,
        reason:!last?"NO_BASELINE":!expected?"NO_CLOSE_BEFORE_DUE":"MISSING_CLOSED_BARS"});
      continue;
    }
    const pct=rows.map(b=>b.c/last.c-1);
    findings.push({product,from:last.close_at,to:until,observations:rows.length,interval:width,
      source:rows.at(-1)?.source,unit:rows.at(-1)?.quote_unit,visible:Math.max(...rows.map(row=>row.available_at)),
      marketChange:pct.at(-1),lowestClose:Math.min(...pct),highestClose:Math.max(...pct),
      realizedReturn:null,state:"MARKET_ONLY",costs:"NO_EXECUTION",actualFill:null});
  }
  const complete=findings.length>0 && findings.every(f=>f.state==="MARKET_ONLY");
  if (!complete && v.outcome && (JSON.stringify(v.outcome.findings)===JSON.stringify(findings) ||
      v.outcome.findings.some(f=>f.state==="MARKET_ONLY" && !findings.some(n=>n.product===f.product && n.state==="MARKET_ONLY"))))return;
  const evidence=ledger.artifact({snapshot:v.snapshot,decision:v.id,observedThrough:now,interval:width,first,until,samples});
  return {evidence,assessedAt:now*1000,baseline:"以原快照最后可见收盘价为基准，仅比较后续收盘价变化。未核算账户收益。",
    findings,status:complete?"MARKET_ONLY":"INCOMPLETE"};
}

function breakoutDirection(hit:PoolHit) {
  const moves=hit.signals_triggered.flatMap(s=>{
    const value=(s.value as {measure?:number}|null)?.measure;
    return s.metric==="volume_breakout" && value && Number.isFinite(value)?[Math.sign(value)]:[];
  });
  return moves.every(sign=>sign===moves[0])?moves[0]:undefined;
}

// 只有同一委托、产品、规则版本、实际命中成员及市场环境才可对照。
// 取判断后首个完整周期，各窗口只计一次，和订单收益分开。
export function priorSignals(m:Mandate,w:Work,obs:Observation):SignalComparison[] {
  const result:SignalComparison[]=[];
  const members=(hit:PoolHit)=>hit.signals_triggered.map(s=>s.signal_id).sort((a,b)=>a-b).join(",");
  for(const event of w.scanEvents??[]){
    const hit=event.trigger_value;
    if(event.kind!=="signal" || !event.ref || !hit?.wake || !hit.rule_version || event.available_at>obs.as_of)continue;
    const direction=breakoutDirection(hit);
    for(const product of event.products){
      const comparison:SignalComparison={trigger:event.ref,product,adopted:0,rejected:0,joint:0,pending:0,missing:0,
        repeated:0,observed:0,directional:0,continued:0,reversed:0};
      const windows=new Set<number>();
      for(const v of m.views){
        const check=v.signalReview;
        if(!check || v.withdrawn || v.scenario || v.at>obs.as_of*1000 || check.pool!==obs.scope.pool ||
           check.interval!==obs.scope.interval)continue;
        const prior=m.work.find(t=>t.id===v.work);
        if(!prior || prior.once || prior.revisit)continue;
        for(const row of check.rows){
          if(row.product!==product || row.poolId!==hit.pool_id || row.trigger===event.ref || row.direction!==direction)continue;
          const other=prior.scanEvents?.find(e=>e.id===row.event)?.trigger_value;
          if(!other || other.rule_version!==hit.rule_version || other.source!==hit.source || other.regime!==hit.regime ||
             other.regime_period!==hit.regime_period || members(other)!==members(hit))continue;
          const separate=v.uses.some(u=>u.ref==="trigger.news");
          const count=prior.scanEvents?.filter(e=>!separate || e.kind!=="news").length;
          const vote=count===1?v.uses.find(u=>u.ref==="trigger")?.use:undefined;
          if(vote==="adopt")comparison.adopted++;
          else if(vote==="reject")comparison.rejected++;
          else comparison.joint++;
          if(check.to>obs.as_of){comparison.pending++;continue;}
          if(!row.bar || row.change==null || !row.observedAt || row.observedAt>obs.as_of){comparison.missing++;continue;}
          if(windows.has(check.from)){comparison.repeated++;continue;}
          windows.add(check.from);
          comparison.observed++;
          if(!direction)continue;
          comparison.directional++;
          if(direction*row.change>0)comparison.continued++;
          if(direction*row.change<0){
            comparison.reversed++;
            comparison.counterexample={view:v.id,trigger:row.trigger,from:check.from,to:check.to,change:row.change,source:row.source};
          }
        }
      }
      if(comparison.adopted+comparison.rejected+comparison.joint)result.push(comparison);
    }
  }
  return result;
}

/** Freeze the first full period after the decision. No later wake condition
 * or missing bar can move the endpoint to a more favourable candle. */
export function signalWindow(w:Work,v:Report,obs:Observation):SignalReview|undefined {
  if(w.once || w.revisit || w.scenario)return;
  const rows:SignalReview["rows"]=[];
  for(const event of w.scanEvents??[]) {
    const hit=event.trigger_value;
    if(event.kind!=="signal" || !hit?.wake || !event.ref || event.available_at>obs.as_of)continue;
    const direction=breakoutDirection(hit);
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
  const signals=[...new Set(check.rows.filter(r=>r.product===reversal.product && r.direction===reversal.direction).map(r=>r.trigger))];
  const text=reversal.product+" · high-volume "+(reversal.direction!>0?"upside":"downside")+
    " breakout reversed. From "+new Date(check.from*1000).toISOString()+" over "+check.interval+"s, open-to-close change "+
    (reversal.change!*100).toFixed(3)+"%. Check volume, price and counterexamples before reuse. Single market event only, no realized return.";
  return {text,evidence:{domain:"shared",layer:"MEDIUM_TERM",work:v.work,signals,
    product:reversal.product,interval:check.interval,window:[check.from,check.to],
    sources:[...signals.map(ref=>"signal-"+ref),check.evidence,v.id]}};
}

// Preserve the original settlement. A later version of a close is separate evidence, never a new sample.
function revisedOutcome(m:Mandate,ledger:Ledger,v:Report,obs:Observation,series:Map<string,Map<number,Bar>>){
  const settled=v.outcome,window=v.reviewWindow;
  if(!window || !settled?.evidence || settled.status!=="MARKET_ONLY" || window.pool!==obs.scope.pool ||
      window.interval!==obs.scope.interval || settled.assessedAt>=obs.as_of*1000 || v.withdrawn)return;
  const late=window.products.some(product=>{
    const bars=series.get(product);
    if(!bars)return false;
    // The reference close may be older than the bar preceding the window (e.g. a market break).
    const from=settled.findings.find(f=>f.product===product)?.from;
    const baseline=typeof from==="number"?bars.get(from):undefined;
    if(baseline && baseline.available_at*1000>v.at)return true;
    for(let i=0;i<window.bars;i++){
      const updated=bars.get(window.until-i*window.interval);
      if(updated && updated.available_at*1000>=settled.assessedAt)return true;
    }
    return false;
  });
  if(!late)return;
  let basis:{samples:{product:string;baseline?:Bar;closes:Bar[]}[]};
  try{basis=ledger.read<typeof basis>(settled.evidence);}
  catch{window.gap="SETTLEMENT_EVIDENCE_UNAVAILABLE";return;}
  for(const {product,baseline,closes} of basis.samples){
    for(const original of baseline?[baseline,...closes]:closes){
      const later=series.get(product)?.get(original.close_at);
      if(!later || later.available_at<original.available_at || !observed(later,obs.as_of,window.interval) ||
          later.c===original.c && later.source===original.source && later.quote_unit===original.quote_unit)continue;
      const event=["outcome-revision",v.id,product,later.close_at,later.available_at,later.c,later.source,later.quote_unit].join(":");
      if(m.questions.some(q=>q.event===event))continue;
      const evidence=ledger.artifact({basis:settled.evidence,product,original,later,asOf:obs.as_of,interval:window.interval,
        role:original===baseline?"baseline":"close"});
      (v.corrections??=[]).push({product,close:later.close_at,at:obs.as_of,evidence,effect:"changed"});
      m.questions.push({id:event,event,view:v.id,state:"investigating",at:Date.now(),
        text:(original===baseline?"原判断基准价":"复盘所用行情")+"已修订。对照原件复核结论，不重复计入独立样本。"});
      for(const k of m.knowledge)if(!k.withdrawn && (k.view===v.id || k.evidence?.sources.includes(v.id)))k.reviewRequired=evidence;
      const w=m.work.find(item=>item.id===v.work);
      if(w)receipt(m,w,{kind:"event",action:"复盘行情更正",ref:v.id,status:"changed",result:evidence});
    }
  }
}

// Compare only the actual close used for that trigger. Never replace a historical observation.
export function reviewRevisions(m:Mandate,ledger:Ledger,observation:Observation) {
  const series=new Map(observation.instruments.map(i=>[i.product.id,new Map(i.data.bars?.map(b=>[b.close_at,b]))]));
  for(const v of m.views)revisedOutcome(m,ledger,v,observation,series);
  for(const w of m.work) {
    const {hit,wake,wakeScope}=w;
    if(!hit || !wake || !wakeScope || w.once || w.revisit || w.scenario ||
        wakeScope.pool!==observation.scope.pool || wakeScope.interval!==observation.scope.interval)continue;
    const bar=series.get(hit.product)?.get(hit.close_at);
    if(!bar || !observed(bar,observation.as_of,wakeScope.interval) || bar.available_at<hit.available_at)continue;
    const v=m.views.find(view=>view.work===w.id && !view.withdrawn);
    if(!v)continue;
    const triggers=[w,...(w.alsoTriggered??[]).flatMap(t=>m.work.filter(a=>a.id===t.work && a.hit))];
    const checks=triggers.map(a=>{
      const condition=a.wake!;
      let match:boolean|undefined;
      if(condition.kind==="price" && condition.price!=null)
        match=condition.direction==="above"?bar.c>=condition.price:bar.c<=condition.price;
      else if(condition.rule?.metric==="close" && !condition.and?.length) {
        const n=condition.rule.threshold;
        match={gt:bar.c>n,gte:bar.c>=n,lt:bar.c<n,lte:bar.c<=n}[condition.rule.operator];
      } else if(condition.kind==="bar")match=true;
      return {work:a.id,condition,original:a.hit,match};
    });
    const priceChanged=checks.some(c=>c.match!=null && c.original?.observed!==bar.c);
    if(bar.available_at===hit.available_at && !priceChanged && (!hit.source || hit.source===bar.source))continue;
    const event=["revision",w.id,hit.product,hit.close_at,bar.c,bar.available_at,bar.source].join(":");
    if(m.questions.some(q=>q.event===event))continue;
    const effect=checks.some(c=>c.match===false)?"changed":checks.some(c=>c.match==null)?"unknown":"same";
    const evidence=ledger.artifact({product:hit.product,interval:wakeScope.interval,condition:wake,checks,
      original:hit,later:bar,asOf:observation.as_of,effect,decision:"保留原判断，后到版本仅供复查"});
    (v.corrections??=[]).push({product:hit.product,close:hit.close_at,at:observation.as_of,evidence,effect});
    m.questions.push({event,id:event,view:v.id,state:"investigating",at:Date.now(),
      text:"原触发行情有修订，核对原判断与依赖的经验。原值 "+hit.observed+"，后见收盘 "+bar.c+
        "，首次可见时间从 "+hit.available_at+" 变为 "+bar.available_at+"，条件 "+effect+"。"});
    if(effect!=="same" || priceChanged || hit.source && hit.source!==bar.source)for(const k of m.knowledge)
      if(!k.withdrawn && (k.view===v.id || k.id===v.knowledge || k.evidence?.sources.includes(v.id)))k.reviewRequired=evidence;
    receipt(m,w,{kind:"event",action:"后到行情复核",ref:v.id,status:effect,result:evidence});
  }
}

export function recordReview(m:Mandate, ledger:Ledger, observation:Observation) {
  reviewRevisions(m,ledger,observation);
  observeSignals(m,ledger,observation);
  const replays=new Set(m.work.filter(w=>w.revisit).map(w=>w.id));
  for (const v of m.views) {
    if (replays.has(v.work) || v.reviewWindow && (v.reviewWindow.interval!==observation.scope.interval ||
      !v.reviewWindow.products.every(p=>observation.scope.products.includes(p)))) continue;
    const matchedAt=m.work.find(w=>w.hit && w.wake?.kind==="condition" &&
      w.wakeScope?.pool===observation.scope.pool && w.wakeScope.interval===observation.scope.interval &&
      (w.linkedViews?.includes(v.id) || w.original===v.id && JSON.stringify(w.wake)===JSON.stringify(v.next)))?.hit?.close_at;
    const outcome=mature(ledger,v,observation,matchedAt);
    if (!outcome) continue;
    v.outcome=outcome;
    const initial=m.work.find(w=>w.id===v.work);
    if(initial && outcome.evidence)receipt(m,initial,{kind:"event",action:"到期市场对照",
      status:outcome.status==="MARKET_ONLY"?"settled_market":"incomplete",ref:v.id,result:outcome.evidence});
    // A delayed candle may complete a later snapshot. Ask once, only with a complete window.
    if (outcome.status==="INCOMPLETE") {
      if(v.reviewWindow && outcome.findings.length && outcome.findings.every(f=>f.state==="MARKET_ONLY" || f.reason==="NO_BASELINE")){
        v.reviewWindow.gap="NO_BASELINE";
        delete v.reviewWindow.retryAt;
      }
      continue;
    }
    if(v.reviewWindow){delete v.reviewWindow.gap;delete v.reviewWindow.retryAt;}
    const event="outcome:"+v.id;
    if (!m.questions.some(q=>q.event===event)) m.questions.push({
      id:event,event,view:v.id,at:Date.now(),text:"到期复盘 · 原判断与失效条件是否仍成立？核对当时可见证据与后来结果。",
    });
  }
}
