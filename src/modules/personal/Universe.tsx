import { useEffect, useMemo, useState } from "react";
import { Plus, X } from "lucide-react";
import type { Catalog, Desk, Pool, Product, ResearchTopic } from "../../../shared/agency";
import { assetCode, assetKey, listedProducts } from "../../../shared/investment-scope";
import { get, kind, PageList, stamp, state } from "./common";

const names:Record<string,string>={
  "CRYPTO/BTC":"比特币 Bitcoin","CRYPTO/ETH":"以太坊 Ethereum","CRYPTO/SOL":"索拉纳 Solana",
  "CRYPTO/DOGE":"狗狗币 Dogecoin","CRYPTO/BNB":"币安币","CRYPTO/XRP":"瑞波币",
  "US_EQUITY/NVDA":"英伟达 NVIDIA","US_EQUITY/AMD":"超威半导体","US_EQUITY/AAPL":"苹果 Apple",
  "US_EQUITY/TSLA":"特斯拉 Tesla","US_EQUITY/MSFT":"微软 Microsoft","US_EQUITY/AMZN":"亚马逊 Amazon",
  "US_EQUITY/TSM":"台积电","US_EQUITY/GOOG":"谷歌 Google","US_EQUITY/GOOGL":"谷歌 Google",
};
const markets:Record<string,string>={CRYPTO:"加密资产",US_EQUITY:"美股"};
export function assetName(id:string) {
  const [market,code]=id.split("/");
  return code?[markets[market]??market,code].join(" "):id;
}
export const poolName=(pool:Pool)=>[pool.venue??"未绑定",pool.markets.map(k=>markets[k]??kind(k)).join(" / "),
  pool.accounts.length?"#"+pool.accounts.map(a=>a.id).join("/"):pool.id.slice(0,8)].join(" · ");
export const searchText=(p:Product)=>[p.symbol,p.venue,kind(p.kind),assetCode(p),names[assetKey(p)]].join(" ").toUpperCase();
export const productName=(p:Product)=>[p.symbol,p.venue,kind(p.kind),p.currency].filter(Boolean).join(" · ");

function coverage(catalog:Catalog,id:string) {
  const pools=catalog.pools.filter(pool=>listedProducts(catalog,pool,[id]).length);
  const products=catalog.products.filter(p=>assetKey(p)===id);
  return <details>
    <summary>{assetName(id)} · {pools.length?"适用 "+pools.length+" 个资金池":"暂无匹配资金池"}</summary>
    {pools.map(p=><p key={p.id}>{poolName(p)}</p>)}
    <PageList items={products} size={4} render={p=><p key={p.id}>{productName(p)}</p>}/>
    {!products.length && <p>目录未提供这个基础资产的可用产品，保留已选范围。</p>}
  </details>;
}

export function TradeList({ids,saved,change}:{ids:string[];saved:string[];change:(ids:string[])=>void}) {
  const [catalog,set]=useState<Catalog>();
  const [query,search]=useState("");
  const [failed,fail]=useState(false);
  useEffect(()=>{void get<Catalog>("catalog").then(set).catch(()=>fail(true));},[]);
  const code=query.trim().toUpperCase();
  const assets=useMemo(()=>{
    const rows=new Map<string,{id:string;market:string;code:string;name:string}>();
    for(const p of catalog?.products??[]) {
      const id=assetKey(p);
      if(!id || rows.has(id) || !markets[p.market] || !catalog?.pools.some(pool=>pool.markets.includes(p.market)))continue;
      rows.set(id,{id,market:p.market,code:assetCode(p),name:names[id]??""});
    }
    return [...rows.values()].sort((a,b)=>a.code.localeCompare(b.code));
  },[catalog]);
  const matches=assets.filter(a=>!ids.includes(a.id) && [a.code,a.name,markets[a.market]].join(" ").toUpperCase().includes(code));
  const dirty=ids.length!==saved.length || ids.some(id=>!saved.includes(id));
  return <fieldset className="tx-list">
    <legend>交易名单</legend>
    <section className="tx-selected" aria-label="已选资产">
      <div className="tx-line">
        <strong role="status">{ids.length?"已选 "+ids.length+" 项":"自主选题"} · {dirty?"待保存":"已保存"}</strong>
        {!!ids.length && <button type="button" onClick={()=>change([])}>清空名单</button>}
      </div>
      {Object.entries(markets).map(([market,label])=>{
        const group=ids.filter(id=>id.startsWith(market+"/"));
        return group.length?<div key={market} className="tx-holdings">
          <small>{label}</small>
          <div className="om-picks">{group.map(id=>
            <button key={id} type="button" aria-label={"移除 "+assetName(id)} onClick={()=>change(ids.filter(k=>k!==id))}>
              <b>{id.split("/")[1]}</b>{names[id] && <small>{names[id]}</small>}<X aria-hidden="true"/>
            </button>)}</div>
        </div>:null;
      })}
      <small>{ids.length?"新课题和新增敞口限于名单内资产，已有持仓与挂单仍会核对。":
        "留空时，投资负责人根据市场、持仓与情报自主选择研究对象。"}</small>
      {dirty && <small>当前生效 · {saved.map(assetName).join("、")||"自主选题"}</small>}
    </section>
    <label>搜索代码或资产名称<input type="search" name="trade-list-query" spellCheck={false} autoComplete="off" value={query} placeholder="例如 BTC、英伟达…"
      onChange={e=>search(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")e.preventDefault();}}/></label>
    {failed?<p role="alert">产品目录暂不可读。已选名单仍保留，重新打开配置可重试。</p>:
      !catalog?<p role="status">正在读取产品目录…</p>:<>
      {code==="NVIDA" && <button type="button" onClick={()=>search("NVDA")}>可能是英伟达 NVDA，查看匹配项</button>}
      <div className="tx-assets">{Object.entries(markets).map(([market,title])=>{
        const group=matches.filter(a=>a.market===market);
        if(!group.length)return null;
        return <div key={market}><strong>{title} · {group.length}</strong>
          <PageList key={code} size={4} items={group} render={a=>
            <button type="button" key={a.id} onClick={()=>change([...ids,a.id])}>
              <Plus size={16} aria-hidden="true"/>{a.code} <small>{a.name}</small></button>}/>
        </div>;
      })}</div>
      {!matches.length && <p role="status">没有更多匹配的基础资产，请核对已选名单或搜索词。</p>}
      {!!ids.length && <details className="tx-coverage"><summary>查看适用账户与实际产品</summary>
        <PageList items={ids} size={4} render={id=><div key={id}>{coverage(catalog,id)}</div>}/>
      </details>}
    </>}
  </fieldset>;
}

export function MyUniverse({desk,pool,catalog,configure}:{desk:Desk;pool:Pool;catalog:Catalog;configure:()=>void}) {
  const ids=desk.defaults?.tradeList??[];
  const covered=new Set(listedProducts(catalog,pool,ids).map(assetKey));
  return <section className="tx-card tx-universe">
    <div className="tx-line"><h3>我的交易名单</h3><button type="button" onClick={configure}>交易配置</button></div>
    {desk.settingsError?<p className="om-alert" role="alert">名单读取失败，暂缓新选题。{desk.settingsError}</p>:
      ids.length?<><div className="tx-stat">{ids.map(id=><small key={id} data-alert={!covered.has(id)}>
        {assetName(id)}{covered.has(id)?"":" · 此池未覆盖"}</small>)}</div>
      {!covered.size && <p className="om-alert">本资金池没有可用的名单资产。可切换资金池或修改名单，已有持仓和挂单仍需核对。</p>}</>:
      <><strong>自主选题</strong><p>名单留空，由负责人发现机会和风险。浏览品种不会改变研究范围。</p></>}
    {desk.defaults?.tradeListRevision!=null && <small>名单第 {desk.defaults.tradeListRevision} 版</small>}
  </section>;
}

export function TopicList({topics,mandate,readOnly}:{topics:ResearchTopic[];mandate:string;readOnly?:boolean}) {
  const rows=topics.toSorted((a,b)=>b.updated-a.updated || a.id.localeCompare(b.id));
  return <PageList items={rows} size={4} render={t=>
    <details key={t.id+"-"+t.updated} className="tx-topic">
      <summary><span>{t.asset && <b>{assetName(t.asset)} · </b>}{t.question}</span><small>{state(t.status)}</small></summary>
      <p>{t.status==="closed"?"退出理由":"关注理由"} · {t.reason}</p>
      {t.hypothesis && <p>当前假设 · {t.hypothesis}</p>}
      {t.counter && <p>反证 · {t.counter}</p>}
      {t.condition && <p>跟踪条件 · {t.condition}</p>}
      {t.invalidation && <p>失效边界 · {t.invalidation}</p>}
      {t.reviewAt && t.reviewAt>Date.now() && t.status!=="closed" && t.status!=="paused" && <p>独立复审 · {stamp(t.reviewAt)}</p>}
      <small>{[t.priority,t.source,t.created&&"加入 "+stamp(t.created),"更新 "+stamp(t.updated)].filter(Boolean).join(" · ")}</small>
      {!!t.refs.length && <p>证据引用 · {t.refs.join("、")}</p>}
      <div className="tx-line"><a href={"#"+mandate+"?tab=work&work="+encodeURIComponent(t.work)}>查看来源工作</a>
        {!readOnly &&
          <a href={"#"+mandate+"?topic="+encodeURIComponent(t.id)}>补充或纠正</a>}</div>
    </details>}/>;
}

export function EvidencePicker({chosen,choose}:{chosen:Product[];choose:(v:Product[])=>void}) {
  const [open,expand]=useState(false);
  const [catalog,set]=useState<Catalog>(),[failed,fail]=useState(false);
  const [q,find]=useState("");
  useEffect(()=>{
    if(!open || catalog)return;
    let active=true;
    fail(false);
    void get<Catalog>("catalog").then(v=>{if(active)set(v);}).catch(()=>{if(active)fail(true);});
    return ()=>{active=false;};
  },[open,catalog]);
  const rows=catalog?.products.filter(p=>!chosen.some(item=>item.id===p.id) && searchText(p).includes(q.trim().toUpperCase()))??[];
  return <details onToggle={e=>expand(e.currentTarget.open)}>
    <summary>补查跨市场证据{chosen.length?" · 已选 "+chosen.length+" 项":""}</summary>
    <p>可查名单外的产品。请在问题里说明关联性，本次沿用目标资产的行情截止时间，不会扩大交易名单。</p>
    <div className="om-picks">{chosen.map(p=><button key={p.id} type="button" onClick={()=>choose(chosen.filter(item=>item.id!==p.id))}>{productName(p)}<X/></button>)}</div>
    <label>搜索关联产品<input type="search" value={q} placeholder="代码、名称或场所" onChange={e=>find(e.target.value)}
      onKeyDown={e=>{if(e.key==="Enter")e.preventDefault();}}/></label>
    <div className="om-options">{failed?<p role="alert">目录暂不可用，请重新展开。</p>:!catalog?<p>读取产品目录…</p>:
      rows.length?<PageList key={q} size={4} items={rows} render={p=><button key={p.id} type="button" onClick={()=>choose([...chosen,p])}>
        <Plus/>{productName(p)}</button>}/>:<p>没有其他匹配产品。</p>}</div>
  </details>;
}
