import { useEffect, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import { get, kind, Pages, Raw, Sheet, stamp } from "./common";

const names:Record<string,string>={
  jobs:"研究作业",steps:"实验步骤",experiments:"实验结果",backtests:"历史回测",validation:"独立验证",
  definitions:"因子定义",values:"因子历史值",factors:"因子快照",strategies:"策略版本",
  signals:"信号定义",triggers:"触发记录",approval:"审批历史",questions:"复盘问题",history:"原始事件",
};
type Row = {id:string;title?:string;symbol?:string;market?:string;status?:string;at?:number;value?:number;detail?:Record<string,unknown>};
type Result = {items:Row[];page:number;hasMore:boolean};

function Detail({type,item}:{type:string;item:Row}) {
  const [step,set]=useState<Result>(),[page,turn]=useState(1);
  const [problem,fail]=useState("");
  useEffect(()=>{
    if(type!=="jobs")return;
    let live=true;
    void get<Result>("lab",{kind:"steps",page,job:item.id,size:5}).then(x=>{if(live)set(x);}).catch(()=>{if(live)fail("步骤当前不可用");});
    return ()=>{live=false;};
  },[type,item.id,page]);
  return <>
    <p className="om-mono">{item.id}</p><h3>{item.title}</h3>
    <p>{[item.symbol,kind(item.market||""),item.status,stamp(item.at && item.at*1000)].filter(Boolean).join(" · ")}</p>
    {step && <><h4>本次研究步骤</h4>{step.items.map(r=><article key={r.id} className="om-mini">
      <strong>{r.title}</strong><small>{r.status} · {stamp(r.at && r.at*1000)}</small>
      <Step id={r.id}/></article>)}
      {!step.items.length && <p>这份作业没有保留步骤。</p>}
      {(page>1 || step.hasMore) && <Pages page={page} more={step.hasMore} turn={turn}/>}</>}
    {problem && <p role="alert">{problem}</p>}
    <Raw value={item.detail} title="完整原件"/>
  </>;
}
function Step({id}:{id:string}) {
  const [row,set]=useState<Row>();
  return row?<Raw value={row.detail}/>:<button type="button" onClick={()=>void get<Result>("lab",{kind:"steps",row:id}).then(x=>set(x.items[0]))}>读取步骤原件</button>;
}
const empty={q:"",symbol:"",market:"",status:"",start:"",end:""};
export function Laboratory({route}:{route:string}) {
  const params=new URLSearchParams(route.split("?")[1]);
  const type=params.get("kind")||"jobs",page=Math.max(1,Number(params.get("page"))||1),selected=params.get("row");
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
    void get<Result>("lab",{...JSON.parse(key),size:16,
      start:saved.start?Date.parse(saved.start+"T00:00:00+08:00")/1000:undefined,
      end:saved.end?Date.parse(saved.end+"T00:00:00+08:00")/1000+86400:undefined,
    }).then(r=>{if(live)load({key,data:r});}).catch(()=>{if(live)setError("暂时无法读取这一页，请检查研究服务。");}).finally(()=>{if(live)pending(false);});
    return ()=>{live=false;};
  },[key]);
  useEffect(()=>{
    open(undefined);
    if(!selected)return;
    let live=true;
    void get<Result>("lab",{kind:type,row:selected}).then(r=>{if(live)open(r.items[0]);})
      .catch(()=>{if(live)setError("原件暂时不可用。");});
    return ()=>{live=false;};
  },[type,selected]);
  const focus=params.get("focus");
  useEffect(()=>{
    if(!rows||!focus||selected)return;
    const link=document.getElementById("result-"+focus);
    link?.focus({preventScroll:true});
    link?.scrollIntoView({block:"nearest"});
  },[focus,selected,rows]);
  return <section className="om-lab">
    <div className="om-title"><div><p className="om-kicker">研究与验证</p><h1>{names[type]??"研究室"}</h1></div>
      <label>查看内容<select value={type} onChange={e=>go({...empty,kind:e.target.value,row:"",page:"1"})}>
        {Object.entries(names).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label>
    </div>
    <form key={key} className="om-filter" onSubmit={e=>{
      e.preventDefault();go({...Object.fromEntries(new FormData(e.currentTarget)) as Record<string,string>,page:"1",row:""});
    }}>
      <label>关键词<input name="q" defaultValue={saved.q} type="search" placeholder="搜索名称或问题"/></label>
      <label>标的<input name="symbol" defaultValue={saved.symbol} placeholder="如 BTC"/></label>
      <label>市场<select name="market" defaultValue={saved.market}>
        <option value="">全部</option><option value="CRYPTO">加密资产</option><option value="US_EQUITY">美股相关</option></select></label>
      <label>状态<input name="status" defaultValue={saved.status} placeholder="如 COMPLETED"/></label>
      <label>开始日期<input name="start" type="date" defaultValue={saved.start}/></label>
      <label>结束日期<input name="end" type="date" defaultValue={saved.end}/></label>
      <button className="om-primary" disabled={busy}><Search/>筛选</button>
      <button type="button" onClick={()=>go({...empty,page:"1",row:""})}>重置</button>
    </form>
    <div className="om-paper">
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">读取原始记录…</p>}
      {rows && !rows.items.length && <p className="om-quiet">当前范围没有记录。可以调整筛选或查看其他研究内容。</p>}
      {rows && rows.items.length>0 && <div className="om-records">
        <div className="om-columns"><span>记录</span><span>市场与标的</span><span>状态或结果</span><span>记录时间</span></div>
        {rows.items.map(r=><button className="om-result" id={"result-"+r.id} data-selected={focus===r.id||selected===r.id} key={r.id} onClick={()=>go({row:r.id})}>
          <strong>{r.title || names[type]}<small>{r.id.slice(0,14)}</small></strong>
          <span>{[kind(r.market??""),r.symbol].filter(Boolean).join(" · ") || "—"}</span>
          <span>{r.value==null?r.status||"—":Number(r.value.toPrecision(7))}</span>
          <time>{stamp(r.at && r.at*1000)}</time><ArrowUpRight/></button>)}
      </div>}
      {rows && <Pages page={page} more={rows.hasMore} turn={n=>go({page:String(n),row:""})}/>}
    </div>
    {detail && <Sheet title={names[type]} close={()=>{if(history.state?.labReturn)history.back();else {params.set("focus",detail.id);params.delete("row");history.replaceState(null,"","#lab?"+params.toString());window.dispatchEvent(new Event("hashchange"));}}}>
      <Detail type={type} item={detail}/></Sheet>}
  </section>;
}
