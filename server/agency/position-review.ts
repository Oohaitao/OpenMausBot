import { investmentMode, type Bar, type Execution, type Mandate, type MarketHit, type Observation,
  type PositionReview, type Report, type Work } from "../../shared/agency.ts";
import { reviewBasis, reviewTarget } from "./feedback.ts";
import { proofHash } from "./independence.ts";
import { decimalEqual, heldPosition } from "./intent.ts";
import { current, enqueue, question, receipt, type Ledger } from "./ledger.ts";
import { ROLE_IDS } from "./role-bindings.ts";
import { validMarketHit } from "./market-wakes.ts";
import { isDeepStrictEqual } from "node:util";

function binding(m:Mandate,o:Observation) {
  const {version,profile}=current(m);
  return proofHash([m.id,m.owner,version,profile.agent,profile.market?.pool,o.scope.pool,
    o.portfolio.venue,o.portfolio.execution_account_id]);
}

function observedTime(prior:Report,obs:Observation,product:string,ledger:Pick<Ledger,"read">){
  const basis=reviewBasis(prior,obs);
  if(!basis || !prior.invalidation?.trim() || prior.corrections?.some(c=>c.product===product && c.effect!=="same"))return;
  if(basis.kind==="market"){
    const record=ledger.read<{decision:string;snapshot:string;observedThrough:number;interval:number;until:number;
      samples:{product:string;closes:Bar[]}[]}>(basis.evidence);
    const bars=record.samples.find(s=>s.product===product)?.closes;
    if(!prior.reviewWindow?.products.includes(product) || record.decision!==prior.id || record.snapshot!==prior.snapshot ||
      record.observedThrough>obs.as_of || record.observedThrough*1000!==basis.settledAt ||
      record.until!==prior.reviewWindow.until || record.interval!==obs.scope.interval ||
      !prior.outcome?.findings.some(f=>f.product===product && f.state==="MARKET_ONLY") ||
      !bars?.length || bars.at(-1)?.close_at!==record.until ||
      bars.some(b=>!(b.close_at<=b.available_at && b.available_at<=record.observedThrough)))return;
    return {at:record.until*1000,evidence:basis.evidence};
  }
  const signal=prior.signalReview;
  const record=ledger.read<NonNullable<Report["signalReview"]>>(basis.evidence);
  if(signal && record.from===signal.from && record.to===signal.to && proofHash(record.rows)===proofHash(signal.rows) &&
    record.rows.some(r=>r.product===product && r.observedAt && r.observedAt<=obs.as_of))
    return {at:record.to*1000,evidence:basis.evidence};
}

// A product overlap or a general refutation cannot identify a live position.
// Match the last actual risk-bearing fill, its original tool receipt and current signed lots.
function positionSource(m:Mandate,obs:Observation,product:string,ledger:Pick<Ledger,"read">){
  const {item,actual}=heldPosition(obs,product);
  if(actual==="0" || !obs.accountGrant?.account_id)return;
  const symbol=item.product.symbol;
  const view=m.views.findLast(v=>v.at<=obs.as_of*1000 && v.intent?.targets.some(t=>t.product===product) &&
    v.execution?.orders.some(o=>o.symbol===symbol && o.order));
  const grant=view?.risk?.accountGrant;
  if(!view || view.withdrawn || view.scenario || view.revision!==current(m).version || view.intent?.pool!==obs.scope.pool ||
    grant?.account_id!==obs.accountGrant.account_id ||
    !m.work.some(w=>w.id===view.work && w.state==="done" && w.revision===view.revision && !w.revisit && !w.once && !w.scenario) ||
    view.execution?.status!=="EXECUTED" || view.executions?.some(e=>e.at<=obs.as_of*1000 &&
      ["STOPPED","TAKE_PROFIT","TRIPPED","PARTIAL","PENDING"].includes(e.result.status)))return;
  const target=view.intent.targets.find(t=>t.product===product);
  const expected=target?.quantity??view.risk?.adjustments.find(a=>a.product===product)?.estimate_quantity;
  const rows=m.receipts.filter(r=>r.work===view.work && r.kind==="tool" && r.action==="实盘派单" && r.at<=obs.as_of*1000);
  if(!decimalEqual(expected,actual) || rows.length!==1 || !rows[0].result || rows[0].status!=="EXECUTED")return;
  const source=ledger.read<Execution>(rows[0].result);
  if(source.status!=="EXECUTED" || source.pool && source.pool!==obs.scope.pool ||
    !source.orders.some(o=>o.symbol===symbol && o.order && !o.protection_only &&
      (!o.product || o.product===product) && (!o.reduce || o.intent==="reduce" && o.state==="PROTECTED" && !!o.stopOrder) &&
      o.side===(actual.startsWith("-")!==o.reduce?"SELL":"BUY") && o.quantity && !decimalEqual(o.quantity,"0") &&
      view.execution?.orders.some(p=>p.order===o.order && p.symbol===symbol && p.side===o.side &&
        p.reduce===o.reduce && decimalEqual(o.quantity,p.quantity))))return;
  return {position:view.id,actual,grantRevision:grant.revision};
}

export function positionReviewEvidence(m:Mandate,prior:Report,obs:Observation,product:string,
  ledger:Pick<Ledger,"read">,trigger?:Work){
  if(prior.revision!==current(m).version || !m.work.some(x=>x.id===prior.work && x.revision===prior.revision &&
    x.state==="done" && !x.once && !x.revisit && !x.scenario))return;
  try{
    const basis=observedTime(prior,obs,product,ledger);
    const source=positionSource(m,obs,product,ledger);
    if(!basis || !source)return;
    if(!trigger)return {basis,source};
    // The research window may settle earlier than the independent breach.
    const hit=trigger.hit;
    if(!hit?.evidence || hit.product!==product || hit.close_at*1000<basis.at ||
      !m.receipts.some(r=>r.work===trigger.id && r.kind==="event" && r.status==="triggered" && r.result===hit.evidence))return;
    const record=ledger.read<{request:{context:Observation["scope"]};hit:MarketHit;observedAt:number;gaps?:string[]}>(hit.evidence);
    const {evidence,...original}=hit;
    if(!isDeepStrictEqual(original,record.hit) || record.request.context.pool!==obs.scope.pool || record.gaps?.length ||
      !validMarketHit(trigger,record.request.context,hit,record.observedAt) || hit.available_at>obs.as_of)return;
    return {basis:{...basis,at:hit.close_at*1000,trigger:evidence},source};
  }catch{return;}
}

export function linkPositionReview(m:Mandate,w:Work,v:Report,obs:Observation,ledger:Pick<Ledger,"read">,authorized:boolean){
  const {profile,version}=current(m);
  if(m.domain!=="investment" || !m.owner || m.status!=="active" || profile.agent!==ROLE_IDS.investChief ||
    version!==w.revision || v.revision!==version || v.work!==w.id || w.state!=="done" || w.riskReview ||
    w.once || w.revisit || w.scenario || w.stage || w.parent || w.manualRetry || w.trigger==="paper" ||
    m.drills?.some(d=>d.rootWork===w.id || d.reviewWork===w.id) || w.trigger==="ask" ||
    m.receipts.some(r=>r.work===w.id && ["本人要求续做","沿用原答复"].includes(r.action)) ||
    !(w.observationOnly || w.trigger==="review" || w.trigger==="research") ||
    !w.snapshot || w.snapshot!==v.snapshot || obs.origin || obs.scope.pool!==profile.market?.pool ||
    profile.until && profile.until<=Date.now())return false;
  let linked=false;
  for(const a of v.assessments??[]){
    const product=a.positionInvalidated;
    if(!product || a.result!=="refuted" || !a.refs.includes("capital"))continue;
    const prior=reviewTarget(m,a.ref);
    if(!prior || prior.at>=v.at)continue;
    const onHit=!!w.hit && a.refs.includes("trigger");
    const verified=positionReviewEvidence(m,prior,obs,product,ledger,onHit?w:undefined);
    if(!verified || verified.basis.at>v.at)continue;
    const {basis,source}=verified;
    const scope=binding(m,obs);
    const trigger=onHit?w.hit!.evidence:undefined;
    const key="risk:invalidation:"+proofHash([scope,prior.id,source.position,product,basis.evidence,trigger]);
    linked=true;
    if(m.work.some(x=>x.event===key))continue;
    const riskReview:PositionReview={...source,product,scope,prior:prior.id,discovery:v.id,evidence:basis.evidence,trigger,
      observedAt:basis.at,discoveredAt:v.at,observation:obs.id};
    const destination=w.replyTo??profile.delivery;
    // A grant change must not erase the need to review an existing holding.
    // The same invalidation remains read-only even if permission is later restored.
    const execute=authorized && !!obs.accountGrant && source.grantRevision===obs.accountGrant.revision &&
      !w.probeGap && (!destination || destination.chat>0 && destination.topic==null) &&
      investmentMode(profile,m.status,obs.accountGrant).eligible;
    const job=enqueue(m,key,"Recheck the invalidation and current position, account, ownership and protection. "+
      "Use fresh facts. Only hold, reduce, close or improve protection for this product. No added exposure. "+
      "Resolve only this question. Leave topics, monitors and other tasks intact. Use next for read-only follow-up.",{
        trigger:"risk",original:v.id,observationOnly:!execute,riskReview,tradeListRevision:w.tradeListRevision,
        context:{...obs.scope,products:[product]},replyTo:w.replyTo});
    question(m,job,job.task,v.id);
    receipt(m,job,{kind:"event",action:"Position invalidation review",status:"linked",ref:prior.id,result:basis.evidence});
  }
  return linked;
}

export function reviewScopeValid(m:Mandate,w:Work,o:Observation){
  const link=w.riskReview;
  if(!link)return true;
  if(link.scope!==binding(m,o) || !w.observationOnly && (!o.accountGrant || link.grantRevision!==o.accountGrant.revision) ||
    w.revision!==current(m).version || w.trigger!=="risk" || !o.id ||
    link.observation===o.id || o.origin || !(o.as_of*1000>=link.discoveredAt && o.fetched_at>=o.as_of) ||
    o.scope.products.length!==1 || o.scope.products[0]!==link.product ||
    ![link.prior,link.position,link.discovery].every(id=>m.views.some(v=>v.id===id && !v.withdrawn && v.revision===w.revision)))return false;
  const prior=m.views.find(v=>v.id===link.prior)!;
  if(prior.corrections?.some(c=>c.product===link.product && c.effect!=="same") ||
    prior.outcome?.evidence!==link.evidence && prior.signalReview?.evidence!==link.evidence)return false;
  try{return heldPosition(o,link.product).actual===link.actual;}catch{return false;}
}

export function confirmReview(w:Work,execution:Execution,at:number) {
  const link=w.riskReview;
  if(!link?.verifiedAt || link.confirmedAt || !Number.isSafeInteger(at) || at<link.verifiedAt || w.observationOnly ||
    execution.intent_protocol!=="position_v2" || execution.status!=="EXECUTED" ||
    execution.orders.length!==1)return;
  const [order]=execution.orders;
  if(order.product!==link.product || !["close","reduce","protect"].includes(order.intent??""))return;
  if(!order.reduce || order.remainingProtection)return;
  if(order.intent==="close"?order.state==="CLOSED" && !!order.order:
    order.intent==="protect"?order.state==="REPLACEMENT" && order.protection_only && !!order.stopOrder:
      order.state==="PROTECTED" && !!order.order && !!order.stopOrder)link.confirmedAt=at;
}
