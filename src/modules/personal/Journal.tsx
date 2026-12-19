import { useEffect, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import type { Desk, Report } from "../../../shared/agency";
import { get, PageList, Pages, stamp, state, subject, verdicts } from "./common";

type Decision={id:string;mandate:string;at:number;title:string;symbol:string;claim:string;status:Report["action"]|"scenario"|"revisit";risk?:string;version:number;orders?:number;issues?:number;outcome?:string;next?:string};
type Results={items:Decision[];total:number;hasMore:boolean};
const actions={...verdicts,scenario:"现金情景",revisit:"历史复核"};

export function Journal({route,desk}:{route:string;desk:Desk}){
  const params=new URLSearchParams(route.split("?")[1]);
  const page=Math.max(1,Number(params.get("page"))||1);
  const [rows,set]=useState<Results>(),[error,fail]=useState(false);
  const active=desk.mandates.filter(m=>m.status!=="closed" && (!m.latest || m.active));
  const version=desk.mandates[0]?.updated;
  const query=JSON.stringify({kind:"decisions",q:params.get("q")??"",status:params.get("status")??"",page});
  useEffect(()=>{
    let alive=true;
    void get<Results>("records",JSON.parse(query)).then(r=>{if(alive){set(r);fail(false);}}).catch(()=>{if(alive)fail(true);});
    return ()=>{alive=false;};
  },[query,version]);
  function go(next:URLSearchParams){location.hash="records?"+next.toString();}
  return <>
    <div className="tx-line tx-head"><h1>决策记录</h1><a href="#home">选择产品与研究范围 <ArrowUpRight/></a></div>
    {!!active.length && <section className="tx-card"><h3>正在跟进</h3>
      <PageList items={active} render={m=><a className="om-mini" href={"#"+m.id} key={m.id}>
        <small>{stamp(m.updated)} · {state(m.status==="paused"?"paused":m.active?.state)}</small>
        <strong>{subject(m.current.profile.goal)}</strong>
        <span>{m.active?.problem||m.active?.wake?.reason||m.active?.task}</span>
      </a>}/></section>}
    <form key={query} className="tx-picker" onSubmit={e=>{
      e.preventDefault();
      const filters=new URLSearchParams();
      new FormData(e.currentTarget).forEach((value,key)=>filters.set(key,String(value)));
      go(filters);
    }}>
      <input name="q" aria-label="搜索决策" placeholder="品种、结论或编号" defaultValue={params.get("q")??""}/>
      <select name="status" aria-label="判断类型" defaultValue={params.get("status")??""}>
        <option value="">所有判断</option>{Object.entries(actions).filter(([k])=>k!=="deliver" && k!=="learn").map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select>
      <button className="om-primary"><Search/>查询</button><a href="#records">重置</a>
    </form>
    <section className="tx-card">
      {error?<p role="alert">未能读取判断记录。</p>:!rows?<p role="status">正在读取…</p>:<>
        <h3>判断时间线 · {rows.total} 版</h3>
        {!rows.items.length && <p>没有符合条件的判断。收到新结论后，可在这里逐版查看当时的输入、研究、取舍、风控和回执。</p>}
        {rows.items.map(r=><a className="om-mini" key={r.id} href={"#"+r.mandate+"/"+r.id}>
          <small>{stamp(r.at*1000)} · {r.symbol} · 第 {r.version} 版 · {actions[r.status]}</small>
          <strong>{subject(r.title)} <ArrowUpRight/></strong><p>{r.claim}</p>
          <div className="tx-stat"><small>风控 · {state(r.risk)}</small>
            {!!r.issues && <small data-alert>待核实 {r.issues} 项</small>}
            <small>已提交订单 {r.orders??"未知"}</small>
            {r.outcome && <small>复盘 · {state(r.outcome)}</small>}</div>
          {r.next && <p>下一步 · {r.next}</p>}
        </a>)}
        {(rows.hasMore || page>1) && <Pages page={page} more={rows.hasMore} turn={p=>{params.set("page",String(p));go(params);}}/>}
      </>}
    </section>
  </>;
}
