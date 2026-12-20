import { useEffect, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import type { Desk, Report } from "../../../shared/agency";
import { dateFilters, get, kind, MarketFilters, PageList, Pages, periodText, stamp, state, subject, verdicts } from "./common";
import { hitDetail, triggerDetail } from "./Evidence";

type Decision={once?:boolean;exchange?:string;market?:string;period?:number;id:string;mandate:string;at:number;title:string;symbol:string;claim:string;status:Report["action"]|"scenario"|"revisit";risk?:string;riskText?:string;warnings?:number;version:number;orders?:number;issues?:number;outcome?:string;next?:string};
type Results={items:Decision[];total:number;hasMore:boolean};
const actions={...verdicts,scenario:"现金情景",revisit:"按原行情重新核实"};

export function Journal({route,desk}:{route:string;desk:Desk}){
  const params=new URLSearchParams(route.split("?")[1]);
  const page=Math.max(1,Number(params.get("page"))||1);
  const [result,set]=useState<{query:string;rows:Results}>(),[error,fail]=useState(false);
  const active=desk.mandates.filter(m=>m.status!=="closed" && (!m.latest || m.active));
  const version=Math.max(0,...desk.mandates.map(m=>m.updated));
  const saved=Object.fromEntries(params);
  const query=JSON.stringify({kind:"decisions",q:saved.q,symbol:saved.symbol,status:saved.status,
    period:saved.period?Number(saved.period):undefined,exchange:saved.exchange,market:saved.market,...dateFilters(saved),page});
  const rows=result?.query===query?result.rows:undefined;
  const focus=params.get("focus");
  useEffect(()=>{
    if(!rows || !focus)return;
    const entry=document.getElementById("decision-"+focus);
    entry?.focus({preventScroll:true});entry?.scrollIntoView({block:"nearest"});
  },[focus,query,!!rows]);
  useEffect(()=>{
    let alive=true;fail(false);
    void get<Results>("records",JSON.parse(query)).then(r=>{if(alive){set({query,rows:r});fail(false);}}).catch(()=>{if(alive)fail(true);});
    return ()=>{alive=false;};
  },[query,version]);
  function go(next:URLSearchParams){next.delete("focus");location.hash="records?"+next.toString();document.querySelector(".om-desk")?.scrollTo(0,0);}
  function from(id:string){return "records?"+new URLSearchParams({...saved,focus:id});}
  return <>
    <div className="tx-line tx-head"><h1>决策记录</h1><a href="#home">选择资金池与产品 <ArrowUpRight/></a></div>
    {!!active.length && <section className="tx-card"><h3>正在跟进</h3>
      <PageList items={active} render={m=><a className="om-mini" href={"#"+m.id} key={m.id}>
        <small>{stamp(m.updated)} · {state(m.status==="paused"?"paused":m.active?.state)}</small>
        <strong>{subject(m.current.profile.goal)}</strong>
        <span>{m.active?.stage==="research"?"研究 · ":""}
          {m.active?.problem||m.active?.wake?.reason||m.active?.task}</span>
        {m.active?.wake?.kind==="condition" && <p>{triggerDetail(m.active.wake,m.active.wakeScope?.interval??m.current.profile.market?.interval)}</p>}
        {m.active?.hit && <p>已触发 · {hitDetail(m.active)}</p>}
      </a>}/></section>}
    <form key={query} className="om-filter" onSubmit={e=>{
      e.preventDefault();
      const filters=new URLSearchParams();
      new FormData(e.currentTarget).forEach((value,key)=>{if(value)filters.set(key,String(value));});
      go(filters);
    }}>
      <label>搜索决策<input name="q" placeholder="目标、结论或编号" defaultValue={saved.q}/></label>
      <label>标的<input name="symbol" placeholder="如 BTC" defaultValue={saved.symbol}/></label>
      <MarketFilters saved={saved} exchange period="records"/>
      <label>开始日期<input type="date" name="start" defaultValue={saved.start}/></label>
      <label>结束日期<input type="date" name="end" defaultValue={saved.end}/></label>
      <label>判断类型<select name="status" defaultValue={params.get("status")??""}>
        <option value="">所有判断</option>{Object.entries(actions).filter(([k])=>k!=="deliver" && k!=="learn").map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select></label>
      <button className="om-primary"><Search/>查询</button><a href="#records">重置</a>
    </form>
    <section className="tx-card">
      {error?<p role="alert">未能读取判断记录。</p>:!rows?<p role="status">正在读取…</p>:<>
        <h3>判断时间线 · {rows.total} 版</h3>
        {!rows.items.length && <p>没有符合条件的判断。有新判断后，可逐版查看负责人用过的资料、风控结果和下一步。</p>}
        {rows.items.map(r=><a className="om-mini" key={r.id} id={"decision-"+r.id} data-selected={focus===r.id}
          onClick={e=>{if(!e.ctrlKey && !e.metaKey)history.replaceState(null,"","#"+from(r.id));}}
          href={"#"+r.mandate+"/"+r.id+"?from="+encodeURIComponent(from(r.id))}>
          <small>{[stamp(r.at*1000),r.market?.split(",").map(kind).join("、"),r.exchange,r.symbol,periodText(r.period)].filter(Boolean).join(" · ")} · 第 {r.version} 版 · {actions[r.status]}</small>
          <strong>{subject(r.title)} <ArrowUpRight/></strong><p>{r.claim}</p>
          <div className="tx-stat"><small>风控 · {r.riskText??state(r.risk)}</small>
            {!!r.warnings && <small>覆盖提示 {r.warnings} 项</small>}
            {!!r.issues && <small data-alert>待核实 {r.issues} 项</small>}
            <small>已提交订单 {r.orders??"未知"}</small>
            {r.outcome && <small>复盘 · {state(r.outcome)}</small>}</div>
          {r.next && <p>{r.once?"单次观察建议，未启动":"下一步"} · {r.next}</p>}
        </a>)}
        {(rows.hasMore || page>1) && <Pages page={page} more={rows.hasMore} turn={p=>{params.set("page",String(p));go(params);}}/>}
      </>}
    </section>
  </>;
}
