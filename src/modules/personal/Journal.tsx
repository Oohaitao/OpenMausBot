import { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import {nextLabels,type Desk,type Report,type DecisionPreview} from "../../../shared/agency";
import { dateFilters, get, kind, MarketFilters, PageList, Pages, Sheet, periodText, stamp, startRead, state, subject, verdicts } from "./common";
import { DecisionNotes, hitDetail, triggerDetail, MarketEvidence, useProvided } from "./Evidence";

import { ExecutionHistory } from "./LiveControls";
import { commitment } from "./MandateOverview";

function Preview({row,from,close,invalidate,scope,failed}:{
  row:Decision;from:string;close:()=>void;invalidate:(key:string)=>void;scope:string;failed:()=>void;
}){
  const [data,set]=useState<DecisionPreview>();
  useEffect(()=>{
    const path="mandates/"+row.mandate+"/decisions/"+encodeURIComponent(row.id);
    return startRead(signal=>get<DecisionPreview>(path,undefined,signal),m=>{
      if(m.id!==row.mandate || m.view?.id!==row.id || m.view.withdrawn || !m.work.some(w=>w.id===m.view.work))invalidate(scope);
      else set(m);
    },error=>{
      if([401,403,404,409].includes((error as {status?:number})?.status??0))invalidate(scope);
      else failed();
    });
  },[row.mandate,row.id,scope,invalidate,failed]);
  const v=data?.view;
  return <Sheet title={"判断详情 · 第 "+row.version+" 版"} close={close}>
    <div className="tx-line"><strong>{row.symbol} · {actions[row.status]}</strong><small>{stamp(row.at*1000)}</small></div>
    {data && v?<><p>{v.claim}</p>
      <a href={"#"+row.mandate+"/"+row.id+"?from="+encodeURIComponent(from)}>完整判断、研究与记忆 <ArrowUpRight/></a>
      <PreviewEvidence m={data} v={v}/></>:<p>正在加载判断与证据…</p>}
  </Sheet>;
}
function PreviewEvidence({m,v}:{m:DecisionPreview;v:Report}){
  const [expanded,expand]=useState(false);
  const provided=useProvided(m,expanded?v:undefined);
  const trigger=triggerDetail(v.next,v.next.interval??m.work.find(w=>w.id===v.work)?.context?.interval);
  return <>
    <DecisionNotes v={v}/>
    <ExecutionHistory view={v}/>
    <h3>当时的后续建议</h3><p>{[nextLabels[v.next.kind],trigger].filter(Boolean).join(" · ")}</p>
    {v.snapshot && (expanded?<MarketEvidence m={m} v={v} provided={provided}/>:
      <button type="button" onClick={()=>expand(true)}>读取当时的行情与核算原件</button>)}
  </>;
}

type Decision={once?:boolean;exchange?:string;market?:string;period?:number;id:string;mandate:string;at:number;title:string;symbol:string;claim:string;status:Report["action"]|"scenario"|"revisit"|"paper";risk?:string;riskText?:string;warnings?:number;version:number;orders?:number;executionText?:string;issues?:number;outcome?:string;next?:string};
type Results={items:Decision[];total:number;hasMore:boolean};
const actions={...verdicts,paper:"模拟复盘",scenario:"现金情景",revisit:"按原行情重新核实"};

export function Journal({route,desk,invalidate,owner,denied,deselect}:{
  route:string;desk:Desk;invalidate:(key:string)=>void;owner:string;denied:ReadonlySet<string>;deselect:()=>void;
}){
  const params=new URLSearchParams(route.split("?")[1]);
  const page=Math.max(1,Number(params.get("page"))||1);
  const [result,set]=useState<{query:string;rows:Results}>(),[error,fail]=useState(false);
  const [previewError,previewFailed]=useState(false);
  const failed=useCallback(()=>{previewFailed(true);deselect();},[deselect]);
  const active=desk.mandates.filter(m=>{
    const {tracking,work,next}=commitment(m);
    return tracking && (!m.latest || work) && (!work?.wake || next);
  });
  const accessible=new Map(desk.mandates.filter(m=>m.domain==="investment").map(m=>[m.id,m]));
  function scope(row:Decision){
    const m=accessible.get(row.mandate)!;
    return JSON.stringify([owner,row.mandate,row.id,m.current.version,m.history?.access,m.history?.settings,m.history?.results??m.updated]);
  }
  const version=JSON.stringify(desk.mandates.map(m=>[m.id,m.history?.results??m.updated]));
  const access=JSON.stringify(desk.mandates.map(m=>[m.id,m.history?.access,m.history?.settings]));
  const saved=Object.fromEntries(params);
  const query=JSON.stringify({kind:"decisions",q:saved.q,symbol:saved.symbol,status:saved.status,
    period:saved.period?Number(saved.period):undefined,exchange:saved.exchange,market:saved.market,...dateFilters(saved),page});
  const key=query+access+version;
  const pageData=result?.query===key?result.rows:undefined;
  const items=pageData?.items.filter(row=>accessible.has(row.mandate) && !denied.has(scope(row)))??[];
  const suppressed=(pageData?.items.length??0)-items.length;
  const rows=pageData && {...pageData,items,total:Math.max(0,pageData.total-suppressed)};
  const focus=params.get("focus");
  const selected=rows?.items.find(r=>r.id===saved.row);
  function inspect(id?:string){
    previewFailed(false);
    const next=new URLSearchParams(params);
    if(id){next.set("focus",id);next.set("row",id);}else next.delete("row");
    history.replaceState(history.state,"","#records?"+next);
    window.dispatchEvent(new Event("hashchange"));
  }
  useEffect(()=>{
    if(!rows || !focus || selected)return;
    const entry=document.getElementById("decision-"+focus);
    entry?.focus({preventScroll:true});entry?.scrollIntoView({block:"nearest"});
  },[focus,query,!!rows,selected?.id]);
  useEffect(()=>{
    fail(false);
    return startRead(signal=>get<Results>("records",JSON.parse(query),signal),
      rows=>set({query:key,rows}),()=>{set(undefined);fail(true);deselect();});
  },[query,key,deselect]);
  function go(next:URLSearchParams){next.delete("focus");location.hash="records?"+next.toString();document.querySelector(".om-desk")?.scrollTo(0,0);}
  function from(id:string){return "records?"+new URLSearchParams({...saved,row:"",focus:id});}
  return <>
    <div className="tx-line tx-head"><h1>决策记录</h1>
      <div className="tx-tabs">{[["","全部"],["propose","调仓提案"],["wait","等待"],["hold","维持"],["unresolved","待核实"],["scenario","现金情景"],["paper","模拟复盘"]].map(([key,label])=>
        <button key={key} aria-pressed={(saved.status??"")===key} onClick={()=>{params.set("status",key);params.delete("page");go(params);}}>{label}</button>)}</div><a href="#home">选择资金池与产品 <ArrowUpRight/></a></div>
    {!!active.length && <details className="tx-card"><summary>正在跟进 · {active.length}</summary>
      <PageList items={active} render={m=><a className="om-mini" href={"#"+m.id} key={m.id}>
        <small>{stamp(m.updated)} · {state(m.status==="paused"?"paused":m.active?.state)}</small>
        <strong>{subject(m.current.profile.goal)}</strong>
        <span>{m.active?.stage==="research"?"研究 · ":""}
          {m.active?.problem||m.active?.wake?.reason||m.active?.task}</span>
        {m.active?.wake?.kind==="condition" && <p>{triggerDetail(m.active.wake,m.active.wakeScope?.interval??m.current.profile.market?.interval)}</p>}
        {m.active?.hit && <p>已触发 · {hitDetail(m.active)}</p>}
      </a>}/></details>}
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
        {previewError && <p role="alert">读取原件失败，请重新选择。</p>}
        {suppressed>0 && <p role="status">部分判断无法确认查看权限，已隐藏。</p>}
        {!rows.items.length && <p>没有符合条件的判断。有新判断后，可逐版查看负责人用过的资料、风控结果和下一步。</p>}
        <div className="om-records tx-journal">
          <div className="om-columns"><span>时间 / 版本</span><span>市场与标的</span><span>判断</span><span>负责人结论</span><span>风控与执行</span></div>
          {rows.items.map(r=><button type="button" key={r.id} className="om-result" id={"decision-"+r.id} data-selected={focus===r.id}
            onClick={()=>inspect(r.id)}>
            <time>{stamp(r.at*1000)}<small>第 {r.version} 版</small></time>
            <span>{r.symbol||"全市场"}<small>{[r.market?.split(",").map(kind).join("、"),r.exchange,periodText(r.period)].filter(Boolean).join(" · ")}</small></span>
            <strong>{actions[r.status]}{r.once && <small>单次</small>}</strong>
            <span className="tx-clip">{r.claim}</span>
            {r.status==="paper"?<span>独立模拟结果</span>:<span>{r.riskText??state(r.risk)}<small>{r.executionText??"执行待核实"} · {r.warnings??0} 项提示 · {r.issues??0} 项待核实</small></span>}<ArrowUpRight/>
          </button>)}
        </div>
        {selected && <Preview key={selected.id+key} row={selected} scope={scope(selected)} failed={failed} from={from(selected.id)} close={()=>inspect()} invalidate={invalidate}/>}
        {(rows.hasMore || page>1) && <Pages page={page} more={rows.hasMore} turn={p=>{params.set("page",String(p));go(params);}}/>}
      </>}
    </section>
  </>;
}
