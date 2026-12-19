import { useEffect, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import type { Outcome, Study } from "../../../shared/agency";
import { get, kind, Pages, Raw, Sheet, stamp, state } from "./common";
import { OutcomeDetails, Research } from "./Evidence";

const filters:Record<string,string[]>={
  values:["OBSERVED_DATABASE_WRITE","RECONSTRUCTED_CLOSED_BAR"],
  definitions:["ACTIVE","INACTIVE"],signals:["ACTIVE","INACTIVE","DELETED"],
  studies:["reviewed","exploratory"],methods:["reviewed","exploratory"],
  questions:["pending","done"],outcomes:["MARKET_ONLY","INCOMPLETE"],
};
const names:Record<string,string>={
  values:"因子历史值",definitions:"因子定义",signals:"信号定义",triggers:"触发记录",
  studies:"研究实验",reviews:"独立复核",methods:"研究方法版本",outcomes:"到期复盘",questions:"研究与复盘问题",
};
const records=new Set(["studies","reviews","methods","outcomes","questions"]);
type Row={exchange?:string;period?:string;available_at?:number;id:string;title?:string;symbol?:string;market?:string;status?:string;at?:number;value?:number;detail?:Record<string,unknown>;mandate?:string;view?:string};
type Result={items:Row[];page:number;hasMore:boolean};

function Detail({type,item}:{type:string;item:Row}) {
  const study=item.mandate && ["studies","reviews","methods"].includes(type);
  return <>
    {study?<Research study={item.detail as unknown as Study} id={item.mandate!}/>:<>
      <h3>{item.title}</h3><p>{[item.exchange,item.symbol,item.period,item.at && stamp(item.at*1000)].filter(Boolean).join(" · ")}</p>
      {item.available_at && <p>{state(item.status)} · {stamp(item.available_at*1000)} 起可见</p>}
      {type==="outcomes"?<OutcomeDetails value={item.detail as unknown as Outcome}/>:<>
        {item.value!=null && <p>因子值 · {item.value}</p>}
        {type==="questions" && <p>{String(item.detail?.disposition??"等待负责人处理")}</p>}
        {type==="values" && item.exchange && item.symbol && item.period && <p><a href={"#home?"+new URLSearchParams({venue:item.exchange,symbol:item.symbol,period:item.period})}>查看相同市场与周期的当前行情 <ArrowUpRight/></a></p>}
        <Raw value={item.detail} title="原始数据与来源"/>
      </>}
    </>}
    {item.mandate && <a href={"#"+item.mandate+(item.view?"/"+item.view:"")}>查看对应投资判断与输入 <ArrowUpRight/></a>}
  </>;
}
const empty={q:"",symbol:"",market:"",period:"",status:"",start:"",end:""};
export function Laboratory({route}:{route:string}) {
  const params=new URLSearchParams(route.split("?")[1]);
  const type=params.get("kind")||"values",page=Math.max(1,Number(params.get("page"))||1),selected=params.get("row");
  const [pageData,load]=useState<{key:string;data:Result}>(),[error,setError]=useState(""),[detail,open]=useState<Row>();
  const [busy,pending]=useState(false);
  function go(change:Record<string,string>) {
    params.delete("focus");
    for(const [k,v] of Object.entries(change))if(v)params.set(k,v);else params.delete(k);
    const hash="lab?"+params.toString();
    if(!change.row)document.querySelector(".om-desk")?.scrollTo(0,0);
    if(change.row)history.replaceState(null,"","#lab?"+new URLSearchParams({...Object.fromEntries(params),row:"",focus:change.row}).toString());
    if(change.row){history.pushState({labReturn:true},"","#"+hash);window.dispatchEvent(new Event("hashchange"));}else location.hash=hash;
  }
  const saved=Object.fromEntries(Object.keys(empty).map(k=>[k,params.get(k)??""]));
  const key=JSON.stringify({kind:type,page,...saved});
  const rows=pageData?.key===key?pageData.data:undefined;
  useEffect(()=>{
    let live=true;pending(true);setError("");load(undefined);
    void get<Result>(records.has(type)?"records":"lab",{...JSON.parse(key),size:16,
      start:saved.start?Date.parse(saved.start+"T00:00:00+08:00")/1000:undefined,
      end:saved.end?Date.parse(saved.end+"T00:00:00+08:00")/1000+86400:undefined,
    }).then(r=>{if(live)load({key,data:r});}).catch(()=>{if(live)setError("暂时无法读取这一页，请检查研究服务。");}).finally(()=>{if(live)pending(false);});
    return ()=>{live=false;};
  },[key]);
  useEffect(()=>{
    open(undefined);
    if(!selected)return;
    let live=true;
    void get<Result>(records.has(type)?"records":"lab",{kind:type,row:selected}).then(r=>{
      if(!live)return;
      if(r.items.length)open(r.items[0]);
      else setError("未找到这条记录的原件。");
    })
      .catch(()=>{if(live)setError("原件暂时不可用。");});
    return ()=>{live=false;};
  },[type,selected]);
  const focus=params.get("focus");
  useEffect(()=>{
    if(!rows||!focus||selected||detail)return;
    const link=document.getElementById("result-"+focus);
    link?.focus({preventScroll:true});
    link?.scrollIntoView({block:"nearest"});
  },[focus,selected,rows,detail]);
  return <section className="om-lab">
    <div className="om-title"><div><p className="om-kicker">研究与验证</p><h1>{names[type]??"研究室"}</h1></div>
      <label>查看内容<select value={type} onChange={e=>go({...empty,kind:e.target.value,row:"",page:"1"})}>
        {Object.entries(names).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label>
    </div>
    <div className="tx-tabs">{["values","studies","reviews","outcomes","questions"].map(k=><button key={k} aria-pressed={type===k} onClick={()=>go({...empty,kind:k,page:"1",row:""})}>{names[k]}</button>)}</div>
    <form key={key} className="om-filter" onSubmit={e=>{
      e.preventDefault();go({...Object.fromEntries(new FormData(e.currentTarget)) as Record<string,string>,page:"1",row:""});
    }}>
      <label>关键词<input name="q" defaultValue={saved.q} type="search" placeholder="搜索名称或问题"/></label>
      {type!=="definitions" && type!=="signals" && <label>标的<input name="symbol" defaultValue={saved.symbol} placeholder="如 BTC"/></label>}
      {!["definitions","questions","outcomes"].includes(type) && <label>市场<select name="market" defaultValue={saved.market}>
        <option value="">全部</option><option value="CRYPTO">加密资产</option><option value="US_EQUITY">美股相关</option></select></label>}
      {type==="values" && <label>周期<select name="period" aria-label="周期" defaultValue={saved.period}>
        <option value="">全部周期</option>{["1m","3m","5m","15m","1h","4h","1d"].map(v=><option key={v}>{v}</option>)}</select></label>}
      {filters[type] && <label>状态<select name="status" defaultValue={saved.status}>
        <option value="">全部状态</option>{filters[type].map(v=><option key={v} value={v}>{type==="questions" && v==="pending"?"待处理":state(v)}</option>)}</select></label>}
      {type!=="definitions" && <><label>开始日期<input name="start" type="date" defaultValue={saved.start}/></label>
      <label>结束日期<input name="end" type="date" defaultValue={saved.end}/></label></>}
      <button className="om-primary" disabled={busy}><Search/>筛选</button>
      <button type="button" onClick={()=>go({...empty,page:"1",row:""})}>重置</button>
    </form>
    <div className="om-paper">
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">读取原始记录…</p>}
      {rows && !rows.items.length && <p className="om-quiet">当前范围没有记录。投资助手完成新研究后，这里会显示原件。</p>}
      {rows && rows.items.length>0 && <div className="om-records">
        <div className="om-columns"><span>记录</span><span>市场与标的</span><span>状态或结果</span><span>记录时间</span></div>
        {rows.items.map(r=><button className="om-result" id={"result-"+r.id} data-selected={focus===r.id||selected===r.id} key={r.id} onClick={()=>go({row:r.id})}>
          <strong>{r.title || names[type]}<small>{r.status && r.value!=null?state(r.status):r.id.slice(0,12)}</small></strong>
          <span>{[kind(r.market??""),r.exchange,r.symbol,r.period].filter(Boolean).join(" · ") || "—"}</span>
          <span>{r.value==null?type==="questions" && r.status==="pending"?"待处理":r.status?state(r.status):"—":Number(r.value.toPrecision(7))}</span>
          <time>{r.at?stamp(r.at*1000):"—"}</time><ArrowUpRight/></button>)}
      </div>}
      {rows && <Pages page={page} more={rows.hasMore} turn={n=>go({page:String(n),row:""})}/>}
    </div>
    {detail && <Sheet title={names[type]} close={()=>{if(history.state?.labReturn)history.back();else {params.set("focus",detail.id);params.delete("row");history.replaceState(null,"","#lab?"+params.toString());window.dispatchEvent(new Event("hashchange"));}}}>
      <Detail type={type} item={detail}/></Sheet>}
  </section>;
}
