/** In-process planning from a guarded frame. No storage, host, owner ID or execution capability. */
import {ensure,hash,type Setup} from "./site.ts";
import type {Mandate,MarketContext,Observation,Report,Work,Bar} from "../../../shared/agency.ts";
import {enqueue,receipt,type WorkClock} from "../../../server/agency/ledger.ts";
import {monitorAccess,monitorOptions,monitorNotice,prepareMonitors,preparePlan} from "../../../server/agency/planning.ts";
import {modelAction,scheduleCondition,scheduleTime,type Judgment} from "../../../server/agency/reasoning.ts";
import {checkReportReferences} from "../../../server/agency/references.ts";
import {currentMarketWatch} from "../../../server/agency/monitor-policy.ts";

const instant=(s:Setup)=>s.frame.market.asOf*1000;
function observation(s:Setup):Observation{
  const {frame:f,site:c}=s,product=c.saved.tradeList![0],market=f.market;
  const [venueMarket,venue,kind,symbol]=product.split("/");
  ensure(f.interval===900 && product==="CRYPTO/binance/PERPETUAL/BTCUSDT","Scope changed");
  const scope:MarketContext={pool:f.version,products:[product],interval:f.interval,lookback:market.bars15m.length,include:["bars"],required:["bars"]};
  const bars:Bar[]=market.bars15m.map((row:Record<string,string>,i:number)=>{
    const flow=market.flow15m[i];
    ensure(row.start===flow.start && row.end===flow.end && flow.end<=market.asOf,"Invalid closed pair");
    return {t:flow.start,close_at:flow.end,available_at:flow.end,flow_available_at:flow.end,session:"UTC",
      o:Number(row.open),h:Number(row.high),l:Number(row.low),c:Number(row.close),v:Number(row.volume),q:Number(row.quote),
      taker_buy_volume:Number(flow.buy),taker_sell_volume:Number(flow.sell),source:"binance"};
  });
  return {id:hash(market),as_of:market.asOf,fetched_at:market.asOf,scope,origin:"reconstructed_closed_bar",
    portfolio:{status:"UNAVAILABLE",accounts:[],blockers:["READ_ONLY_REPLAY"]},
    instruments:[{product:{id:product,market:venueMarket,venue,kind,symbol,currency:"USDT"},closed:bars.length,
      requested:bars.length,gaps:0,missing:[],data:{bars},fx:null,units:{price:"USDT",volume:"BTC"}}]};
}

export function planningSession(s:Setup){
  let seq=0,at=instant(s),obs=observation(s);
  const clock:WorkClock={now:()=>at,id:()=>hash([s.frame.version,s.frame.market.start,at,++seq]).slice(0,20)};
  const m:Mandate={id:clock.id(),domain:"investment",created:at,updated:at,status:"active",
    revisions:[{version:s.frame.revision,at,reason:"Historical review",profile:{...s.frame.profile,style:s.frame.profile.style??undefined,
      memory:false,executionPolicy:"observe",market:obs.scope}}],
    questions:[],work:[],views:[],receipts:[],attachments:[],studies:[],knowledge:[]};
  const w=enqueue(m,"warmup","Review the closed market.",{observationOnly:true,tradeList:s.site.saved.tradeList,
    tradeListRevision:s.site.saved.tradeListRevision,context:obs.scope,targetMarkets:["CRYPTO"],state:"running"},clock);
  const known=new Set(["market"]);
  function advance(next:Setup){
    ensure(next.index===s.index && instant(next)>=at && next.frame.version===s.frame.version &&
      next.frame.revision===s.frame.revision && next.site.route.settings===s.site.route.settings,"Clock drift");
    at=instant(next);obs=observation(next);
  }
  function policy(job:Work){
    const access=monitorAccess(m,job,obs,[],at);
    return {...monitorOptions(m.work,access,job.correction?.monitorConflict),superseded:monitorNotice(job.supersededMonitors)};
  }
  function opening(){
    const topic=m.topics?.[0];
    const timer=m.work.find(j=>j.state==="waiting" && j.trigger==="review");
    const watch=m.work.find(j=>j.state==="waiting" && j.wake && j.trigger!=="review");
    ensure(topic?.version===1 && timer?.wake?.at && watch?.wake && watch.topic===topic.id &&
      watch.topicVersion===1 && watch.question===topic.questionId && m.topics?.length===1 &&
      timer.wake.at>at && timer.wake.at<s.frame.market.start*1000+75*60000 && timer.wake.at%60000===0,"No open question and review");
    return {timer,watch,topic};
  }
  function describe(job:Work){
    return {monitorPolicy:policy(job),topics:m.topics?.map(t=>({id:t.id,version:t.version,question:t.question,asset:t.asset,
      hypothesis:t.hypothesis,counter:t.counter,invalidation:t.invalidation,status:t.status,reviewAt:scheduleTime(t.reviewAt)})),
      monitors:m.work.filter(j=>j.wake && j.state==="waiting" && currentMarketWatch(m.topics,j))
        .map(j=>({id:j.id,topic:j.topic,topicVersion:j.topicVersion,condition:scheduleCondition(j.wake!)}))};
  }
  function amend(job:Work,text:string){
    const p=modelAction({text},"investment");
    ensure(p.kind==="plan" && p.topics.length===1 && p.topics[0].id===m.topics?.[0].id &&
      !p.questions.length && !p.changes.length && p.topics[0].refs.includes("market") &&
      p.topics[0].revision && p.topics[0].hypothesis && !p.topics[0].reviewAt,"Invalid topic update");
    const apply=preparePlan(m,job,p,known,obs,[],[],undefined,clock);
    apply();
    ensure(m.topics![0].work===job.id,"Topic change deferred");
    return p;
  }
  function project(job:Work,p:Judgment){
    ensure(["wait","unresolved"].includes(p.action) && !p.targets.length && !p.changes.length &&
      !p.paperExperiment && !p.ownerCorrection && !p.experience && !p.retireSkills?.length &&
      (p.next.kind!=="none" || p.action!=="wait") && /[\u4e00-\u9fff]/.test(p.claim) &&
      p.uses.some(u=>u.ref==="market" && u.reason.trim()),"Out of observation scope");
    checkReportReferences(m,job,p,known);
    const apply=preparePlan(m,job,p,known,obs,[],[],undefined,clock);
    const schedule=prepareMonitors(m,job,p,obs,[],apply,clock);
    schedule.validate(at);
    return (key:string)=>{
      const {action,thesis,counter,change,invalidation,claim,uses,waitReview}=p;
      const view:Report={id:key,work:job.id,at,revision:job.revision,action,thesis,counter,change,invalidation,claim,uses,...waitReview && {waitReview},next:schedule.next};
      apply(key);m.views.push(view);job.state="done";job.finished=at;
      receipt(m,job,{kind:"event",action:"Read-only review",status:"recorded",ref:key},clock);
      schedule(key,at);
      return view;
    };
  }
  function review(timer:Work){
    ensure(timer.wake?.at===at && timer.state==="waiting" && timer.trigger==="review","Wrong timed review");
    Object.assign(timer,{state:"running",wakeCause:"time",targetMarkets:w.targetMarkets,tradeList:w.tradeList,context:obs.scope});
    receipt(m,timer,{kind:"event",action:"Timed review",status:"triggered",ref:timer.original},clock);
  }
  return {m,w,advance,clock,policy,opening,describe,amend,project,review,visible:()=>obs};
}
export function report(text:string){
  const p=modelAction({text},"investment");
  ensure(p.kind==="report" && p.thesis && p.counter && p.invalidation && p.change,"Incomplete report");
  return p;
}
