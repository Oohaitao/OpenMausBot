import {reviewPublication} from "./publication-links.ts";
import { isReserveReview, type Catalog, type Discovery, type DiscoveryEvent, type InvestmentDefaults, type Mandate, type MarketContext, type Observation, type Work } from "../../shared/agency.ts";
import { assetKey, listedProduct, researchScope } from "../../shared/investment-scope.ts";
import type { Host } from "./host.ts";
import { current, enqueue, latest, question, receipt, type Ledger } from "./ledger.ts";
import { resetRecall } from "./recall-visibility.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import { memoryFailure } from "../shared-memory.ts";
import { observeSignals, priorSignals, recordReview } from "./outcome.ts";
import { factorWindows } from "./reasoning.ts";
import { CLOSE_RETRY_MS } from "./market-wakes.ts";
import { activeWork, rememberTopic, stopBranch } from "./planning.ts";
import { fingerprint, ready, shortError, type Jobs } from "./research-jobs.ts";

// 报告版本保留自己的 id。只有同一组已知来源、可见时间与影响对象相同时，才比较上次等级。
export function macroSources(e:DiscoveryEvent) {
  if(e.kind!=="news" || e.source!=="情报负责人" || !e.related?.length)return;
  const sources=e.related.map(r=>[r.source,r.ref,r.published_at,r.available_at]).sort();
  return fingerprint([sources,[...e.products].sort(),!!e.upcoming]);
}

export function freshEvents(m:Mandate,seen:Set<string>,events:DiscoveryEvent[]) {
  const latest=new Map<string,DiscoveryEvent>();
  const versions=new Set<string>();
  const version=(e:DiscoveryEvent,key:string)=>JSON.stringify([e.ref,e.id,key]);
  if(events.some(e=>e.source==="情报负责人")){
    for(const w of m.work)for(const e of w.scanEvents??[]){
      if(!seen.has(e.id))continue;
      const key=macroSources(e);
      if(!key)continue;
      const last=latest.get(key);
      if(!last || e.available_at>=last.available_at)latest.set(key,e);
      versions.add(version(e,key));
    }
  }
  const fresh:DiscoveryEvent[]=[];
  for(const e of events){
    const key=macroSources(e);
    if(key){
      // 盘中和例行巡查可能读到同一版。旧版不能倒退等级，新版允许修订或再次升级。
      const id=version(e,key),last=latest.get(key);
      if(versions.has(id) || last && e.available_at<last.available_at)continue;
      versions.add(id);
      latest.set(key,e);
      if(!e.revision && last && e.severity===last.severity)continue;
    }else if(seen.has(e.id))continue;
    seen.add(e.id);
    fresh.push(e);
  }
  return fresh;
}

function coverage(d:Discovery) {
  return "完整收盘 "+d.observed+" / "+d.eligible+
    (d.coverage.public?" · 公开行情 "+d.coverage.public.observed+" / "+d.coverage.public.eligible:"");
}

// Compare facts, never the total value marked to market. A partial reading
// leaves the previous usable fingerprint intact.
function observedState(d:Discovery,prev?:Mandate["scan"]){
  const now=d.portfolio_state,old=prev?.portfolio;
  const portfolio=now?{...now,positions:now.positions??old?.positions??null,orders:now.orders??old?.orders??null,
    position_products:now.positions?now.position_products:old?.position_products??[],
    order_products:now.orders?now.order_products:old?.order_products??[]}:old;
  if(portfolio && now)portfolio.products=[...new Set([...portfolio.position_products,...portfolio.order_products])];
  return {portfolio,observed:d.observed_available?d.observed_products:prev?.observed};
}

function changedFacts(d:Discovery,prev?:Mandate["scan"]){
  const events:DiscoveryEvent[]=[];
  const note=(kind:"portfolio"|"coverage",title:string,products:string[])=>events.push({
    kind,title,products,at:d.as_of,available_at:d.as_of,source:kind==="portfolio"?"账户原始读数":"行情仓库",
    id:fingerprint([kind,title,d.as_of,products])});
  const now=d.portfolio_state,old=prev?.portfolio;
  if(now && old){
    const fields=[];
    if(now.positions && old.positions && now.positions!==old.positions)fields.push("持仓");
    if(now.orders && old.orders && now.orders!==old.orders)fields.push("挂单");
    if(now.scope && old.scope && now.scope!==old.scope)fields.push("账户范围");
    if(now.available && !old.available)fields.push("账户读取恢复");
    if(fields.length)note("portfolio",fields.join("、")+"，请核对与上次判断的差异",[...new Set([...old.products,...now.products])]);
  }
  if(d.observed_available && prev?.observed){
    const before=new Set(prev.observed);
    const recovered=d.observed_products?.filter(k=>!before.has(k));
    if(recovered?.length)note("coverage","此前缺少完整收盘行情，现已可读取",recovered);
  }
  return events;
}

export function observationService(ledger:Ledger,host:Host,jobs:Jobs,memory?:KnowledgeBase) {
  // A quiet market may never wake the model. Read only the due candles and
  // finish the existing review without creating a new decision or subscription.
  async function reviewWindows(m:Mandate,now:number) {
    const revision=current(m);
    const fetched=new Set<string>();
    for(const v of m.views){
      const check=v.reviewWindow;
      if(!check || check.gap==="NO_BASELINE" || check.pool!==revision.profile.market?.pool || v.withdrawn || v.scenario ||
         v.outcome?.status==="MARKET_ONLY" || now<check.until*1000 || now<(check.retryAt??0))continue;
      const lookback=check.bars+2+Math.floor((now/1000-check.until)/check.interval);
      if(lookback>2000){
        if(!check.gap || check.retryAt){check.gap="WINDOW_EXPIRED";delete check.retryAt;ledger.save(m);}
        continue;
      }
      const key=JSON.stringify([check.pool,check.interval,check.products]);
      if(fetched.has(key))continue;
      fetched.add(key);
      try{
        const market=await host.tool<Observation>(m.owner!,"market",{pool:check.pool,products:check.products,
          interval:check.interval,lookback,include:["bars"],required:["bars"]});
        if(m.status!=="active" || current(m)!==revision)return;
        recordReview(m,ledger,market);
        if(!v.outcome || v.outcome.status==="INCOMPLETE"){
          const gaps=v.outcome?.findings.filter(f=>f.state==="INCOMPLETE").map(f=>f.reason);
          check.gap=gaps?.length && gaps.every(g=>g==="NO_BASELINE")?"NO_BASELINE":
            gaps?.includes("QUOTE_UNIT_CHANGED")?"QUOTE_UNIT_CHANGED":"MISSING_CLOSED_BARS";
        }
      }catch{check.gap="MARKET_READ_FAILED";}
      if(check.gap && check.gap!=="NO_BASELINE")check.retryAt=now+Math.min(check.interval,300)*1000;
      ledger.save(m);
    }
  }
  async function reviewSignals(m:Mandate,now:number) {
    const profile=current(m).profile;
    for(const v of m.views) {
      const check=v.signalReview;
      if(!check || v.withdrawn || check.pool!==profile.market?.pool || now<check.to*1000 ||
        (check.retryAt??0)>now || check.status==="observed" && !check.lessonPending)continue;
      if(check.status!=="observed") {
        const products=[...new Set(check.rows.filter(r=>!r.bar).map(r=>r.product))];
        // 同轮价格监控刚确认原窗口尚未收齐，沿用其补查时点，避免再次空读。
        const firstRetry=check.to*1000+CLOSE_RETRY_MS;
        if(now<firstRetry && products.every(product=>m.work.some(w=>w.state==="waiting" &&
          w.revision===current(m).version && w.wake?.kind==="price" && w.wake.product===product &&
          w.wakeScope?.pool===check.pool && w.wakeScope.interval===check.interval &&
          w.probeGap===product+":INCOMPLETE_WINDOW" && (w.checkedThrough??0)<check.to)))continue;
        const lookback=2+Math.floor((now/1000-check.to)/check.interval);
        if(lookback>2000) {
          if(!check.gap){check.status="incomplete";check.gap="原窗口已超出可核对范围";ledger.save(m);}
          continue;
        }
        try {
          const market=await host.tool<Observation>(m.owner!,"market",{pool:check.pool,products,
            interval:check.interval,lookback,include:["bars"],required:["bars"]});
          if(m.status!=="active" || current(m).profile!==profile)return;
          observeSignals(m,ledger,market);
          if(check.status==="incomplete")check.retryAt=now<firstRetry?firstRetry:now+Math.min(check.interval,300)*1000;
        } catch {
          check.status="incomplete";check.gap="原窗口行情读取失败，等待补齐";
          check.retryAt=now+Math.min(check.interval,300)*1000;
        }
        ledger.save(m);
      }
      if(check.lessonPending && profile.memory && memory?.state()==="ready"){
        try {
          await memory.learnSignal(m,v);
          delete check.lessonPending;
          delete check.retryAt;
          delete check.lessonError;
          delete check.lessonFailures;
        } catch(error) {
          const code=check.lessonError=memoryFailure(error);
          const failures=check.lessonFailures=(check.lessonFailures??0)+1;
          if(["gbrain_purged_content","gbrain_content_rejected","gbrain_idempotency_conflict","gbrain_fact_contested","gbrain_receipt_mismatch"].includes(code)){
            delete check.lessonPending;
            delete check.retryAt;
          }else check.retryAt=now+Math.min(6*3600_000,300_000*2**Math.min(failures-1,7));
        }
        ledger.save(m);
      }
    }
  }
  async function scope(m:Mandate,context:MarketContext) {
    const settings=host.defaults(),problem=host.settingsError?.();
    if(problem)throw new Error(problem);
    const ids=settings?.tradeList??[];
    const catalog=await host.tool<Catalog>(m.owner!,"catalog");
    const targets=researchScope(catalog,context.pool,ids,[]);
    if(context.products.length)researchScope(catalog,context.pool,ids,context.products);
    const pool=catalog.pools.find(item=>item.id===context.pool)!;
    return {ids,revision:settings?.tradeListRevision??0,markets:pool.markets,
      context:{...context,target_products:context.products.length?context.products:ids.length?targets:undefined}};
  }

  async function obtain(m:Mandate,w:Work) {
    const context=w.requestScope??w.context??current(m).profile.market;
    if(!context)return;
    const previousSnapshot=w.snapshot;
    // A legacy paper alert may have no snapshot. Never refresh account data for it.
    if(w.trigger==="paper" && !previousSnapshot)return;
    if(previousSnapshot){
      const frozen=ledger.read<Observation>(previousSnapshot);
      // A provider outage can outlast the 120s balance/FX window. Only replace input before
      // the first answer. Completed steps and historical replays stay on their original evidence.
      if(w.trigger==="paper" || w.revisit || w.scenario || w.savedReport || Date.now()<=1000*(frozen.as_of+Math.min(context.interval,120)))return frozen;
      const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="model");
      if(!last?.retry || m.receipts.some(r=>r.work===w.id && r.kind==="model" && r.status==="received") ||
         m.work.some(child=>child.parent===w.id))return frozen;
    }
    w.requestScope=context;
    const selected=await scope(m,context);
    if(!ready(m,w))return;
    if((host.defaults()?.tradeListRevision??0)!==selected.revision)throw new Error("名单已更新，请按最新范围继续");
    w.tradeListRevision=selected.revision;w.tradeList=selected.ids;w.targetMarkets=selected.markets;
    w.researchMode=context.products.length?"specific":selected.ids.length?"list":"discovery";
    const previous=m.views.find(v=>v.id===w.original);
    const focus=m.topics?.filter(t=>["active","waiting"].includes(t.status)).map(t=>t.asset)??[];
    const follows=[...(previous?.intent?.targets.map(t=>t.product)??[]),...(w.wake?.product?[w.wake.product]:[]),
      ...w.scanEvents?.flatMap(e=>e.products)??[]];
    if(focus.length && previous?.snapshot){
      const old=ledger.read<Observation>(previous.snapshot);
      for(const i of old.instruments)if(focus.includes(assetKey(i.product)))follows.push(i.product.id);
    }
    const obs=await jobs.tool<Observation>(m,w,"snapshot",{...selected.context,follow:[...new Set(follows)],
      factor_windows:context.include.includes("factors")?factorWindows(m,w):undefined});
    if(!ready(m,w))return;
    w.context=obs.scope;w.snapshot=ledger.artifact(obs);
    if(previousSnapshot){
      // The old requests remain in the ledger. Recompute the recall cutoff for the new facts.
      resetRecall(m,w);delete w.memoryRecallBudget;
      if(w.wakeEvidence)w.evidence=w.evidence?.filter(id=>id!==w.wakeEvidence);
      delete w.wakeEvidence;
      delete w.experienceRefs;delete w.experienceTokens;delete w.feedbackRef;
      delete w.signalHistory;
      receipt(m,w,{kind:"event",action:"推理重试前更新资金与行情",status:"refreshed",ref:previousSnapshot,result:w.snapshot});
    }
    const market=current(m).profile.market;
    if(!m.scan && obs.discovery && !w.once && !w.scenario && !w.revisit && context.interval===market?.interval &&
      context.products.length===market.products.length && context.products.every(k=>market.products.includes(k))) {
      m.scan={at:obs.as_of*1000,revision:selected.revision,seen:obs.discovery.events.map(e=>e.id),
        ...observedState(obs.discovery),summary:"首次观察 · "+coverage(obs.discovery)};
    }
    const prior=w.wakeScope;
    // Price-only follow-ups must not substitute new facts into the old report.
    if(prior?.include.includes("bars") && prior.products.length && (prior.interval!==obs.scope.interval ||
        prior.products.some(k=>!obs.scope.products.includes(k)))) {
      try {
        const quotes=await jobs.tool<Observation>(m,w,"market",{...prior,include:["bars"],required:["bars"]});
        if(ready(m,w))recordReview(m,ledger,quotes);
      } catch {receipt(m,w,{kind:"event",action:"原周期行情暂缺，保留到期问题",status:"waiting"});}
    }
    if(!ready(m,w))return;
    recordReview(m,ledger,obs);
    // Carry the owner's chosen short monitor window with the first prompt. Freeze at
    // the new decision cutoff. Never refresh a wallet or backfill on this read.
    if(prior && w.hit && !w.once && !w.revisit && !w.scenario && prior.pool===obs.scope.pool &&
       prior.interval!==obs.scope.interval && prior.lookback<=24 && prior.include.includes("bars") &&
       obs.scope.products.includes(w.hit.product) && prior.products.includes(w.hit.product)){
      const product=w.hit.product;
      const origin=m.views.find(v=>v.id===w.original && !v.withdrawn && v.revision===w.revision);
      const previous=origin && m.work.findLast(t=>t.parent===origin.work && t.stage==="evidence" && t.state==="done" &&
        t.inputs?.interval===prior.interval && Array.isArray(t.inputs.products) && t.inputs.products.includes(product));
      const include=prior.include.filter(k=>obs.scope.include.includes(k) && ["bars","derivatives","factors"].includes(k));
      const factorHistory=include.includes("factors")?previous?.inputs?.factorHistory:undefined;
      if(include.includes("bars"))try{
        const window=await jobs.tool<Observation>(m,w,"evidence",{products:[product],purpose:"Refresh registered monitor evidence",
          interval:prior.interval,lookback:prior.lookback,include,as_of:obs.as_of,factorHistory,frozen_only:true},w.snapshot);
        if(!ready(m,w))return;
        if(window.origin===obs.id && window.as_of===obs.as_of && window.scope.pool===prior.pool && window.scope.interval===prior.interval &&
           window.instruments.length===1 && window.instruments[0].product.id===product){
          w.wakeEvidence=ledger.artifact(window);
          (w.evidence??=[]).push(w.wakeEvidence);
        }
      }catch{receipt(m,w,{kind:"event",action:"原监控周期补证缺失，可按需重查",status:"unavailable"});}
    }
    if(w.scanEvents?.some(e=>e.kind==="signal") && !w.once && !w.revisit && !w.scenario){
      const history=priorSignals(m,w,obs);
      if(history.length)w.signalHistory=history;
    }
    if(!w.once && w.wake && context.required.includes("bars") && !obs.instruments.some(i=>i.data.bars?.length)){
      // Keep the actual trigger and its clock. This is a retry of the read, not a new time-based mandate.
      w.state="ready";
      w.retryAfter=(Math.floor(Date.now()/1000/context.interval)+1)*context.interval*1000+60000;
      w.observationOnly=true;
      delete w.snapshot;delete w.context;
      receipt(m,w,{kind:"event",action:"必看行情为空，保留原条件，下一周期补查",status:"waiting",ref:w.hit?.evidence});
    }
    ledger.save(m);
    return obs;
  }

  function scopeChanged(m:Mandate,settings:InvestmentDefaults,assets=new Set(settings.tradeList)) {
    if(m.status==="closed")return;
    const ids=settings.tradeList??[], now=Date.now();
    const reason="本人调整了交易名单，保留原件，停用旧范围的研究指令";
    const excluded=new Set<string>();
    for(const t of m.topics??[])if(ids.length && !assets.has(t.asset) && !["paused","closed"].includes(t.status)){
      rememberTopic(m,{...t,status:"paused",reason,updated:now,source:"本人名单修订 "+settings.tradeListRevision});
      excluded.add(t.id);
    }
    for(const w of m.work){
      if(w.stage || !activeWork(w) || w.revisit)continue;
      if(w.topic && excluded.has(w.topic)){
        stopBranch(m,w,reason);continue;
      }
      if(!ids.length)continue;
      const view=m.views.find(v=>v.id===w.original);
      const prior=w.snapshot??view?.snapshot;
      const original=prior?ledger.read<Observation>(prior):undefined;
      const owner=m.work.find(row=>row.id===view?.work);
      const products=[...(original?.instruments??[]),...(w.evidence??owner?.evidence??[])
        .flatMap(hash=>ledger.read<Observation>(hash).instruments)];
      const allowed=(key:string)=>products.some(i=>i.product.id===key && listedProduct(i.product,ids));
      if(w.wake && w.state==="waiting"){
        if(!w.wakeScope)continue;
        const keep=w.wakeScope.products.filter(allowed);
        if((w.wake.product && !allowed(w.wake.product)) || (w.wake.kind==="bar" && !keep.length))stopBranch(m,w,reason);
        else w.wakeScope={...w.wakeScope,products:keep,target_products:keep};
        continue;
      }
      // A broader list cannot invalidate work already inside the old list.
      // Only retire a frozen instruction if it could introduce an excluded target.
      const specific=w.requestScope?.products;
      if(w.tradeListRevision!=null && (specific?.length?specific.some(key=>!allowed(key)):
          !w.tradeList?.length || w.tradeList.some(key=>!ids.includes(key))))stopBranch(m,w,reason);
    }
    m.signalSince=now;
    m.scan={at:now,revision:settings.tradeListRevision??0,seen:[],portfolio:m.scan?.portfolio,summary:"名单已更新，等待新事实"};
    ledger.save(m);
  }

  // 正式报告和信号池共用现有轻量入口，各自推进位置，不改变完整巡查时钟。
  async function scan(m:Mandate,now:number,signalsOnly=false) {
    const revision=current(m),context=revision.profile.market,view=latest(m);
    if(!context || !m.owner || m.status!=="active" || !view || m.domain!=="investment" ||
       m.work.find(w=>w.id===view.work)?.once || (revision.profile.until && revision.profile.until<=now))return;
    const busy=()=>!signalsOnly && m.work.some(w=>!w.stage && !isReserveReview(w) && (w.state==="running" ||
      w.state==="ready" && (w.retryAfter??0)<=now && (!w.wake || w.once || w.revisit || w.scenario) ||
      w.once && w.trigger!=="ask" && w.state==="blocked"));
    if(busy())return;
    if(!signalsOnly){
      await reviewWindows(m,now);
      if(m.status!=="active" || current(m)!==revision || busy())return;
      await reviewSignals(m,now);
    }
    if(m.status!=="active" || current(m)!==revision || busy())return;
    const prior=m.scan,last=prior?.at??view.at;
    const seconds=Math.max(300,context.interval);
    const wake=signalsOnly?undefined:m.work.find(w=>w.state==="ready" && !w.stage && w.wake && !w.snapshot && !w.dependency && !w.dependencies?.length);
    const samePeriod=wake?.hit && wake.wakeScope?.pool===context.pool &&
      wake.wakeScope.interval===context.interval && wake.hit.close_at*1000>last;
    const due=!signalsOnly && (samePeriod || now>=last+seconds*1000) && (prior?.retryAfter??0)<=now;
    const defaults=host.defaults(),listVersion=defaults?.tradeListRevision??0;
    const changed=()=>m.status!=="active" || current(m).version!==revision.version || m.scan!==prior ||
      (host.defaults()?.tradeListRevision??0)!==listVersion || !!host.settingsError?.() || busy();
    let cursor=m.signalCursor??0,macroAt=prior?.macroAt;
    const watchSignals=context.include.includes("signals"),watchNews=context.include.includes("news");
    let updates:DiscoveryEvent[]=[];
    if((watchSignals || watchNews) && !host.settingsError?.()){
      try {
        const pulse=await host.tool<{cursor:number;events:DiscoveryEvent[];as_of:number;macro_at?:number}>(m.owner,"signal-events",{
          pool:context.pool,products:context.products,trade_list:defaults?.tradeList??[],signals:watchSignals,
          ...(watchNews?{macro_after:Math.floor(Math.max(last,macroAt??0)/1000),held_products:prior?.portfolio?.products??[]}:{}),
          cursor,since:Math.floor(Math.max(revision.at,m.signalSince??0)/1000)});
        if(changed())return;
        updates=pulse.events.filter(e=>e.available_at<=pulse.as_of &&
          (watchSignals && e.kind==="signal" && e.trigger_value?.wake || watchNews && e.kind==="news" && e.source==="情报负责人"));
        if(watchSignals)cursor=pulse.cursor;
        if(watchNews && pulse.macro_at && pulse.macro_at<=pulse.as_of)macroAt=pulse.macro_at*1000;
      } catch {
        // Failure of the lightweight log read must not block a due account and market scan.
        if(!due)return;
      }
    }
    if(!due && !updates.length && cursor===(m.signalCursor??0) && macroAt===prior?.macroAt)return;
    let result:Discovery|undefined,problem:string|undefined;
    let started=0,elapsedMs=0;
    if(due){
      try {
        const selected=await scope(m,context);
        started=Date.now();
        result=await host.tool<Discovery>(m.owner,"discover",{context:selected.context,after:Math.floor(last/1000),probe:true,limit:50});
        elapsedMs=Math.max(0,Date.now()-started);
      } catch(e) {problem=shortError(e);}
    }
    if(changed())return;
    const seen=new Set(prior?.seen??[]);
    const regular=result?[...changedFacts(result,prior),...result.events.filter(e=>e.kind!=="signal" && e.available_at<=result!.as_of)]:[];
    const fresh=freshEvents(m,seen,[...updates,...regular]).filter(e=>!e.revision || !reviewPublication(ledger,m,e));
    const signals=fresh.filter(e=>e.kind==="signal"), news=fresh.filter(e=>e.kind==="news");
    const macro=news.some(e=>e.source==="情报负责人");
    m.signalCursor=cursor;
    const summary=result?coverage(result)+" · "+fresh.length+" 条新线索":problem?"巡查未取到完整资料":prior?.summary??"等待常规巡查";
    m.scan={...prior,...(result?observedState(result,prior):{}),macroAt,at:result?result.as_of*1000:last,
      revision:listVersion,seen:[...seen].slice(-500),lastEvent:fresh.length?now:prior?.lastEvent,
      summary:signals.length?"盘中信号 · "+signals.map(e=>e.title).join("、"):macro?"宏观情报 · "+news.length+" 条新线索":summary,
      retryAfter:problem?now+Math.min(seconds,300)*1000:result?undefined:prior?.retryAfter,
      error:problem??(result?result.gaps.join("；")||undefined:prior?.error)};
    if(fresh.length){
      const ids=fresh.map(e=>e.source==="情报负责人"?e.id+":"+e.ref:e.id);
      const event="scan:"+fingerprint([revision.version,listVersion,ids.sort()]);
      if(!m.work.some(w=>w.event===event)){
        // Keep unrelated or historical research from absorbing a current position or signal alert.
        const focused=wake?.wake?.product;
        // 有归属的课题只合并同一根收盘的行情事实。不同场所、修订、信号、持仓仍单独处理。
        const hit=wake?.hit;
        const sameClose=hit && wake.wakeScope?.pool===context.pool && wake.wakeScope.interval===context.interval &&
          fresh.every(e=>e.kind==="market" && e.product===hit.product && e.source===hit.source &&
            e.interval===context.interval && e.at===hit.close_at && e.available_at===hit.available_at);
        const compatible=wake && !wake.observationOnly && !wake.once && !wake.revisit && !wake.scenario &&
          wake.revision===revision.version && (sameClose || !hit && !wake.topic && !wake.question &&
          (!wake.wakeScope || wake.wakeScope.pool===context.pool && wake.wakeScope.interval===context.interval) &&
          (!focused || fresh.every(e=>e.products.includes(focused))));
        const existing=compatible && wake.state==="ready"?wake:undefined;
        const task=signals.length?"Assess this signal, its window and counterevidence. Explain adoption or rejection.":
          macro?"Check the intelligence lead's publication time, affected topics and current market impact.":
          "Identify the material question raised by the observed changes and decide how to address it.";
        const w=existing??enqueue(m,event,task,{trigger:signals.length?"signal":"scan",original:view.id});
        w.scanEvents=[...w.scanEvents??[],...fresh];
        if(!existing)question(m,w,w.task,w.original);
        const pending=m.questions.filter(q=>!q.disposition && q.view===view.id && q.event==="plan:"+view.work);
        if(pending.length)w.anchors=[...new Set([...w.anchors??[],...pending.map(q=>q.id)])];
        if(news.length){
          const affected=new Set(news.flatMap(e=>e.products));
          const keys=new Set(result?.universe?.filter(p=>affected.has(p.id)).map(assetKey));
          if(view.snapshot){
            const latestFacts=ledger.read<Observation>(view.snapshot);
            for(const item of latestFacts.instruments)if(affected.has(item.product.id))keys.add(assetKey(item.product));
          }
          const topics=m.topics?.filter(t=>!["closed","paused"].includes(t.status) && keys.has(t.asset))??[];
          const anchors=topics.flatMap(t=>t.questionId?[t.questionId]:[]);
          if(anchors.length)w.anchors=[...new Set([...w.anchors??[],...anchors])];
          receipt(m,w,{kind:"event",action:"情报影响核对",status:"linked",result:ledger.artifact({news,topics:topics.map(t=>t.id)})});
        }
        if(result){
          const entry=receipt(m,w,{kind:"tool",action:"自主巡查",status:"returned",result:ledger.artifact(result),elapsedMs});
          Object.assign(entry,{startedAtMs:started});
        }
        if(signals.length)receipt(m,w,{kind:"event",action:"信号池唤醒",status:"triggered",
          ref:signals.map(e=>e.ref).join(","),result:ledger.artifact(signals)});
      }
    }
    // Cursor, seen IDs, receipts and the ready work are saved as one mandate revision.
    ledger.save(m);
  }
  return {obtain,scopeChanged,scan};
}
