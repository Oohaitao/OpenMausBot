import { useEffect, useState } from "react";
import { ChartCandlestick, Settings2 } from "lucide-react";
import type { Desk, Mandate, MarketContext, Summary } from "../../../shared/agency";
import { get, Sheet } from "./common";
import { Defaults, Edit } from "./Edit";
import { Details } from "./Details";
import { Laboratory } from "./Laboratory";
import "./desk.css";
import { Trading } from "./Trading";
import { Journal } from "./Journal";

export function PersonalDesk() {
  useEffect(()=>{ document.title="交易 · OpenMausBot"; },[]);
  const [route,setRoute]=useState(location.hash.slice(1)||"home");
  const [desk,show]=useState<Desk>(),[m,display]=useState<Mandate>();
  const [error,fail]=useState(""),[busy,setBusy]=useState(false);
  const [draft,prepare]=useState<{goal:string;domain:"investment";market:MarketContext;existing?:Summary}|undefined>();
  const [sheet,open]=useState<"create"|"edit"|"once"|"settings">();
  const [refresh,update]=useState(0);
  const [key,view]=route.split("/");
  useEffect(()=>{document.querySelector(".om-desk")?.scrollTo(0,0);},[key.split("?")[0],view]);
  const lab=key.split("?")[0]==="lab",journal=key.split("?")[0]==="records";
  const home=!lab && !journal && !/^[a-f0-9-]{36}$/.test(key);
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
        const [data,entry]=await Promise.all([get<Desk>("trading"),!home && !lab && !journal?get<Mandate>("mandates/"+key):undefined]);
        if(live){
          show(data);
          if(entry && entry.domain!=="investment")throw new Error("这不是交易委托");
          display(entry);
        }
      }catch(e){if(live)fail(e instanceof Error?e.message:"当前无法连接投资服务");}
    };
    void fetchData();
    const job=setInterval(()=>{if(!document.hidden && !lab)void fetchData();},home||journal?15000:7000);
    return ()=>{live=false;clearInterval(job);};
  },[key,refresh,home,lab,journal]);
  async function send<T>(url:string,body:object) {
    if(busy)return;
    fail("");setBusy(true);
    try {
      const data=await get<T>(url,{event:crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-"),...body});
      update(n=>n+1);open(undefined);return data;
    } catch(e){fail(e instanceof Error?e.message:"未能提交，请稍后再试");}
    finally {setBusy(false);}
  }
  function create(goal:string,market:MarketContext,existing?:Summary) {
    prepare({goal,market,domain:"investment",existing});
    open(existing?"once":"create");
  }
  const act=(data:Record<string,unknown>)=>send("mandates/"+key+"/action",{version:record?.revisions.at(-1)?.version,...data});
  const errorBox=error && <div className="om-alert" role="alert">{error}<button onClick={()=>{fail("");update(n=>n+1);}}>重新读取</button></div>;
  return <div className="om-desk tx" lang="zh-CN"><button className="om-skip" onClick={()=>document.getElementById("desk-content")?.focus()}>跳到主要内容</button><header className="om-mast"><div>
    <a href="/trade" className="om-brand"><ChartCandlestick/>OpenMausBot</a>
    <nav aria-label="交易"><a href="#home" aria-current={home?"page":undefined}>交易概览</a>
      <a href="#records" aria-current={journal||record?"page":undefined}>决策记录</a>
      <a href="#lab" aria-current={lab?"page":undefined}>研究室</a><a href="/agents">智能体</a></nav>
    <button type="button" aria-label="投资设置" title="投资设置" onClick={()=>open("settings")}><Settings2/></button>
  </div></header>
  <main id="desk-content" tabIndex={-1}>{!sheet && errorBox}
    {!desk && !error && <p role="status">读取账户目录…</p>}
    {desk && (home?<Trading desk={desk} create={create}/>:journal?<Journal route={route} desk={desk}/>:lab?<Laboratory route={route}/>:
      record?<Details key={record.id} m={record} desk={desk} viewId={view} busy={busy} edit={once=>{prepare(undefined);open(once?"once":"edit");}} act={act}/>:null)}
    <footer>OpenMausBot　·　个人投资系统　 /　时间 UTC+8　 /　投资观察不下单</footer>
  </main>
  {sheet && desk && <Sheet title={{settings:"投资设置",create:"设置研究范围",edit:"修订委托",once:"仅本次复核"}[sheet]} close={()=>{open(undefined);fail("");}}>
    {errorBox}
    {sheet==="settings"?<Defaults desk={desk} save={async data=>{await send("defaults",data);}}/>:
      <Edit desk={desk} draft={draft} m={record} once={sheet==="once"} busy={busy} save={async data=>{
        if(sheet==="create"){
          const result=await send<{id:string}>("mandates",data);
          if(result)location.hash=result.id;
        } else if(sheet==="once" && draft?.existing) {
          const target=draft.existing;
          const result=await send("mandates/"+target.id+"/action",{action:"ask",text:data.text,
            context:data.profile.market,view:target.latest?.id,version:target.current.version,override:data.override});
          if(result)location.hash=target.id;
        } else await act(sheet==="once"?{action:"ask",text:data.text,context:data.profile.market,view,override:data.override}:
          {action:"revise",text:data.text,profile:data.profile,override:data.override});
      }}/>}
  </Sheet>}</div>;
}
