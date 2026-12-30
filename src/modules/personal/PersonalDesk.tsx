import { repairScope } from "../../../shared/telegram";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ChartCandlestick, Settings2 } from "lucide-react";
import type { Desk, Mandate, MarketContext, Product, Summary } from "../../../shared/agency";
import { api } from "../../state/api";
import type { SessionState } from "../../lib/session";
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
import { MandateOverview, needsFullMandate, overviewRefresh } from "./MandateOverview";

const SettingsWorkspace=lazy(()=>import("../quant/QuantSettingsWorkspace").then(m=>({default:m.QuantSettingsWorkspace})));
const CollectionWorkspace=lazy(()=>import("../quant/CollectionWorkspace").then(m=>({default:m.CollectionWorkspace})));
const SignalWorkspace=lazy(()=>import("../quant/SignalWorkspace").then(m=>({default:m.SignalWorkspace})));
const MacroWorkspace=lazy(()=>import("../quant/MacroWorkspace").then(m=>({default:m.MacroWorkspace})));

type Snapshot={scope:string;desk:Desk;record?:Mandate;results?:string};

async function identity(signal:AbortSignal){
  const session=await api<SessionState>("/api/auth/session",{signal,cache:"no-store"});
  if(session.kind==="loopback" && session.trust!=="service")return JSON.stringify([session.kind,session.speaker]);
  if(session.kind==="session" && session.id && session.expiresAt>Date.now())
    return JSON.stringify([session.id,session.speaker,session.email,session.scopes]);
  throw Error("请重新核对本人登录状态");
}

function scopeChanged(previous:Desk,next:Desk){
  const settings=(desk:Desk)=>JSON.stringify([desk.defaults,desk.settingsError,desk.agents,desk.channels]);
  return settings(previous)!==settings(next) || previous.mandates.length!==next.mandates.length ||
    previous.mandates.some(row=>{
      const updated=next.mandates.find(v=>v.id===row.id);
      return !updated || overviewRefresh(row,updated)!=="brief";
    });
}

export function PersonalDesk({embedded=false,onOpenChat,unreadCount=0,alertCount=0}:{embedded?:boolean;onOpenChat?:(path?:string)=>void;unreadCount?:number;alertCount?:number}={}) {
  useEffect(()=>{
    const previous=document.title;
    document.title="交易系统 · OpenMausBot";
    return ()=>{ document.title=previous; };
  },[]);
  const [route,setRoute]=useState(location.hash.slice(1)||"home");
  const [snapshot,show]=useState<Snapshot>();
  const generation=useRef(0),submitting=useRef(false);
  const [error,fail]=useState(""),[busy,setBusy]=useState(false);
  const [readError,readFailed]=useState("");
  const [draft,prepare]=useState<{goal:string;domain:"investment";market:MarketContext;existing?:Summary;evidenceProducts?:string[];evidenceTitle?:string}|undefined>();
  const [sheet,open]=useState<"create"|"edit"|"once"|"settings">();
  const [refresh,update]=useState(0);
  const [key,view]=route.split("?")[0].split("/");
  useEffect(()=>{document.querySelector(".om-desk")?.scrollTo(0,0);},[key,view]);
  const settings=key==="settings",lab=key==="lab",journal=key==="records",collection=key==="collection",macro=key==="macro",signals=key==="signals";
  const mandate=/^[a-f0-9-]{36}$/.test(key);
  const home=!settings && !lab && !journal && !collection && !macro && !signals && !mandate;
  const full=mandate && needsFullMandate(route);
  const scope=JSON.stringify([key,full,refresh]);
  const desk=snapshot?.scope===scope?snapshot.desk:undefined;
  const summary=desk?.mandates.find(row=>row.id===key);
  const record=desk && full?snapshot?.record:undefined;
  const discard=useCallback(()=>{
    generation.current++;
    show(undefined);open(undefined);prepare(undefined);fail("");readFailed("");
  },[]);
  const reload=useCallback(()=>{discard();update(n=>n+1);},[discard]);
  const invalidateJournal=useCallback(()=>{
    const params=new URLSearchParams(location.hash.split("?")[1]);
    params.delete("row");params.delete("focus");
    const next="records?"+params;
    history.replaceState(history.state,"","#"+next);setRoute(next);
    reload();
  },[reload]);
  useEffect(()=>{
    const hash=()=>{setRoute(location.hash.slice(1)||"home");fail("");readFailed("");open(undefined);prepare(undefined);};
    window.addEventListener("hashchange",hash);
    return ()=>window.removeEventListener("hashchange",hash);
  },[]);
  useEffect(()=>{
    let running:AbortController|undefined,previous:Snapshot|undefined,owner:string|undefined;
    function clear(){
      running?.abort();running=undefined;previous=undefined;owner=undefined;
      discard();
    }
    const fetchData=async()=>{
      if(running || document.hidden)return;
      const request=running=new AbortController(),epoch=generation.current;
      const {signal}=request;
      const valid=()=>epoch===generation.current && request===running && !document.hidden && !signal.aborted;
      try{
        const currentOwner=await identity(signal);
        if(!valid())return;
        const prior=previous?.desk.mandates.find(row=>row.id===key);
        const brief=mandate && prior && owner===currentOwner?await get<Summary>("mandates/"+key+"/brief",undefined,signal):undefined;
        if(!valid())return;
        const change=brief && prior?overviewRefresh(prior,brief):undefined;
        if(change==="reject")throw Error("无法确认当前委托范围");
        if((owner && owner!==currentOwner) || change==="reset"){
          clear();
          if(full)location.hash=key;
          else if(journal)invalidateJournal();
          else update(n=>n+1);
          return;
        }
        const data=previous && brief?
          {...previous.desk,mandates:previous.desk.mandates.map(row=>row.id===key?brief:row)}:await get<Desk>("trading",undefined,signal);
        if(!valid())return;
        if(previous && !brief && scopeChanged(previous.desk,data)){
          clear();
          if(journal)invalidateJournal();else update(n=>n+1);
          return;
        }
        const current=data.mandates.find(row=>row.id===key && row.domain==="investment");
        if(mandate && !current)throw Error("未找到可查看的交易委托");
        let entry=previous?.record;
        if(full && current && !entry){
          entry=await get<Mandate>("mandates/"+key,undefined,signal);
          if(!valid())return;
          const confirmed=await get<Summary>("mandates/"+key+"/brief",undefined,signal);
          if(!valid())return;
          if(entry.id!==key || entry.domain!=="investment" || entry.status!==current.status ||
             entry.revisions.at(-1)?.version!==current.current.version || overviewRefresh(current,confirmed)!=="brief")
            throw Error("委托范围已变化，请重新读取");
        }
        owner=currentOwner;
        previous={scope,desk:data,record:entry,results:previous?.results??current?.history?.results};
        show(previous);readFailed("");
      }catch(e){
        if(!valid())return;
        clear();
        readFailed(e instanceof Error?e.message:"当前无法连接投资服务");
      }
      finally {if(request===running)running=undefined;}
    };
    const visible=()=>{if(document.hidden)clear();else void fetchData();};
    void fetchData();
    const job=mandate || home || journal?setInterval(fetchData,mandate?15000:30000):undefined;
    document.addEventListener("visibilitychange",visible);
    return ()=>{
      generation.current++;running?.abort();clearInterval(job);
      document.removeEventListener("visibilitychange",visible);
    };
  },[key,scope,mandate,home,journal,full,discard,invalidateJournal]);
  useEffect(()=>{
    if(!record || record.status==="closed" || !new URLSearchParams(route.split("?")[1]).has("edit"))return;
    prepare(undefined);open("edit");
    const report=record.id+"?tab=report";
    history.replaceState(history.state,"","#"+report);setRoute(report);
  },[record?.id,route]);
  const epoch=generation.current;
  async function send<T>(url:string,body:object,signal?:AbortSignal) {
    if(submitting.current || epoch!==generation.current || document.hidden || !desk)return;
    const recall="action" in body && body.action==="recall";
    const current=()=>epoch===generation.current && !signal?.aborted && !document.hidden;
    submitting.current=true;fail("");setBusy(true);
    try {
      const data=await get<T>(url,{event:crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-"),...body},signal);
      const result=current()?data:undefined;
      if(!recall && !document.hidden)reload();
      return result;
    } catch(e){
      const report=current();
      if(!document.hidden && (!recall || report && [401,403,404,409].includes((e as {status?:number})?.status??0)))reload();
      if(report)fail(e instanceof Error?e.message:"未能确认提交结果，请核对原记录");
    }
    finally {submitting.current=false;setBusy(false);}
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
  const act=(data:Record<string,unknown>,signal?:AbortSignal)=>send("mandates/"+key+"/action",{version:record?.revisions.at(-1)?.version??summary?.current.version,...data},signal);
  const errorBox=(error || readError) && <div className="om-alert" role="alert">{error||readError}<button onClick={reload}>重新读取</button></div>;
  if(document.hidden)return null;
  if(!desk)return <div className="om-desk tx" lang="zh-CN"><main>
    {errorBox || <p role="status">正在重新核对账户和查看范围…</p>}
    <a href="#home">交易概览</a><PauseLive/>
  </main></div>;
  return <LiveProvider>
    <div className="om-desk tx" data-embedded={embedded || undefined} lang="zh-CN"><button className="om-skip" onClick={()=>document.getElementById("desk-content")?.focus()}>跳到主要内容</button><header className="om-mast"><div>
    {!embedded && <a href="/trade" className="om-brand"><ChartCandlestick/>OpenMausBot</a>}
    <nav aria-label="交易"><a href="#home" aria-current={home?"page":undefined}>交易概览</a>
      <a href="#records" aria-current={journal||mandate?"page":undefined}>决策记录</a>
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
    {desk?.mandates.some(row=>row.operation?.pendingCommit) && (!summary || full) &&
      <p role="alert" className="om-alert">尚有未确认保存的变化。历史页只显示已提交记录。</p>}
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
    {desk && (home?<Trading key={route} desk={desk} create={create} start={start} busy={busy} change={(id,version,action)=>void send("mandates/"+id+"/action",{action,version})} configure={()=>open("settings")}/>:journal?<Journal route={route} desk={desk} invalidate={invalidateJournal}/>:lab?<Laboratory route={route}/>:
      summary && !full?<MandateOverview summary={summary} settingsError={desk.settingsError} busy={busy} change={action=>void act({action})}/>:
      record?<>{summary && (summary.updated>record.updated || summary.history?.results!==snapshot?.results) && <p role="status" className="tx-request">委托已有更新，当前显示打开时的原件。
        <button type="button" onClick={reload}>重新读取原件</button> <a href={"#"+record.id}>查看最新概况</a></p>}
        <Details key={JSON.stringify([epoch,record.id,view,new URLSearchParams(route.split("?")[1]).get("work")])} m={record} desk={desk} route={route} viewId={view} busy={busy} edit={once=>{prepare(undefined);open(once?"once":"edit");}} act={act}/></>:
      mandate && !errorBox?<p role="status">正在读取委托…</p>:null)}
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
