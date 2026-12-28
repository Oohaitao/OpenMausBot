import { investmentMode, liveReadOnlyConflicts, riskLabel, styleNames } from "../../../shared/agency";
import { useEffect, useState } from "react";
import { ArrowUpRight, RefreshCw, ScanLine } from "lucide-react";
import type { Catalog, Desk, MarketContext, Observation, Pool, Product, Summary } from "../../../shared/agency";
import { detailHref, get, kind, PageList, Raw, stamp, state, subject, verdicts } from "./common";
import { listedProducts, marketDirectory } from "../../../shared/investment-scope";
import { MyUniverse, poolName, productName, searchText, TopicList } from "./Universe";
import { newScope } from "./Edit";
import { RiskReasons, triggerDetail } from "./Evidence";
import {LiveMode,executionLabels,useLive} from "./LiveControls";
import {NewsStatus} from "../quant/NewsHealth";
import "./trade.css";

type Balance=Observation["portfolio"];
type Quote=Pick<Observation,"as_of"|"instruments">;
type Draft=(goal:string,market:MarketContext,existing?:Summary,evidence?:Product)=>void;
type Controls={desk:Desk;change:(id:string,version:number,action:"pause"|"resume")=>void;create:Draft;configure:()=>void;start:(goal:string,market:MarketContext)=>void;busy:boolean};
const decimals=new Intl.NumberFormat("en-US",{maximumFractionDigits:8});
function num(x:unknown,usd=false){
  if(x==null || x==="" || !Number.isFinite(Number(x)))return "—";
  return usd?Number(x).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):decimals.format(Number(x));
}
function moment(t:unknown){return t?stamp(Number(t)*1000):"时间未知";}
const intervals=[[60,"1分"],[180,"3分"],[300,"5分"],[900,"15分"],[3600,"1时"],[14400,"4时"],[86400,"日线"]] as const;
function useRead<T>(path:string,body?:object,refresh=0,period=0) {
  const key=JSON.stringify(body);
  const [result,set]=useState<{key?:string;value?:T;error?:boolean}>({});
  useEffect(()=>{
    let active=true,running=false;
    const run=async()=>{
      if(running)return;
      running=true;
      try{
        const value=await get<T>(path,key?JSON.parse(key):undefined);
        if(active)set({key,value});
      }catch{if(active)set({key,error:true});}
      finally{running=false;}
    };
    const visible=()=>{if(!document.hidden)void run();};
    visible();
    const timer=period?setInterval(visible,period):undefined;
    document.addEventListener("visibilitychange",visible);
    return ()=>{active=false;clearInterval(timer);document.removeEventListener("visibilitychange",visible);};
  },[key,path,refresh,period]);
  return result.key===key?result:{};
}

const sides:Record<string,string>={LONG:"多头",SHORT:"空头",BOTH:"单向",BUY:"买入",SELL:"卖出"};
function OrderLine({r}:{r:Record<string,unknown>}) {
  const position=sides[String(r.position_side)];
  return <>
    <strong>{String(r.venue_symbol)} · {sides[String(r.side)]??"方向未返回"} {position} · {r.close_position?"全部平仓":"剩余 "+num(r.quantity)}</strong>
    <span>{r.order_scope==="ALGO"?"条件单":"普通挂单"} · {String(r.order_type??r.price_kind)}
      {r.trigger_price!=null && " · 触发价 "+num(r.trigger_price)}
      {Number(r.price)>0 && " · 委托价 "+num(r.price)}
      {r.reduce_only===true && " · 只减仓"}</span>
  </>;
}

function Account({pool,snapshot}:{pool:Pool;snapshot?:string}){
  const [live,show]=useState<Balance>(),[busy,reading]=useState(false),[failed,fail]=useState(false);
  const {value:stored,error}=useRead<{portfolio:Balance|null}>("frozen-balance",{pool:pool.id,snapshot});
  const frozen=stored?.portfolio;
  const p=live && (!frozen || Number(live.balance_received_at??0)>=Number(frozen.balance_received_at??0))?live:frozen;
  const refresh=async()=>{
    reading(true);fail(false);
    try { show(await get<Balance>("balance",{pool:pool.id})); }
    catch {fail(true);}
    finally { reading(false); }
  };
  const controls=<div className="tx-line"><small role="status" aria-atomic="true">
    {failed?"刷新失败，保留上次数据":error && !live?"账本读取失败":p?live===p?"交易所手动读取":"最近判断的资金快照":stored?"暂无资金快照":"读取已保存的资金快照…"}
    </small><button type="button" disabled={busy} onClick={()=>void refresh()}><RefreshCw/>{busy?"读取中…":"刷新账户"}</button></div>;
  if(!p)return controls;
  const fields=[["账户权益","equity"],["可用资金","available"],["初始保证金","margin"]];
  const pnl=p.venue_reported_unrealized_pnl;
  const byCurrency=Object.entries((p.um_unrealized_pnl_by_currency??{}) as Record<string,string>);
  return <section className="tx-balance">{controls}
    <div className="tx-metrics">{fields.map(([name,key])=><div key={key}><small>{name} · USD</small><strong>{num(p["venue_reported_"+key],true)}</strong></div>)}
      <div>{pnl!=null?<><small>未实现盈亏 · USD</small><strong>{num(pnl,true)}</strong></>:byCurrency.length?
        <><small>U 本位浮盈亏 · 按币种</small>{byCurrency.map(([currency,value])=><strong key={currency}>{num(value)} {currency}</strong>)}</>:
        <><small>账户未实现盈亏</small><strong className="tx-unknown">{p.status==="AVAILABLE"?"交易所未提供":"未取得"}</strong></>}</div>
    </div>
    <small>{pool.venue} 统一账户 · {state(p.status)}{p.balance_observed_at!=null?" · 余额时间 "+moment(p.balance_observed_at):""}
      {p.balance_received_at!=null?" · 读取 "+moment(p.balance_received_at):""}
      {p.status==="UNAVAILABLE"?" · 本次交易所读取未成功，点击刷新重试。行情仍可查看。":" · 权益已按抵押率折算"}</small>
    <div className="tx-books">{(["positions","orders"] as const).map(k=>{
      const items=p[k] as Record<string,unknown>[]|undefined;
      return <details key={k} open={!!items?.length}><summary>U 本位{k==="positions"?"持仓":"挂单"}　{items?.length??"未读取"}</summary>
        {items?.length?<PageList items={items} size={5} render={(r,i)=><div key={i} className="om-mini">
          {k==="positions"?<>
            <strong>{String(r.venue_symbol)} · {Number(r.quantity)<0?"空头":"多头"} {num(Math.abs(Number(r.quantity)))}</strong>
            <span>入场 {num(r.entry_price)} · 标记 {num(r.mark_price)} · 盈亏 {num(r.venue_reported_unrealized_pnl)} {String(r.pnl_currency??"")}</span>
          </>:<OrderLine r={r}/>}
          <Raw value={r}/></div>}/>:<p>{items?"本次接口未返回记录":"未取得明细"}</p>}
      </details>;
    })}</div>
    <small>持仓与挂单未覆盖现货和币本位合约。{p.blockers?.includes("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE")?"条件单未能读取。":""}</small>
    <Raw value={p} title="交易所读数与风险限额"/>
  </section>;
}

const periods:Record<string,number>={"1m":60,"3m":180,"5m":300,"15m":900,"1h":3600,"4h":14400,"1d":86400};
function signalEvidence(raw:unknown):string {
  if(typeof raw==="string"){
    try{return signalEvidence(JSON.parse(raw));}catch{return raw;}
  }
  if(!raw || typeof raw!=="object")return num(raw);
  const e=raw as Record<string,unknown>;
  if(Array.isArray(e.signals_triggered))return e.signals_triggered.map(signalEvidence).join(e.logic==="MOMENTUM"?" · ":e.logic==="AND"?" 且 ":" 或 ");
  const value=e.value && typeof e.value==="object"?e.value as Record<string,unknown>:undefined;
  const display=Array.isArray(value?.events)?value.events.join(" / "):num(value?.measure??value?.ratio??e.value);
  return [e.signal_name??e.metric,display,value?.unit,e.operator,e.threshold,e.time_window,e.source].filter(v=>v!=null).join(" ");
}

function Market({pool,product,refresh,active,create,initialPeriod,allowed}:{allowed:boolean;pool:Pool;product:Product;refresh:number;active?:Summary;create:Draft;initialPeriod?:number}){
  const [interval,change]=useState(initialPeriod??active?.current.profile.market?.interval??900);
  const scope:MarketContext={pool:pool.id,products:[product.id],interval,lookback:96,include:["bars","book","derivatives","news","factors","signals"],required:["bars"]};
  const {value,error}=useRead<Quote>("market",scope,refresh,60000);
  const item=value?.instruments[0],bars=item?.data.bars??[],last=bars.at(-1);
  const old=last && value && value.as_of-last.close_at>interval+120;
  const book=item?.data.book?.[0] as Record<string,unknown>|undefined;
  const metrics=item?.data.derivatives?.[0] as Record<string,unknown>|undefined;
  const factors=(item?.data.factors??[]) as {factor_name:string;value:number;period:string;unit:string;available_at:number}[];
  const signals=(item?.data.signals??[]) as {signal_name:string;t:number;trigger_value:unknown}[];
  const news=(item?.data.news??[]) as {title:string;t:number;source_domain:string}[];
  const prior=active?.current.profile.market;
  return <>
      <section className="tx-tape tx-market">
        <div className="tx-line"><div><small>{product.venue} / {kind(product.kind)} · {product.currency}</small>
          <h2>{product.symbol}　{num(last?.c)} {last?.quote_unit??product.currency}</h2></div>
          <div className="tx-tabs">{intervals.map(([s,name])=><button key={s} aria-pressed={interval===s} onClick={()=>change(s)}>{name}</button>)}</div></div>
        {error?<p role="alert">行情读取失败，点击刷新重试。</p>:!item?<p role="status">读取已收盘行情…</p>:<>
          <small>{last?"最近收盘 "+moment(last.close_at)+" · 行情 "+(last.sources?.join("、")||last.source||product.venue)+" · 可见 "+moment(last.available_at):"没有收盘价"} · {item.closed}/{item.requested} 根 · 窗口缺 {item.requested-item.closed} 根 · 内部缺口 {item.gaps} {old?" · 非最新行情":""}</small>
          {item.error && <p>行情服务暂不可用。</p>}
        </>}
        <div className="tx-ask">
          {["binance","hyperliquid"].includes(product.venue) && <a target="_blank" rel="noopener noreferrer"
            href={product.venue==="binance"?"https://www.binance.com/zh-CN/futures/"+encodeURIComponent(product.symbol):
              "https://app.hyperliquid.xyz/trade/"+encodeURIComponent(product.symbol)}>交易所看盘 <ArrowUpRight/></a>}
          {active && active.status!=="closed" && prior && <button type="button"
            onClick={()=>create("",allowed?{...prior,products:scope.products,interval}:prior,active,allowed?undefined:product)}>
            {allowed?"只问这次 · ":"名单外补查 · "}{product.symbol}<ArrowUpRight/></button>}
        </div>
      </section>
      {item && <section className="tx-card tx-context">
        <div className="tx-line"><h3>市场上下文</h3><small>数据截止 {moment(value?.as_of)} · 1 分钟刷新</small></div>
        {product.market==="CRYPTO" && <div className="tx-line">
          <small>{item.error?"K 线覆盖未知":item.closed<item.requested?"当前窗口缺少 "+(item.requested-item.closed)+" 根 K 线。":"本窗口已收到 "+item.closed+" 根 K 线。"}
            浏览行情不会启动回填。</small>
          <a href="#collection">查看采集与历史回填 <ArrowUpRight/></a>
        </div>}
        <p>买一 / 卖一均价　{num(book?.best_bid_avg)} / {num(book?.best_ask_avg)}　<small>{String(book?.source??"")} {moment(book?.t)}</small></p>
        <p>未平仓量　{num(metrics?.open_interest)}　资金费率　{metrics?.funding_rate==null?"—":num(Number(metrics.funding_rate)*100)+"%"}　<small>{String(metrics?.source??"")} {moment(metrics?.t)}</small></p>
        <details className="tx-more"><summary>同周期因子 · {factors.length} 项</summary>
          {factors.length?<PageList items={factors} size={8} render={f=><div className="tx-line" key={f.factor_name}>
            <strong>{f.factor_name}</strong><span>{num(f.value)} {f.unit}</span><small>{f.period} · {moment(f.available_at)} 可见</small>
          </div>}/>:<p>本周期缺少同步的在线因子值，未用历史回补值替代。</p>}
        </details>
        <details className="tx-more"><summary>触发信号 · {signals.length} 条</summary>
          {signals.length?<PageList items={signals} render={(s,i)=><p key={i}>{s.signal_name} · {signalEvidence(s.trigger_value)} · {moment(s.t)}</p>}/>:<p>该区间内没有可核实的触发记录。</p>}
        </details>
        <details><summary>相关报道 · {news.length}</summary>
        <PageList items={news} render={(n,i)=><div className="om-mini" key={i}>{n.title}<small>{n.source_domain} · {moment(n.t)}</small></div>}/>
        {!news.length && <p>暂未匹配到相关新闻。</p>}</details>
        <Raw value={item} title="查看逐根行情、来源和缺失项"/>
      </section>}
  </>;
}

function Mission({pool,active,blocked,create,start,busy,desk}:Controls & {pool:Pool;active?:Summary;blocked:boolean}) {
  const [goal,write]=useState("");
  const lead=desk.agents.find(a=>desk.defaults?.agent?desk.defaults.agent===a.id:a.name==="投资负责人");
  const lockedModel=lead && desk.defaults?.agent===lead.id?desk.defaults.model:undefined;
  const model=lockedModel??lead?.model;
  const modelTag=lockedModel?"交易配置独立锁定模型":lead?.model?"沿用负责人默认模型":"未配置推理 API";
  const scope=newScope(pool.id);
  return <section className="tx-card tx-goal">
    <div className="tx-line"><h3>我的投资目标</h3><small>{poolName(pool)}</small></div>
    {active?<><p>{active.current.profile.goal}</p>
      <small>{lead?.name??"投资负责人"} · {model?.model??"未配置模型"} · {modelTag}</small>
      <div className="tx-line"><small>{active.onceCompleted?"单次观察已完成":state(active.status)} · 委托第 {active.current.version} 版 · {stamp(active.current.at)}</small>
        <button type="button" disabled={busy || blocked} onClick={()=>create("",active.current.profile.market!,active)}>单次提问</button>
        <a href={"#"+active.id+"?edit=1"}>调整目标与约束 <ArrowUpRight/></a></div></>:
      <form onSubmit={e=>{e.preventDefault();if(model)start(goal.trim(),scope);else create(goal,scope);}}>
        <textarea aria-label="我的投资目标" value={goal} rows={2} required onChange={e=>write(e.target.value)}
          placeholder="希望负责人关注什么？只需说明你的投资目标，具体课题由 AI 跟进。"/>
        <div className="tx-line"><small>{lead?.name??"未配置投资负责人"} · {model?model.model+" · "+modelTag:"提交前需选择推理 API"}</small>
          <div className="om-actions">
            <button type="button" disabled={blocked || busy} onClick={()=>create(goal,scope)}>观察方式与约束</button>
            <button className="om-primary" disabled={busy || blocked || !goal.trim() || !lead}>{busy?"提交中…":model?"开始跟踪":"选择模型"}<ArrowUpRight/></button>
          </div></div>
      </form>}
  </section>;
}

function Focus({active}:{active?:Summary}){
  const latest=active?.latest, next=active?.active?.wake??latest?.next;
  const check=next && triggerDetail(next,active?.active?.wakeScope?.interval??active?.latestScope?.interval);
  const topics=(active?.topics??[]).filter(t=>t.status!=="closed");
  const products=active?.latestScope?.products??[];
  return <aside className="tx-side">
    <section className="tx-card tx-decision">
      <div className="tx-line"><h3>AI 投资判断</h3><ScanLine/></div>
      {!active?<p>当前账户还没有委托。提交目标后可查看负责人选择的依据和等待条件。</p>:<>
        <h2>{active.onceCompleted?"单次观察已完成":active.status==="paused"?"委托已暂停":latest?verdicts[latest.action]:state(active.active?.state??active.status)}</h2>
        {active.onceCompleted && <p>委托已暂停，后续建议未启动。可在判断详情手动继续跟踪。</p>}
        {latest && <><small>{stamp(latest.at)} · 委托第 {latest.revision} 版</small><p>{latest.claim}</p></>}
        {!!products.length && <details><summary>当时观察 · {products.length} 项产品</summary>
          <PageList items={products} render={id=><p key={id}>{id}</p>}/></details>}
        {active.active && <p className={active.active.problem?"om-alert":""}>{state(active.active.state)} · {active.active.problem||active.active.task}</p>}
        {next && <p>{active.status==="paused"?"建议条件 · ":"下次检查 · "}{next.reason}{check && <><br/>{check}</>}</p>}
        <a href={"#"+active.id}>查看输入、判断与回执 <ArrowUpRight/></a>
      </>}
    </section>
    <section className="tx-card">
      <div className="tx-line"><h3>{active?.status==="paused"?"暂停时的研究课题":"AI 正在研究"}</h3>{active && <a href={"#"+active.id+"?tab=topics"}>全部课题</a>}</div>
      {topics.length && active?<TopicList topics={topics} mandate={active.id} readOnly={active.status!=="active"}/>:<p>暂无进行中的课题。</p>}
    </section>
  </aside>;
}

function RiskPanel({active,pool}:{active?:Summary;pool:Pool}){
  const {items,error}=useLive();
  const item=items?.find(p=>p.pool===pool.id);
  const v=active?.latest;
  const limits=item?.risk;
  const p=active?.current.profile;
  return <section className="tx-card tx-risk">
    <div className="tx-line"><h3>硬性风控</h3><a href={"#settings?section=risk&account_id="+(item?.account_id??pool.accounts[0]?.id)}>设置参数 <ArrowUpRight/></a></div>
    {limits && <dl className="tx-limits">
      <dt>杠杆上限</dt><dd>{limits.max_leverage} 倍</dd>
      <dt>单笔 / 总保证金</dt><dd>{num(limits.margin_per_entry!*100)}% / {num(limits.margin_total!*100)}%</dd>
      {limits.margin_per_day!=null && <><dt>单日新增保证金</dt><dd>权益的 {num(limits.margin_per_day*100)}%</dd></>}
      <dt>最小止损距离</dt><dd>价格的 {num(limits.stop_min!*100)}%</dd>
      <dt>单笔风险上限</dt><dd>保证金的 {num(limits.stop_risk!*100)}%</dd>
      <dt>最低现金</dt><dd>{p?.reserveUntil && p.reserveUntil<Date.now()?"已到期":num((p?.reserve??0)*100)+"% · "+usdReserve(p?.reserveUsd)}</dd>
    </dl>}
    {v?.risk && <><h4>最近核算 · {stamp(v.at)}</h4><p>{riskLabel(v.risk)} · {v.risk.orders_sent} 笔</p>
      <RiskReasons risk={v.risk}/><Raw value={v.risk} title="独立风控核算"/></>}
    {v?.execution && <a href={"#"+active?.id+"/"+v.id+"?tab=work"}>{executionLabels[v.execution.status]} · 查看执行回执</a>}
    {!item && <p>{error??"读取风控边界…"}</p>}
    {item && <small>{item.account_id?"币安 U 本位账户 #"+item.account_id:"原授权范围 · "+item.accounts.map(id=>"#"+id).join("、")}</small>}
    <h4>巡查状态</h4>
    <p>{active?.scan?stamp(active.scan.at)+" · "+(active.scan.error||active.scan.summary):"尚无巡查记录"}</p>
  </section>;
}
function usdReserve(v?:number){return num(v??0,true)+" USD";}

function Instruments({catalog,pool,rows,refresh,...controls}:Controls & {catalog:Catalog;pool:Pool;rows:Summary[];refresh:number}){
  const {desk,configure,create}=controls;
  const live=useLive();
  const ids=desk.defaults?.tradeList??[];
  const products=catalog.products.filter(p=>pool.markets.includes(p.market));
  const params=new URLSearchParams(location.hash.split("?")[1]);
  const directory=marketDirectory(products,pool);
  const allowedProducts=listedProducts(catalog,pool,ids);
  const listed=marketDirectory(allowedProducts,pool);
  const requested=params.get("symbol"), venue=params.get("venue"), period=params.get("period");
  const initial=requested?products.find(p=>p.venue===venue && (p.symbol===requested || p.venue==="binance" && p.symbol===requested+"USDT")):undefined;
  const [search,find]=useState(""),[id,select]=useState(initial?.id??"");
  const collecting=(p:Product)=>catalog.collection_products?.includes(p.id);
  const product=products.find(p=>p.id===id)??listed.find(collecting)??listed[0]??directory.find(collecting)??directory[0];
  const matches=products.filter(p=>searchText(p).includes(search.toUpperCase().trim()));
  const hits=marketDirectory(matches,pool);
  const active=rows.find(m=>m.current.profile.market?.pool===pool.id && m.status!=="closed");
  const info=live.items?.find(p=>p.pool===pool.id);
  const market=active?.current.profile.market??newScope(pool.id);
  const blocked=!!desk.settingsError || (!!ids.length && !listed.length);
  const mode=active && investmentMode(active.current.profile,active.status,info,undefined,desk.settingsError);
  const health=active?.inference, operation=active?.operation;
  const liveConflicts=active?liveReadOnlyConflicts(active.current.profile):[];
  return <>
    <section className="tx-status" data-active={operation?.healthy}>
      <div><strong>{!active?"待启动":operation?.tracking??"巡查待核实"}</strong>
        <small>{styleNames[active?.current.profile.style??desk.defaults?.style??"aggressive"]} · {market.interval/60} 分钟 · {poolName(pool)}</small></div>
      {info?<LiveMode key={info.pool} item={info} restriction={liveConflicts[0]}/>:<span>{live.error??"确认实盘状态…"}</span>}
      <div className="om-actions">{active?<button disabled={controls.busy} className={active.status==="paused"?"om-primary":""}
        onClick={()=>controls.change(active.id,active.current.version,active.status==="paused"?"resume":"pause")}>
        {active.status==="paused"?"恢复跟踪":"暂停跟踪"}</button>:<button className="om-primary" disabled={blocked||controls.busy}
        onClick={()=>create("",market)}>开始跟踪</button>}
        <a href={"#settings?section=risk&account_id="+(info?.account_id??pool.accounts[0]?.id)}>账户边界 <ArrowUpRight/></a></div>
    </section>
    <NewsStatus compact revision={refresh}/>
    {active && mode && <div className="tx-line" role="status" aria-atomic="true">
      <strong>{mode.reason}</strong>
      <small>巡查 {active.active?.probeGap??active.scan?.error??(active.scan?stamp(active.scan.at):"待首次检查")}</small>
      <small>推理成功 {health?.success?stamp(health.success):"暂无记录"}</small>
      {health?.failure && health.failure>(health.success??0) && <small className="tx-unknown">最近异常 {health.error} · {stamp(health.failure)}</small>}
      {health?.retry && <small>原模型重试 {stamp(health.retry)}</small>}
      <small>最近判断 {active.latest?stamp(active.latest.at):"尚未形成"}</small>
      {operation && <><small>保护 · {operation.protection}</small><small>最近判断投递 · {operation.delivery}</small>
        {operation.unknown>0 && <a href={detailHref(active.id,undefined,"work",operation.uncertainWork)}>
          {operation.unknown} 条送达未知，未自动重发</a>}</>}
      <a href={"#"+active.id+"?tab=work"}>待处理 {health?.pending??0} · 未决问题 {active.questions}</a>
    </div>}
    {info?.enabled && liveConflicts.length>0 && active && <div role="alert" className="tx-card om-alert">
      <strong>第 {active.current.version} 版仅观察 · 修改目标不会解除原限制</strong>
      {liveConflicts.map((line,i)=><p key={i}>{line}</p>)}
      <div className="om-actions">
        <a href={"#"+active.id+"?edit=1"}>查看限制并修订 <ArrowUpRight/></a>

      </div>
    </div>}
    <div className="tx-columns">
    <div className="tx-side">
      {pool.bound?<Account pool={pool} snapshot={active?.latest?.snapshot}/>:<p className="tx-card">未绑定真实资金 · 仅研究行情</p>}
      <div className="tx-card tx-quotes"><div className="tx-line"><h3>市场快照</h3><small>独立切换不改变委托</small></div>
    {requested && !initial && <p className="om-alert">此市场没有匹配到 {venue} · {requested}，以下为当前可选品种。</p>}
    {!!listed.length && <details className="tx-scope"><summary>从名单切换 · {listed.length} 项标的</summary>
      <div className="tx-tabs"><PageList size={5} items={listed} render={p=><button type="button" key={p.id} aria-pressed={p.id===product?.id}
        onClick={()=>{select(p.id);find("");}}>{productName(p)}</button>}/></div>
    </details>}
    {product?<><div className="tx-picker">
      <input aria-label="搜索交易品种" type="search" placeholder={"搜索 "+directory.length+" 个标的或交易所"} value={search} onChange={e=>find(e.target.value)}/>
      <select aria-label="交易品种" value={product.id} onChange={e=>{select(e.target.value);find("");}}>
        {!hits.includes(product) && <option value={product.id}>{product.symbol} · 当前</option>}
        {hits.map(p=><option value={p.id} key={p.id}>{productName(p)}{collecting(p)?" · 已配置采集":""}</option>)}
      </select>
      {hits.slice(0,3).map(p=><button key={p.id} aria-pressed={product.id===p.id} onClick={()=>{select(p.id);find("");}}>{p.symbol}</button>)}
      {!hits.length && <small>未匹配，保留当前品种</small>}
    </div><Market key={product.id} product={product} allowed={!ids.length || allowedProducts.some(p=>p.id===product.id)} initialPeriod={period && initial===product?periods[period]:undefined} pool={pool} active={desk.settingsError?undefined:active} refresh={refresh} create={create}/></>:<p>当前市场暂无可读取的品种。</p>}
    </div></div>
    <div className="tx-side"><Focus active={active}/><Mission {...controls} pool={pool} active={active} blocked={blocked}/></div>
    <div className="tx-side"><RiskPanel active={active} pool={pool}/><MyUniverse desk={desk} pool={pool} catalog={catalog} configure={configure}/></div>
    </div>
  </>;
}

export function Trading(controls:Controls){
  const {desk}=controls;
  const [refresh,reload]=useState(0),[poolId,choose]=useState("");
  const {value:catalog,error}=useRead<Catalog>("catalog",undefined,refresh);
  const params=new URLSearchParams(location.hash.split("?")[1]);
  const market=params.get("market"), venue=params.get("venue");
  const pool=catalog?.pools.find(p=>p.id===poolId)
    ??(market?catalog?.pools.find(p=>p.markets.includes(market) && p.venue===venue)
        ??catalog?.pools.find(p=>p.markets.includes(market)):undefined)
    ??catalog?.pools.find(p=>p.bound)??catalog?.pools[0];
  const rows=desk.mandates.filter(m=>m.domain==="investment");
  return <>
    <div className="tx-line tx-head"><h1>交易概览</h1><div className="tx-tabs">{catalog?.pools.map(p=><button key={p.id} aria-pressed={pool?.id===p.id} onClick={()=>choose(p.id)}>{poolName(p)}</button>)}</div>
      <a href="#collection">采集管理 <ArrowUpRight/></a>
      <button onClick={()=>reload(n=>n+1)}><RefreshCw/>刷新</button></div>
    {error?<p role="alert">账户目录暂不可读，请刷新重试。</p>:!catalog?<p role="status">读取账户和产品目录…</p>:!pool?<p>尚无可用账户，请检查账户连接。</p>:<>
      <Instruments {...controls} key={pool.id} catalog={catalog} pool={pool} rows={rows} refresh={refresh}/>
    </>}
    <section className="tx-card"><div className="tx-line"><h3>账户委托</h3><a href="#records">查看全部判断版本 <ArrowUpRight/></a></div>
      {rows.length?<PageList items={rows} render={m=><a className="om-mini" key={m.id} href={"#"+m.id}>
        <small>{stamp(m.updated)} · {m.onceCompleted?"单次观察已完成，后续建议未启动":state(m.status)} · {m.latest?verdicts[m.latest.action]:state(m.active?.state)}</small>
        <strong>{subject(m.current.profile.goal)}</strong><p>{m.latest?.claim||m.active?.problem}</p>
        查看行情输入、研究、风险和执行回执 <ArrowUpRight/></a>}/>:<p>暂无新判断。提交研究后即可查看原始输入和每一步结果。</p>}</section>
  </>;
}
