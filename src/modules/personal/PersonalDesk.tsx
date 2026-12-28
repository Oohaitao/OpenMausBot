import { repairScope } from "../../../shared/telegram";
import { lazy, Suspense, useEffect, useState } from "react";
import { ChartCandlestick, Settings2 } from "lucide-react";
import type { Desk, Mandate, MarketContext, Product, Summary } from "../../../shared/agency";
import { get, Sheet } from "./common";
import { Defaults, Edit } from "./Edit";
import { productName } from "./Universe";
import { Details } from "./Details";
import { Repair } from "./WorkTrack";
import { Laboratory } from "./Laboratory";
import "./desk.css";
import { Trading } from "./Trading";
import {LiveNotices, LiveProvider, PauseLive} from "./LiveControls";
import { Journal } from "./Journal";

const SettingsWorkspace=lazy(()=>import("../quant/QuantSettingsWorkspace").then(m=>({default:m.QuantSettingsWorkspace})));
const CollectionWorkspace=lazy(()=>import("../quant/CollectionWorkspace").then(m=>({default:m.CollectionWorkspace})));
const SignalWorkspace=lazy(()=>import("../quant/SignalWorkspace").then(m=>({default:m.SignalWorkspace})));
const MacroWorkspace=lazy(()=>import("../quant/MacroWorkspace").then(m=>({default:m.MacroWorkspace})));

export function PersonalDesk({embedded=false,onOpenChat,unreadCount=0,alertCount=0}:{embedded?:boolean;onOpenChat?:(path?:string)=>void;unreadCount?:number;alertCount?:number}={}) {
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
  const settings=key==="settings",lab=key==="lab",journal=key==="records",collection=key==="collection",macro=key==="macro",signals=key==="signals";
  const mandate=/^[a-f0-9-]{36}$/.test(key);
  const home=!settings && !lab && !journal && !collection && !macro && !signals && !mandate;
  const record=m?.id===key?m:undefined;
  useEffect(()=>{
    const hash=()=>{setRoute(location.hash.slice(1)||"home");fail("");open(undefined);};
    window.addEventListener("hashchange",hash);
    return ()=>window.removeEventListener("hashchange",hash);
  },[]);
  useEffect(()=>{
    let live=true,running=false,version:number|undefined;
    const fetchData=async()=>{
      if(running || document.hidden)return;
      running=true;
      try{
        const data=await get<Desk>("trading");
        if(!live)return;
        show(data);
        const updated=data.mandates.find(row=>row.id===key)?.updated;
        if(mandate && (updated===undefined || version!==updated)){
          const entry=await get<Mandate>("mandates/"+key);
          if(!live)return;
          if(entry.domain!=="investment")throw new Error("这不是交易委托");
          version=entry.updated;
          display(entry);
        }
      }catch(e){if(live)fail(e instanceof Error?e.message:"当前无法连接投资服务");}
      finally {running=false;}
    };
    const visible=()=>{if(!document.hidden)void fetchData();};
    void fetchData();
    const job=mandate || home || journal?setInterval(visible,mandate?15000:30000):undefined;
    document.addEventListener("visibilitychange",visible);
    return ()=>{live=false;clearInterval(job);document.removeEventListener("visibilitychange",visible);};
  },[key,refresh,mandate,home,journal]);
  useEffect(()=>{
    if(!record || record.status==="closed" || !new URLSearchParams(route.split("?")[1]).has("edit"))return;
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
    const delivery=desk?.channels.find(c=>c.investmentAgent===agent);
    const result=await send<{id:string}>("mandates",{domain:"investment",profile:{goal,agent,market,delivery,timezone:"Asia/Singapore",memory:true,constraints:""}});
    if(result)location.hash=result.id;
  }
  const act=(data:Record<string,unknown>)=>send("mandates/"+key+"/action",{version:record?.revisions.at(-1)?.version,...data});
  const errorBox=error && <div className="om-alert" role="alert">{error}<button onClick={()=>{fail("");update(n=>n+1);}}>重新读取</button></div>;
  return <LiveProvider><div className="om-desk tx" data-embedded={embedded || undefined} lang="zh-CN"><button className="om-skip" onClick={()=>document.getElementById("desk-content")?.focus()}>跳到主要内容</button><header className="om-mast"><div>
    {!embedded && <a href="/trade" className="om-brand"><ChartCandlestick/>OpenMausBot</a>}
    <nav aria-label="交易"><a href="#home" aria-current={home?"page":undefined}>交易概览</a>
      <a href="#records" aria-current={journal||record?"page":undefined}>决策记录</a>
      <a href="#lab" aria-current={lab?"page":undefined}>研究室</a>
      <a href="#signals" aria-current={signals?"page":undefined}>信号系统</a>
      <a href="#macro" aria-current={macro?"page":undefined}>宏观情报</a>
      <a href="#collection" aria-current={collection?"page":undefined}>数据采集</a>
      <a href="#settings" aria-current={settings?"page":undefined}>系统设置</a>{!embedded && <a href="/agents" className="om-chat-link" onClick={onOpenChat?(e)=>{if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||e.button!==0)return;e.preventDefault();onOpenChat("/agents");}:undefined}>智能体{(unreadCount>0||alertCount>0) && <span className="om-chat-badge" data-alert={alertCount>0||undefined} aria-label={`${unreadCount} 条未读，${alertCount} 条未读告警`}>{unreadCount+alertCount>99?"99+":unreadCount+alertCount}</span>}</a>}</nav>
    <PauseLive/>
    <button type="button" aria-label="交易配置" title="交易配置" className="tx-settings" onClick={()=>open("settings")}><Settings2/><span>交易配置</span></button>
  </div></header>
  <main id="desk-content" tabIndex={-1}>{!sheet && errorBox}
    <LiveNotices/>
    {!desk && !error && <p role="status">读取账户目录…</p>}
    {desk?.hostRepairs?.filter(c=>key==="repairs" || c.status==="pending" || c.status==="deferred").map(c=>
      <details key={c.id} open={key==="repairs"}><summary className="tx-request">
        大总管 · {c.status==="pending"?"待本人决定":c.status==="deferred"?"已暂缓":"宿主维修"} · {c.problem}
      </summary><Repair change={c} busy={busy} decide={decision=>send("repairs/"+c.id,{decision,scopeProof:repairScope(c)})}/></details>)}
    {desk?.mandates.flatMap(entry=>entry.pendingRepairs?.map(r=><a key={r.id} className="tx-request" href={"#"+entry.id+"?tab=work&work="+r.id}>
      大总管待批自愈 · {r.problem}　查看并处理 →</a>)??[])}
    {signals && <div className="tx-collection tx-signals">
      <Suspense fallback={<p role="status">读取信号和实时监测…</p>}><SignalWorkspace route={route} mandates={desk?.mandates??[]}/></Suspense>
    </div>}
    {settings && <div className="tx-collection tx-system">
      <Suspense fallback={<p role="status">读取系统设置…</p>}><SettingsWorkspace/></Suspense>
    </div>}
    {macro && desk && <div className="tx-collection tx-macro">
      <Suspense fallback={<p role="status">正在读取宏观新闻情报…</p>}>
        <MacroWorkspace team={[...desk.agents,...(desk.collaborators??[])]}/>
      </Suspense>
    </div>}
    {collection && <div className="tx-collection">
      <Suspense fallback={<p role="status">正在读取采集配置…</p>}><CollectionWorkspace/></Suspense>
    </div>}
    {desk && (home?<Trading key={route} desk={desk} create={create} start={start} busy={busy} change={(id,version,action)=>void send("mandates/"+id+"/action",{action,version})} configure={()=>open("settings")}/>:journal?<Journal route={route} desk={desk}/>:lab?<Laboratory route={route}/>:
      record?<Details key={record.id} m={record} desk={desk} route={route} viewId={view} busy={busy} edit={once=>{prepare(undefined);open(once?"once":"edit");}} act={act}/>:null)}
  </main>
  {sheet && desk && <Sheet title={{settings:"交易配置",create:"交代投资目标",edit:"修订投资目标与约束",once:draft?.evidenceProducts?"补充关联证据":"单次提问"}[sheet]} close={()=>{open(undefined);fail("");}}>
    {errorBox}
    {sheet==="settings"?<>
      <Defaults desk={desk} busy={busy} save={async data=>{await send("defaults",data);}}/></>:
      <Edit key={sheet+(record?.id??"")} desk={desk} draft={draft} m={record} once={sheet==="once"} busy={busy} save={async data=>{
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
        } else await act({action:"revise",text:data.text,profile:data.profile,override:data.override,version:data.version,useAccount:data.useAccount});
      }}/>}
  </Sheet>}</div></LiveProvider>;
}
