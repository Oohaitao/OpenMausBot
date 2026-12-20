import { useEffect, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import type { Outcome, ResearchSkill, Study } from "../../../shared/agency";
import type { RepairChange } from "../../../shared/telegram";
import { Repair } from "./WorkTrack";
import { ResearchResult } from "./ResearchResult";
import { Artifact, dateFilters, get, kind, MarketFilters, Pages, periodText, Raw, Sheet, stamp, state } from "./common";
import { OutcomeDetails, Research } from "./Evidence";

const researchJobs=["program","skill","intelligence"];
const jobStates=["ready","running","waiting","done","blocked","unknown","cancelled"];
const filters:Record<string,string[]>={
  values:["OBSERVED_DATABASE_WRITE","RECONSTRUCTED_CLOSED_BAR"],
  definitions:["ACTIVE","INACTIVE"],signals:["ACTIVE","INACTIVE","DELETED"],
  program:jobStates,skill:jobStates,intelligence:jobStates,
  studies:["reviewed","exploratory"],methods:["reviewed","exploratory"],
  skills:["available","suspended","superseded"],repairs:["pending","rejected","deferred","approved","running","unknown","restored","failed","expired"],
  reviews:["consulted","unavailable","reviewed"],questions:["pending","investigating","waiting","answered","merged","abandoned","done"],outcomes:["MARKET_ONLY","INCOMPLETE"],
};
const names:Record<string,string>={
  values:"因子历史值",definitions:"因子定义",signals:"信号定义",triggers:"触发记录",
  program:"研究脚本",skill:"技能复用",intelligence:"公开情报",
  studies:"研究实验",skills:"技能版本",repairs:"故障处理",reviews:"历史复核",methods:"研究方法版本",outcomes:"到期复盘",questions:"研究与复盘问题",
};
const groups:Record<string,string[]>={
  自主研究:["studies","program","intelligence","methods"],技能库:["skills","skill"],
  复盘与问题:["outcomes","questions","reviews"],因子与信号:["values","definitions","signals","triggers"],故障处理:["repairs"],
};
const records=new Set([...researchJobs,"studies","reviews","methods","outcomes","questions","skills","repairs"]);
type Row={work?:string;reviewer?:string;exchange?:string;period?:string|number;available_at?:number;id:string;title?:string;symbol?:string;market?:string;status?:string;at?:number;value?:number;detail?:Record<string,unknown>;mandate?:string;view?:string};
type Result={total?:number;items:Row[];page:number;hasMore:boolean};

function recordState(type:string,status:string) {
  if(type==="questions" && status==="pending")return "待处理";
  if(status==="reviewed")return "历史复核";
  if(status==="consulted")return "已收到意见";
  if(type==="reviews" && status==="unavailable")return "未取得意见";
  return state(status);
}

type Opinion = {question:string;criteria?:string;refs?:string[];opinion?:{finding:string;counter:string;unknowns:string};problem?:string};
function Consultation({item}:{item:Row}) {
  const value=item.detail as Opinion;
  return <>
    <h3>{value.question}</h3>
    <p>{[item.reviewer,item.at && stamp(item.at*1000),recordState("reviews",item.status??"")].filter(Boolean).join(" · ")}</p>
    {value.criteria && <><h4>咨询要求</h4><p>{value.criteria}</p></>}
    {!!value.refs?.length && <p>指定材料 · {value.refs.join("、")}</p>}
    {value.opinion && <>
      <h4>专项意见</h4><p>{value.opinion.finding}</p>
      <h4>相反证据</h4><p>{value.opinion.counter}</p>
      <h4>仍待核实</h4><p>{value.opinion.unknowns}</p>
    </>}
    {value.problem && <p className="om-alert">{value.problem}</p>}
    <Raw value={value} title="咨询原件"/>
  </>;
}
function Detail({type,item}:{type:string;item:Row}) {
  const skill=type==="skills"?item.detail as unknown as ResearchSkill:undefined;
  const work=item.work??skill?.work??(type==="repairs"?item.id:undefined);
  const consultation=type==="reviews" && item.detail && !("training" in item.detail);
  const study=item.mandate && ["studies","reviews","methods"].includes(type);
  return <>
    {consultation?<Consultation item={item}/>:study?<Research study={item.detail as unknown as Study} id={item.mandate!}/>:<>
      <h3>{item.title}</h3><p>{[item.exchange,item.symbol,periodText(item.period),item.at && stamp(item.at*1000)].filter(Boolean).join(" · ")}</p>
      {item.available_at && <p>{state(item.status)} · {stamp(item.available_at*1000)} 起可见</p>}
      {researchJobs.includes(type) && item.mandate && item.detail?<ResearchResult type={type} mandate={item.mandate} detail={item.detail}/>:type==="outcomes"?<OutcomeDetails value={item.detail as unknown as Outcome}/>:<>
        {skill && <><p>{state(skill.status)} · 版本 {skill.version} · 使用 {skill.usage} 次</p>
          <p>适用问题 · {skill.question}</p><p>来源 · {skill.source}</p>
          {skill.params?.applies!=null && <p>适用条件 · {String(skill.params.applies)}</p>}
          {skill.code && <details><summary>查看版本脚本</summary><pre tabIndex={0}>{skill.code}</pre></details>}
          {skill.sample && item.mandate && <Artifact mandate={item.mandate} hash={skill.sample} title="首次成功样本"/>}
          {skill.dependsOn && <p>依赖 · {skill.dependsOn}</p>}
          {skill.inputs && <p>输入要求 · {skill.inputs.inputMode==="single"?"单产品，可逐一运行":"固定组合和顺序"} · {skill.inputs.intervalMode==="fixed"?"原周期":"可跨周期"}
            {skill.inputs.minimumBars?" · 至少 "+skill.inputs.minimumBars+" 根":""} · {skill.inputs.requiredFields.join("、")}</p>}
          {skill.signature && <Raw value={skill.signature} title="成功样本的合约与单位"/>}
          {skill.format && <p>原版输入要求 · {skill.format}</p>}
          {!!skill.outputFields?.length && <p>输出字段 · {skill.outputFields.join("、")}</p>}
          {skill.runtime && <p>运行环境指纹 · {skill.runtime}</p>}
          {skill.lastFailure && <p role="alert">最近故障 · {skill.lastFailure}</p>}</>}
        {type==="repairs" && <Repair change={item.detail as unknown as RepairChange}/>}
        {item.value!=null && <p>因子值 · {item.value}</p>}
        {type==="questions" && <p>{String(item.detail?.reason??item.detail?.disposition??"等待负责人处理")}</p>}
        {type==="values" && item.exchange && item.symbol && item.period && <p><a href={"#home?"+new URLSearchParams({venue:item.exchange,symbol:item.symbol,period:String(periodText(item.period)),market:item.market??""})}>查看相同市场与周期的当前行情 <ArrowUpRight/></a></p>}
        <Raw value={item.detail} title="原始数据与来源"/>
      </>}
    </>}
    {item.mandate && work && <a href={"#"+item.mandate+"?tab=work&work="+encodeURIComponent(work)}>追踪来源工作 <ArrowUpRight/></a>}
    {item.mandate && (!work || item.view) && <a href={"#"+item.mandate+(item.view?"/"+item.view:"")}>　查看对应投资判断与输入 <ArrowUpRight/></a>}
  </>;
}
const empty={exchange:"",q:"",symbol:"",market:"",period:"",status:"",start:"",end:""};
export function Laboratory({route}:{route:string}) {
  const params=new URLSearchParams(route.split("?")[1]);
  const type=params.get("kind")||"studies",page=Math.max(1,Number(params.get("page"))||1),selected=params.get("row");
  const group=Object.keys(groups).find(k=>groups[k].includes(type))??"自主研究";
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
      ...dateFilters(saved),period:records.has(type)?Number(saved.period)||undefined:saved.period,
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
    <div className="tx-line tx-head"><h1>研究室</h1>
      <div className="tx-tabs" aria-label="研究分组">{Object.entries(groups).map(([k,children])=>
        <button key={k} aria-pressed={group===k} onClick={()=>go({...empty,kind:children[0],page:"1",row:""})}>{k}</button>)}</div>
    </div>
    <div className="tx-tabs tx-subnav" aria-label="数据集">{groups[group].map(k=><button key={k} aria-pressed={type===k}
      onClick={()=>go({...empty,kind:k,page:"1",row:""})}>{names[k]}</button>)}</div>
    <form key={key} className="om-filter" onSubmit={e=>{
      e.preventDefault();go({...Object.fromEntries(new FormData(e.currentTarget)) as Record<string,string>,page:"1",row:""});
    }}>
      <label>关键词<input name="q" defaultValue={saved.q} type="search" placeholder="搜索名称或问题"/></label>
      {!["definitions","signals","skills"].includes(type) && <label>标的<input name="symbol" defaultValue={saved.symbol} placeholder="如 BTC"/></label>}
      {!["definitions","skills","repairs"].includes(type) && <MarketFilters saved={saved} exchange
        period={type==="values"?"lab":records.has(type)?"records":undefined}/>}
      {filters[type] && <label>状态<select name="status" defaultValue={saved.status}>
        <option value="">全部状态</option>{filters[type].map(v=><option key={v} value={v}>{recordState(type,v)}</option>)}</select></label>}
      {type!=="definitions" && <><label>开始日期<input name="start" type="date" defaultValue={saved.start}/></label>
      <label>结束日期<input name="end" type="date" defaultValue={saved.end}/></label></>}
      <button className="om-primary" disabled={busy}><Search/>筛选</button>
      <button type="button" onClick={()=>go({...empty,page:"1",row:""})}>重置</button>
    </form>
    <div className="om-paper">
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">读取原始记录…</p>}
      {rows && !rows.items.length && <p className="om-quiet">{type==="reviews"?"此范围没有历史复核记录。":"当前范围没有记录。"}</p>}
      {rows && rows.items.length>0 && <div className="om-records">
        <div className="om-columns"><span>记录</span><span>市场与标的</span><span>状态或结果</span><span>记录时间</span></div>
        {rows.items.map(r=><button className="om-result" id={"result-"+r.id} data-selected={focus===r.id||selected===r.id} key={r.id} onClick={()=>go({row:r.id})}>
          <strong>{r.title || names[type]}<small>{r.reviewer || (r.status && r.value!=null?recordState(type,r.status):r.id.slice(0,12))}</small></strong>
          <span>{[r.market?.split(",").map(kind).join("、"),r.exchange,r.symbol,periodText(r.period)].filter(Boolean).join(" · ") || "—"}</span>
          <span>{r.value==null?r.status?recordState(type,r.status):"—":Number(r.value.toPrecision(7))}</span>
          <time>{r.at?stamp(r.at*1000):"—"}</time><ArrowUpRight/></button>)}
      </div>}
      {rows?.total!=null && <small>共 {rows.total} 条记录</small>}
      {rows && (page>1 || rows.hasMore) && <Pages page={page} more={rows.hasMore} turn={n=>go({page:String(n),row:""})}/>}
    </div>
    {selected && <Sheet title={names[type]} close={()=>{if(history.state?.labReturn)history.back();else {params.set("focus",selected);params.delete("row");history.replaceState(null,"","#lab?"+params.toString());window.dispatchEvent(new Event("hashchange"));}}}>
      {detail?<Detail type={type} item={detail}/>:<p>{error||"正在读取原件…"}</p>}</Sheet>}
  </section>;
}
