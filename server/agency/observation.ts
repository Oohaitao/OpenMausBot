import type { Catalog, Discovery, DiscoveryEvent, InvestmentDefaults, Mandate, MarketContext, Observation, Work } from "../../shared/agency.ts";
import { assetKey, researchScope } from "../../shared/investment-scope.ts";
import type { Host } from "./host.ts";
import { current, enqueue, latest, question, receipt, type Ledger } from "./ledger.ts";
import { recordReview } from "./outcome.ts";
import { activeWork, rememberTopic, stopBranch } from "./planning.ts";
import { fingerprint, ready, shortError, type Jobs } from "./research-jobs.ts";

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

export function observationService(ledger:Ledger,host:Host,jobs:Jobs) {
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
    if(w.snapshot)return ledger.read<Observation>(w.snapshot);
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
    const obs=await jobs.tool<Observation>(m,w,"snapshot",{...selected.context,follow:[...new Set(follows)]});
    if(!ready(m,w))return;
    w.context=obs.scope;w.snapshot=ledger.artifact(obs);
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
    if(!w.once && w.wake && context.required.includes("bars") && !obs.instruments.some(i=>i.data.bars?.length)){
      w.state="waiting";
      w.wake={kind:"time",at:(Math.floor(Date.now()/1000/context.interval)+1)*context.interval*1000+60000,
        reason:"必看行情为空，下一周期再检查"};
      w.wakeScope=obs.scope;w.wakeAfter=Date.now();delete w.snapshot;delete w.context;
      receipt(m,w,{kind:"event",action:w.wake.reason,status:"waiting"});
    }
    ledger.save(m);
    return obs;
  }

  function scopeChanged(m:Mandate,settings:InvestmentDefaults) {
    if(m.status==="closed")return;
    const ids=settings.tradeList??[], now=Date.now();
    const reason="本人调整了交易名单，保留原件，停用旧范围的研究指令";
    const excluded=new Set<string>();
    for(const t of m.topics??[])if(ids.length && !ids.includes(t.asset) && !["paused","closed"].includes(t.status)){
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
      const allowed=(key:string)=>products.some(i=>i.product.id===key && ids.includes(assetKey(i.product)));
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
    m.scan={at:now,revision:settings.tradeListRevision??0,seen:[],portfolio:m.scan?.portfolio,summary:"名单已更新，等待新事实"};
    ledger.save(m);
  }

  // This is an inexpensive data probe in the host's existing sweep, never a
  // stand-alone inference loop. One event batch can wake at most one owner.
  async function scan(m:Mandate,now:number) {
    const profile=current(m).profile,context=profile.market;
    if(!context || !m.owner || m.status!=="active" || !latest(m) ||
       m.work.some(w=>!w.stage && (w.state==="running" || (w.state==="ready" && !w.wake) || w.once && w.trigger!=="ask" && w.state==="blocked" ||
         w.state==="waiting" && (!!w.dependency || !!w.dependencies?.length))))return;
    const last=m.scan?.at??latest(m)!.at;
    const seconds=Math.max(300,context.interval);
    // 同一根收盘线同时满足主动巡查和已登记的观察条件时，共用一次负责人判断。
    const wake=m.work.find(w=>w.state==="ready" && !w.stage && w.wake);
    const samePeriod=wake?.hit && wake.wakeScope?.interval===context.interval && wake.hit.close_at*1000>last;
    if((!samePeriod && now<last+seconds*1000) || (m.scan?.retryAfter??0)>now)return;
    const version=current(m).version;
    const prior=m.scan;
    try {
      const selected=await scope(m,context);
      const result=await host.tool<Discovery>(m.owner,"discover",{context:selected.context,after:Math.floor(last/1000),probe:true,limit:50});
      if(m.status!=="active" || current(m).version!==version || m.scan!==prior)return;
      const seen=new Set(prior?.seen??[]);
      const fresh=[...changedFacts(result,prior),...result.events].filter(e=>!seen.has(e.id) && e.available_at<=result.as_of);
      const summary=coverage(result)+" · "+fresh.length+" 条新线索";
      m.scan={...observedState(result,prior),at:result.as_of*1000,revision:selected.revision,seen:[...seen,...fresh.map(e=>e.id)].slice(-500),
        lastEvent:fresh.length?now:prior?.lastEvent,summary,error:result.gaps.join("；")||undefined};
      if(fresh.length){
        const event="scan:"+fingerprint([version,selected.revision,fresh.map(e=>e.id).sort()]);
        if(!m.work.some(w=>w.event===event)){
          const existing=wake?.state==="ready"?wake:undefined;
          const w=existing??enqueue(m,event,"新事实已到，请判断是否值得调查或影响了已有判断。无实质变化可安静等待。",
            {trigger:"scan",original:latest(m)?.id});
          w.scanEvents=fresh;
          if(!existing)question(m,w,w.task,w.original);
          receipt(m,w,{kind:"tool",action:"自主巡查",status:"returned",result:ledger.artifact(result)});
        }
      }
    } catch(e) {
      if(m.scan!==prior)return;
      m.scan={...prior,at:last,retryAfter:now+Math.min(seconds,300)*1000,seen:prior?.seen??[],revision:prior?.revision??0,error:shortError(e),summary:"巡查未取到完整资料"};
    }
    ledger.save(m);
  }
  return {obtain,scopeChanged,scan};
}
