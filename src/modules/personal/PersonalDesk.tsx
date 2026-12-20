import { lazy, Suspense, useEffect, useState } from "react";
import { ChartCandlestick, Settings2 } from "lucide-react";
import type { Desk, Mandate, MarketContext, Product, Summary } from "../../../shared/agency";
import { get, Sheet } from "./common";
import { Defaults, Edit } from "./Edit";
import { productName } from "./Universe";
import { Details } from "./Details";
import { Laboratory } from "./Laboratory";
import "./desk.css";
import { Trading } from "./Trading";
import { Journal } from "./Journal";

const CollectionWorkspace=lazy(()=>import("../quant/CollectionWorkspace").then(m=>({default:m.CollectionWorkspace})));

export function PersonalDesk({embedded=false}:{embedded?:boolean}={}) {
  useEffect(()=>{
    const previous=document.title;
    document.title="交易系统 · OpenMausBot";
    return ()=>{ document.title=previous; };
  },[]);
  const [route,setRoute]=useState(location.hash.slice(1)||"home");
  const [desk,show]=useState<Desk>(),[m,display]=useState<Mandate>();
  const [error,fail]=useState(""),[busy,setBusy]=useState(false);
  const [draft,prepare]=useState<{goal:string;domain:"investment";market:MarketContext;existing?:Summary;evidenceProducts?:string[];evidenceTitle?:string}|undefined>();
  const [sheet,open]=useState<"create"|"edit"|"once"|"settings">();
  const [refresh,update]=useState(0);
  const [key,view]=route.split("?")[0].split("/");
  useEffect(()=>{document.querySelector(".om-desk")?.scrollTo(0,0);},[key,view]);
  const lab=key==="lab",journal=key==="records",collection=key==="collection";
  const home=!lab && !journal && !collection && !/^[a-f0-9-]{36}$/.test(key);
  const record=m?.id===key?m:undefined;
  useEffect(()=>{
    const hash=()=>{setRoute(location.hash.slice(1)||"home");fail("");open(undefined);};
    window.addEventListener("hashchange",hash);
    return ()=>window.removeEventListener("hashchange",hash);
  },[]);
  useEffect(()=>{
    let live=true;
    const fetchData=async()=>{
      try{
        const [data,entry]=await Promise.all([get<Desk>("trading"),!home && !lab && !journal && !collection?get<Mandate>("mandates/"+key):undefined]);
        if(live){
          show(data);
          if(entry && entry.domain!=="investment")throw new Error("这不是交易委托");
          display(entry);
        }
      }catch(e){if(live)fail(e instanceof Error?e.message:"当前无法连接投资服务");}
    };
    void fetchData();
    const job=setInterval(()=>{if(!document.hidden && !lab && !collection)void fetchData();},home||journal?15000:7000);
    return ()=>{live=false;clearInterval(job);};
  },[key,refresh,home,lab,journal,collection]);
  useEffect(()=>{
    if(!record || record.status!=="active" || !new URLSearchParams(route.split("?")[1]).has("edit"))return;
    prepare(undefined);open("edit");
    history.replaceState(history.state,"","#"+record.id);setRoute(record.id);
  },[record?.id,route]);
  async function send<T>(url:string,body:object) {
    if(busy)return;
    fail("");setBusy(true);
    try {
      const data=await get<T>(url,{event:crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-"),...body});
      update(n=>n+1);open(undefined);return data;
    } catch(e){fail(e instanceof Error?e.message:"未能提交，请稍后再试");}
    finally {setBusy(false);}
  }
  function create(goal:string,market:MarketContext,existing?:Summary,evidence?:Product) {
    prepare({goal,market,domain:"investment",existing,evidenceProducts:evidence?[evidence.id]:undefined,evidenceTitle:evidence?productName(evidence):undefined});
    open(existing?"once":"create");
  }
  async function start(goal:string,market:MarketContext) {
    const agent=desk?.defaults?.agent??desk?.agents.find(a=>a.name==="投资负责人")?.id;
    if(!agent)return;
    const result=await send<{id:string}>("mandates",{domain:"investment",profile:{goal,agent,market,timezone:"Asia/Singapore",memory:true,constraints:""}});
    if(result)location.hash=result.id;
  }
  const act=(data:Record<string,unknown>)=>send("mandates/"+key+"/action",{version:record?.revisions.at(-1)?.version,...data});
  const errorBox=error && <div className="om-alert" role="alert">{error}<button onClick={()=>{fail("");update(n=>n+1);}}>重新读取</button></div>;
  return <div className="om-desk tx" data-embedded={embedded || undefined} lang="zh-CN"><button className="om-skip" onClick={()=>document.getElementById("desk-content")?.focus()}>跳到主要内容</button><header className="om-mast"><div>
    {!embedded && <a href="/trade" className="om-brand"><ChartCandlestick/>OpenMausBot</a>}
    <nav aria-label="交易"><a href="#home" aria-current={home?"page":undefined}>交易概览</a>
      <a href="#records" aria-current={journal||record?"page":undefined}>决策记录</a>
      <a href="#lab" aria-current={lab?"page":undefined}>研究室</a>
      <a href="#collection" aria-current={collection?"page":undefined}>数据采集</a>{!embedded && <a href="/agents">智能体</a>}</nav>
    <button type="button" aria-label="交易配置" title="交易配置" className="tx-settings" onClick={()=>open("settings")}><Settings2/><span>交易配置</span></button>
  </div></header>
  <main id="desk-content" tabIndex={-1}>{!sheet && errorBox}
    {!desk && !error && <p role="status">读取账户目录…</p>}
    {collection && <div className="tx-collection">
      <p>采集名单决定持续保存哪些行情。投资负责人使用的交易名单可在「交易配置」中单独设置。</p>
      <Suspense fallback={<p role="status">正在读取采集配置…</p>}><CollectionWorkspace/></Suspense>
    </div>}
    {desk && (home?<Trading key={route} desk={desk} create={create} start={start} busy={busy} configure={()=>open("settings")}/>:journal?<Journal route={route} desk={desk}/>:lab?<Laboratory route={route}/>:
      record?<Details key={record.id} m={record} desk={desk} route={route} viewId={view} busy={busy} edit={once=>{prepare(undefined);open(once?"once":"edit");}} act={act}/>:null)}
    <footer>OpenMausBot　·　个人投资系统　 /　时间 UTC+8　 /　投资观察不下单</footer>
  </main>
  {sheet && desk && <Sheet title={{settings:"交易配置",create:"交代投资目标",edit:"修订投资目标与约束",once:draft?.evidenceProducts?"补充关联证据":"单次提问"}[sheet]} close={()=>{open(undefined);fail("");}}>
    {errorBox}
    {sheet==="settings"?<>
      <a href="#collection" onClick={()=>open(undefined)}>管理行情采集与历史回填</a>
      <Defaults desk={desk} busy={busy} save={async data=>{await send("defaults",data);}}/></>:
      <Edit desk={desk} draft={draft} m={record} once={sheet==="once"} busy={busy} save={async data=>{
        if(sheet==="create"){
          const result=await send<{id:string}>("mandates",data);
          if(result)location.hash=result.id;
        } else if(sheet==="once") {
          const target=draft?.existing??record;
          if(!target)return;
          const result=await send<{work:string}>("mandates/"+target.id+"/action",{action:"ask",once:true,text:data.text,
            assessmentScope:data.profile.assessmentScope,
            context:draft?.evidenceProducts?undefined:data.profile.market,evidenceProducts:draft?.evidenceProducts,
            view:draft?.existing?.latest?.id??view,override:data.override});
          if(result)location.hash=target.id+"?tab=work&work="+result.work;
        } else await act({action:"revise",text:data.text,profile:data.profile,override:data.override});
      }}/>}
  </Sheet>}</div>;
}
