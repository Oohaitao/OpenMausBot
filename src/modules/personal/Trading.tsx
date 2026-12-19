import { useEffect, useState } from "react";
import { ArrowUpRight, RefreshCw, ScanLine } from "lucide-react";
import type { Bar, Catalog, Desk, MarketContext, Observation, Pool, Product, Summary } from "../../../shared/agency";
import { get, kind, PageList, Raw, stamp, state, subject, verdicts } from "./common";
import "./trade.css";

type Balance=Observation["portfolio"];
type Quote=Pick<Observation,"as_of"|"instruments">;
type Draft=(goal:string,market:MarketContext)=>void;
const decimals=new Intl.NumberFormat("en-US",{maximumFractionDigits:8});
function num(x:unknown,usd=false){
  if(x==null || x==="" || !Number.isFinite(Number(x)))return "—";
  return usd?Number(x).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):decimals.format(Number(x));
}
function moment(t:unknown){return t?stamp(Number(t)*1000):"时间未知";}
const intervals=[[60,"1分"],[300,"5分"],[900,"15分"],[3600,"1时"],[14400,"4时"],[86400,"日线"]] as const;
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
    void run();
    const timer=period?setInterval(()=>{if(!document.hidden)void run();},period):undefined;
    return ()=>{active=false;clearInterval(timer);};
  },[key,path,refresh,period]);
  return result.key===key?result:{};
}

function Candles({bars,interval}:{bars:Bar[];interval:number}){
  const [cursor,point]=useState<number>();
  const last=bars.length-1;
  if(last<0)return <p className="tx-empty">所选时段没有完整的已收盘 K 线。可切换周期或其他产品。</p>;
  const i=Math.min(cursor??last,last), b=bars[i];
  const low=Math.min(...bars.map(b=>b.l)),high=Math.max(...bars.map(b=>b.h));
  const topVolume=Math.max(1,...bars.map(b=>b.v));
  const step=700/Math.max(1,(bars[last].t-bars[0].t)/interval+1);
  const x=(b:Bar)=>step*((b.t-bars[0].t)/interval+0.5);
  const y=(v:number)=>18+(high-v)/(high-low||1)*178;
  return <>
    <div className="tx-ohlc"><span>{moment(b.t)}</span><span>开 {num(b.o)}</span><span>高 {num(b.h)}</span><span>低 {num(b.l)}</span><span>收 {num(b.c)}</span><span>量 {num(b.v)}</span></div>
    <svg className="tx-chart" viewBox="0 0 700 260" role="img" aria-label={"已收盘行情和成交量，最低 "+num(low)+"，最高 "+num(high)}
      onPointerMove={e=>{
        const rect=e.currentTarget.getBoundingClientRect(),px=(e.clientX-rect.left)*700/rect.width;
        point(bars.reduce((idx,k,n)=>Math.abs(x(k)-px)<Math.abs(x(bars[idx])-px)?n:idx,0));
      }} onPointerLeave={()=>point(undefined)}>
      {[18,62,106,150,196,248].map(h=><path key={h} d={"M0 "+h+"h700"} stroke="#344553" strokeDasharray="3 4"/>)}
      {bars.map(k=><g key={k.t} color={k.c>=k.o?"#4ed6b4":"#ff8a78"}>
        <line x1={x(k)} x2={x(k)} y1={y(k.h)} y2={y(k.l)} stroke="currentColor" strokeWidth="1.2"/>
        <rect x={x(k)-step*.33} y={Math.min(y(k.c),y(k.o))} width={step*.66} height={Math.max(1,Math.abs(y(k.c)-y(k.o)))} fill="currentColor"/>
        <rect x={x(k)-step*.33} y={248-38*k.v/topVolume} width={step*.66} height={38*k.v/topVolume} fill="currentColor" opacity=".55"/>
      </g>)}
      <line x1={x(b)} x2={x(b)} y1="0" y2="250" stroke="#fff" opacity=".65" strokeDasharray="3 4"/>
    </svg>
    <div className="tx-range"><span>{moment(bars[0].t)}</span><span>低 {num(low)}　高 {num(high)}</span><span>{moment(bars[last].close_at)}</span></div>
    <input type="range" min="0" max={last} aria-label="逐根查看开高低收和成交量" value={i} onChange={e=>point(Number(e.target.value))}/>
  </>;
}

function Account({pool,refresh}:{pool:Pool;refresh:number}){
  const {value:p,error}=useRead<Balance>("balance",{pool:pool.id},refresh,120000);
  if(error)return <p role="alert">资金读取失败，行情仍可查看。请刷新重试。</p>;
  if(!p)return <p role="status">正在读取交易所资金和持仓…</p>;
  const fields=[["账户权益","equity"],["可用资金","available"],["初始保证金","margin"],["未实现盈亏","unrealized_pnl"]];
  return <section className="tx-balance">
    <div className="tx-metrics">{fields.map(([name,key])=><div key={key}><small>{name} · USD</small><strong>{num(p["venue_reported_"+key],true)}</strong></div>)}</div>
    <small>{pool.venue} 统一账户 · {state(p.status)} · 余额时间 {moment(p.balance_observed_at)} · 读取 {moment(p.balance_received_at)} · 权益已按抵押率折算</small>
    <div className="tx-books">{(["positions","orders"] as const).map(k=>{
      const items=p[k] as Record<string,unknown>[]|undefined;
      return <details key={k} open={!!items?.length}><summary>U 本位{k==="positions"?"持仓":"挂单"}　{items?.length??"未读取"}</summary>
        {items?.length?<PageList items={items} size={5} render={(r,i)=><div key={i} className="om-mini">
          <strong>{String(r.venue_symbol)}　{num(r.quantity)}</strong>
          <span>{k==="positions"?"入场 "+num(r.entry_price)+" · 标记 "+num(r.mark_price)+" · 盈亏 "+num(r.venue_reported_unrealized_pnl)+" "+(r.pnl_currency??""):"价格 "+num(r.price)+" · "+r.price_kind}</span>
          <Raw value={r}/></div>}/>:<p>{items?"本次接口未返回记录":"未取得明细"}</p>}
      </details>;
    })}</div>
    <small>持仓与挂单未覆盖现货和币本位合约。{p.blockers?.includes("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE")?"条件单未能读取。":""}</small>
    <Raw value={p} title="交易所读数与风险限额"/>
  </section>;
}

function Market({pool,product,refresh,active,create}:{pool:Pool;product:Product;refresh:number;active?:Summary;create:Draft}){
  const [interval,change]=useState(3600);
  const scope:MarketContext={pool:pool.id,products:[product.id],interval,lookback:96,include:["bars","book","derivatives","news","factors","signals","strategies"],required:["bars"]};
  const {value,error}=useRead<Quote>("market",scope,refresh,60000);
  const item=value?.instruments[0],bars=item?.data.bars??[],last=bars.at(-1);
  const old=last && value && value.as_of-last.close_at>interval+120;
  const book=item?.data.book?.[0] as Record<string,unknown>|undefined;
  const metrics=item?.data.derivatives?.[0] as Record<string,unknown>|undefined;
  const factors=(item?.data.factors??[]) as {factor_name:string;value:number;period:string;unit:string;available_at:number}[];
  const signals=(item?.data.signals??[]) as {signal_name:string;t:number;trigger_value:number}[];
  const news=(item?.data.news??[]) as {title:string;t:number;source_domain:string}[];
  return <div className="tx-columns">
    <section>
      <div className="tx-tape">
        <div className="tx-line"><div><small>{product.venue} / {kind(product.kind)} · {product.currency}</small>
          <h2>{product.symbol}　{num(last?.c)}</h2></div>
          <div className="tx-tabs">{intervals.map(([s,name])=><button key={s} aria-pressed={interval===s} onClick={()=>change(s)}>{name}</button>)}</div></div>
        {error?<p role="alert">行情读取失败，点击刷新重试。</p>:!item?<p role="status">读取已收盘行情…</p>:<>
          <small>{last?"最近收盘 "+moment(last.close_at):"没有收盘价"} · {item.closed}/{item.requested} 根 · 间隔缺口 {item.gaps} {old?" · 非最新行情":""}</small>
          {item.error?<p>行情服务暂不可用。</p>:<Candles key={interval} bars={bars} interval={interval}/>}
        </>}
      </div>
      {item && <div className="tx-card">
        <div className="tx-line"><h3>市场上下文</h3><small>采集截至 {moment(value?.as_of)} · 1 分钟刷新</small></div>
        <p>买一 / 卖一均价　{num(book?.best_bid_avg)} / {num(book?.best_ask_avg)}　<small>{moment(book?.t)}</small></p>
        <p>未平仓量　{num(metrics?.open_interest)}　资金费率　{metrics?.funding_rate==null?"—":num(Number(metrics.funding_rate)*100)+"%"}　<small>{moment(metrics?.t)}</small></p>
        <details className="tx-more"><summary>同周期因子 · {factors.length} 项</summary>
          {factors.length?<PageList items={factors} size={8} render={f=><div className="tx-line" key={f.factor_name}>
            <strong>{f.factor_name}</strong><span>{num(f.value)} {f.unit}</span><small>{f.period} · {moment(f.available_at)} 可见</small>
          </div>}/>:<p>本周期缺少同步的在线因子值，未用历史回补值替代。</p>}
        </details>
        <details className="tx-more"><summary>触发信号 · {signals.length} 条</summary>
          {signals.length?signals.map((s,i)=><p key={i}>{s.signal_name} · {num(s.trigger_value)} · {moment(s.t)}</p>):<p>该区间内没有可核实的触发记录。</p>}
        </details>
        <h4>相关报道 · {news.length}</h4>
        {news.map((n,i)=><div className="om-mini" key={i}>{n.title}<small>{n.source_domain} · {moment(n.t)}</small></div>)}
        {!news.length && <p>暂未匹配到相关新闻。</p>}
        <Raw value={item} title="查看逐根行情、来源和缺失项"/>
      </div>}
    </section>
    <aside>
      <div className="tx-card tx-decision">
        <div className="tx-line"><h3>AI 投资判断</h3><ScanLine/></div>
        {active?<><p>{subject(active.current.profile.goal)}</p>
          <h2>{active.latest?verdicts[active.latest.action]:state(active.active?.state??active.status)}</h2>
          <p>{active.active?.problem||active.latest?.claim||active.active?.task}</p>
          <small>资金池范围 · {active.current.profile.market?.products.map(k=>k.split("/").at(-1)).join(" / ")}</small>
          <p>独立风控 · {state(active.latest?.risk?.status)}</p>
          <p>下次复核 · {active.active?.wake?.reason||active.latest?.next.reason||"待确定"}</p>
          <a href={"#"+active.id}>查看输入、结论和回执 <ArrowUpRight/></a>
        </>:<><h2>尚未委托</h2><p>选定 {product.symbol} 和周期后，设置 AI 必看或排除的数据、费用和风险要求。提交后可追查当时输入、反证、风控结果和下次复核条件。</p>
          <button className="om-primary" onClick={()=>create("研究 "+product.venue+" "+product.symbol+" 的风险与机会，给出反证、失效条件和复核时间。",scope)}>设置研究范围 <ArrowUpRight/></button></>}
      </div>
      <div className="tx-card"><h3>风险与执行</h3><p>只读观察 · 禁止下单</p>
        <p>{active?.latest?.intent?"已形成目标敞口，查看独立核算结果。":"暂无调仓目标"}</p>
        {active?.latest?.risk && <Raw value={active.latest.risk} title="独立风控核算"/>}
        <a href="#lab">因子数据与信号 <ArrowUpRight/></a></div>
    </aside>
  </div>;
}

function Instruments({catalog,pool,rows,create,refresh}:{catalog:Catalog;pool:Pool;rows:Summary[];create:Draft;refresh:number}){
  const products=catalog.products.filter(p=>pool.markets.includes(p.market));
  const [search,find]=useState(""),[id,select]=useState("");
  const product=products.find(p=>p.id===id)??products.find(p=>p.venue===pool.venue && p.symbol==="BTCUSDT")??products[0];
  const hits=products.filter(p=>(p.symbol+" "+p.venue+" "+p.kind).toLowerCase().includes(search.toLowerCase().trim()));
  const active=rows.find(m=>m.current.profile.market?.pool===pool.id && m.status!=="closed");
  return <>
    {pool.bound?<Account pool={pool} refresh={refresh}/>:<p className="tx-card">未绑定资金 · 仅研究行情，不提供余额和持仓。美股相关衍生品与股票本身分开识别。</p>}
    {product?<><div className="tx-picker">
      <input aria-label="搜索交易品种" type="search" placeholder={"搜索 "+products.length+" 个品种"} value={search} onChange={e=>find(e.target.value)}/>
      <select aria-label="交易品种" value={product.id} onChange={e=>{select(e.target.value);find("");}}>
        {!hits.includes(product) && <option value={product.id}>{product.symbol} · 当前</option>}
        {hits.map(p=><option value={p.id} key={p.id}>{p.symbol} · {p.venue} · {kind(p.kind)}</option>)}
      </select>
      {hits.slice(0,3).map(p=><button key={p.id} aria-pressed={product.id===p.id} onClick={()=>{select(p.id);find("");}}>{p.symbol}</button>)}
      {!hits.length && <small>未匹配，保留当前图表</small>}
    </div><Market key={product.id} product={product} pool={pool} active={active} refresh={refresh} create={create}/></>:<p>当前市场暂无可读取的品种。</p>}
  </>;
}

export function Trading({desk,create}:{desk:Desk;create:Draft}){
  const [refresh,reload]=useState(0),[poolId,choose]=useState("");
  const {value:catalog,error}=useRead<Catalog>("catalog",undefined,refresh);
  const pool=catalog?.pools.find(p=>p.id===poolId)??catalog?.pools[0];
  const rows=desk.mandates.filter(m=>m.domain==="investment");
  return <>
    <div className="tx-line tx-head"><h1>交易概览</h1><small>观察模式 · 无下单权限</small>
      <button onClick={()=>reload(n=>n+1)}><RefreshCw/>刷新</button></div>
    {error?<p role="alert">账户目录暂不可读，请刷新重试。</p>:!catalog?<p role="status">读取账户和产品目录…</p>:!pool?<p>尚无可用账户，请检查账户连接。</p>:<>
      <div className="tx-tabs">{catalog.pools.map(p=><button key={p.id} aria-pressed={pool.id===p.id} onClick={()=>choose(p.id)}>
        {p.markets.map(kind).join(" / ")} · {p.venue??"未绑定"} · #{p.accounts.map(a=>a.id).join("/")}</button>)}</div>
      <Instruments key={pool.id} catalog={catalog} pool={pool} rows={rows} create={create} refresh={refresh}/>
    </>}
    <section className="tx-card"><div className="tx-line"><h3>资金池委托</h3><a href="#records">查看全部判断版本 <ArrowUpRight/></a></div>
      {rows.length?<PageList items={rows} render={m=><a className="om-mini" key={m.id} href={"#"+m.id}>
        <small>{stamp(m.updated)} · {state(m.status)} · {m.latest?verdicts[m.latest.action]:state(m.active?.state)}</small>
        <strong>{subject(m.current.profile.goal)}</strong><p>{m.latest?.claim||m.active?.problem}</p>
        查看行情输入、研究、风险和执行回执 <ArrowUpRight/></a>}/>:<p>暂无新判断。提交研究后即可查看原始输入和每一步结果。</p>}</section>
  </>;
}
