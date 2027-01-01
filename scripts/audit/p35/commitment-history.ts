// Private legacy facts remain at source. No conversion to an old preregistered B or to a writable target.
import {isDeepStrictEqual as same} from "node:util";
import type {Observation} from "../../../shared/agency.ts";
import {visibleBars,volumeEvidence} from "../../../server/agency/bar-evidence.ts";
import {opportunityContext,reviewIdeas} from "../../../server/agency/opportunities.ts";
import {requireProof as check} from "../p3/native.ts";
import {fixedRoute} from "./fixed-route.ts";

export function historicalAction(){
  const {book}=fixedRoute(),{m,source}=book;
  const earlier=book.decision(401),signal=book.decision(408),follow=book.decision(410);
  const view=m.views[408],w=m.work.find(x=>x.id===view.work)!;
  const rows=book.rows(w),model=rows.filter(r=>r.kind==="model"&&r.trigger!=="intake"),last=model.at(-1)!;
  check(!view.withdrawn&&w.original===earlier.view.id&&view.action==="propose"&&w.hit&&
    !model.some(r=>r.recallSuppressed||r.status!=="received"||!r.input||!r.result||!r.usage||r.at>view.at),
    "missing proposal history");
  // This result predates the explicit intent field. Check it against the recorded version, never submit it.
  const a=JSON.parse(source.original<{text:string}>(last.result!).text);
  check(view.intent?.targets.length===1&&view.snapshot&&a.action===view.action&&a.claim===view.claim&&
    same(a.targets,view.intent.targets)&&Date.parse(a.expiresAt)===view.intent.expiresAt,"proposal terms changed");
  const obs=source.original<Observation>(view.snapshot),risk=view.risk!,item=risk.adjustments![0];
  const rules=earlier.view.next;
  check(w.wake&&same(rules.rule,w.wake.rule)&&same(rules.and,w.wake.and)&&rules.product===w.wake.product&&
    rules.rule?.metric==="close"&&rules.rule.operator==="gt"&&rules.and?.length===2&&
    rules.and[0].metric==="volume_ratio"&&rules.and[0].window===20&&rules.and[0].operator==="gt"&&
    rules.and[1].metric==="taker_buy_ratio"&&rules.and[1].operator==="gt","different test");
  const [vol,buy]=rules.and;
  const bars=visibleBars(obs.instruments.find(x=>x.product.id===w.hit!.product)!.data.bars!,obs.as_of);
  const period=obs.scope.interval;
  const closes=bars.filter(b=>b.close_at*1000>earlier.view.at&&b.close_at<=w.hit!.close_at);
  check(closes[0].close_at*1000-earlier.view.at<=period*1000&&closes.every((bar,i)=>
    bar.close_at===closes[0].close_at+period*i),"gap before trigger");
  const hits=closes.filter(bar=>{
    const quantity=volumeEvidence(bars,period,bar.close_at,obs.as_of)?.meanRatio;
    check(quantity!=null&&bar.taker_buy_ratio!=null,"missing original flow");
    return bar.c>rules.rule!.threshold&&quantity>vol.threshold&&bar.taker_buy_ratio>buy.threshold;
  });
  const hit=hits[0];
  const validGate=hit?.close_at===w.hit.close_at&&w.hit.available_at<=obs.as_of&&
    w.hit.observations?.every((x,i)=>Math.abs(x-[hit.c,volumeEvidence(bars,period,hit.close_at,obs.as_of)!.meanRatio!,
      hit.taker_buy_ratio!][i])<1e-6);
  const t=view.intent.targets[0],ctx=opportunityContext(m,w,obs);
  check(ctx&&t.stop&&t.take_profit&&item.product===t.product&&item.stop_price===t.stop&&item.take_profit===t.take_profit&&
    Number(item.price)===hit.c&&Number(item.estimate_quantity)===Number(t.quantity)&&!ctx.pending.length,
    "unverified target");
  // Exercise the deployed research price/size logic against the exact original terms.
  // Only the test mapping is new. The legacy conditional observation itself had no B.
  const test=reviewIdeas(ctx,[{id:"new",version:0,product:t.product,decision:"act",reason:"Original proposal",
    learn:"Existing close and flow confirmed",invalidIf:"Original stop and expiry",
    baseline:{side:Number(t.quantity)>0?"long":"short",entry:Number(item.price),weight:Math.abs(Number(item.weight)),
      stop:t.stop,target:t.take_profit,holdBars:view.reviewWindow!.bars,until:view.intent.expiresAt/1000,
      condition:{direction:"above",price:rules.rule.threshold,volumeOver:vol.threshold,buyerAbove:buy.threshold}}}]);
  const active=test.rows[0],quote=active?.pricing?.atEntry;
  check(!test.errors.length&&quote&&active.state==="committed","action did not reconstruct");
  const following=source.original<Observation>(follow.view.snapshot!);
  const precheck=risk.snapshot_id===obs.id&&risk.modeState?.eligible===true&&
    rows.filter(r=>r.action==="risk"&&r.kind==="tool"&&r.status==="returned").length===1;
  const result={prior:earlier.answer.action,atSignal:signal.answer.action,then:view.action,parallel:follow.answer.action,
    shownBefore:earlier.view.at<signal.view.at&&signal.view.at<w.hit.close_at*1000&&w.hit.available_at<=obs.as_of&&
      obs.as_of*1000<=last.at&&follow.work.original===signal.view.id,
    validGate,priorCloses:closes.length-1,matchingReceipts:model.length,ownerAuthored:!!w.ownerAuthored,
    uniqueReply:m.views.filter(x=>x.work===w.id).length===1,precheck,
    actionTerms:quote.lossBps>0&&Number.isFinite(quote.netRewardBps)&&quote.riskOnEquityBps>0,
    firstVersion:active.version,observedPositions:[!!obs.portfolio.positions?.length,!!following.portfolio.positions?.length],
    realDispatchInReplay:false};
  return result;
}
if(import.meta.main)console.log(historicalAction());
