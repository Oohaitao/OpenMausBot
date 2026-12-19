import { useEffect, useState } from "react";
import { ArrowUpRight, ArrowLeft, BookOpen, ChevronRight, CircleAlert, ClipboardList, Clock3, Compass, Feather, FlaskConical, Plus, Settings2, Wallet, type LucideIcon } from "lucide-react";
import type { Desk, Domain, Mandate, Summary } from "../../../shared/agency";
import { disciplines } from "../../../shared/agency";
import { get, domains, PageList, Sheet, stamp, state, subject, verdicts } from "./common";
import { Defaults, Edit } from "./Edit";
import { Details } from "./Details";
import { Laboratory } from "./Laboratory";
import "./desk.css";

const icons:Record<Domain,LucideIcon>={investment:Wallet,life:Feather,work:ClipboardList,learning:BookOpen};
function LocationMark(){
  return <svg className="om-scene" viewBox="0 0 520 220" fill="none" aria-hidden="true" preserveAspectRatio="xMidYMid slice">
    <defs><linearGradient id="sunset" x1="0" y1="0" x2="0" y2="1"><stop stopColor="#ffdaa2"/><stop offset="1" stopColor="#db8e5d"/></linearGradient>
      <pattern id="sand" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r=".7" fill="#f9ebc3" opacity=".26"/></pattern></defs>
    <circle cx="323" cy="104" r="65" fill="url(#sunset)"/>
    {[79,94,112].map(r=><circle key={r} cx="323" cy="104" r={r} stroke="#f8d7ae" strokeOpacity=".22" strokeDasharray="2 5"/>)}
    <path d="M0 180Q140 168 227 129T414 98L520 60V220H0" fill="#638372"/>
    <path d="M0 178Q132 90 270 142T520 129V220H0" fill="#436957"/>
    <path d="M0 212C200 98 205 252 475 109L520 91V220H0" fill="#254c40"/>
    <path d="M0 220C170 112 270 258 520 108V220" fill="url(#sand)"/>
    {Array.from({length:8},(_,i)=><path key={i} d={`M10 ${171+i*6} C130 ${68+i*5} 226 ${231+i*6} 520 ${104+i*9}`} stroke="#c5cfaa" opacity=".33"/>)}
    <path d="M141 91q7-5 13 1 2-8 10-9m19-14q5-2 8 1 1-6 7-6" stroke="#f9e6bc" strokeWidth="2" strokeLinecap="round"/>
  </svg>;
}
function Item({m}:{m:Summary}) {
  const Icon=icons[m.domain],v=m.latest;
  return <a className="om-item" href={"#"+m.id}>
    <div className="om-title"><small><Icon/>{domains[m.domain]} · {m.status==="active"?m.active?state(m.active.state):v?verdicts[v.action]:"等待处理":state(m.status)}</small>
      <time>{stamp(m.updated)}</time></div>
    <h3>{subject(m.current.profile.goal)}</h3>
    <p>{m.active?.problem||v?.claim||m.active?.task||"尚无结论"}</p>
    <div className="om-title"><small><Clock3/>{m.active?.wake?.reason||v?.next.reason||"查看接续情况"}</small><ArrowUpRight/></div>
  </a>;
}
function Home({desk,create}:{desk:Desk;create:()=>void}) {
  const [filter,set]=useState<Domain|"all">("all");
  const rows=desk.mandates.filter(m=>filter==="all"||m.domain===filter);
  const active=desk.mandates.filter(m=>m.status==="active");
  const attention=active.filter(m=>m.active?.state==="blocked" || m.active?.wake?.kind==="input");
  const later=active.filter(m=>m.active?.wake?.at).sort((a,b)=>a.active!.wake!.at!-b.active!.wake!.at!);
  const date=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Singapore",month:"long",day:"numeric",weekday:"long"}).format(Date.now());
  return <>
    <div className="om-banner">
      <LocationMark/>
      <div><p className="om-kicker">{date} · 新加坡</p>
        <h1>我的委托</h1>
        <p>{active.length?"正在跟进 "+active.length+" 件事，"+(attention.length?attention.length+" 件等你处理。":"暂无需要你处理的事项。"):"交代目标，回来查看进展与依据。"}</p></div>
      <button onClick={create}><Plus/>新委托</button>
    </div>
    <div className="om-split">
      <section><div className="om-switch om-tabs">{(["all",...disciplines] as const).map(d=>
        <button key={d} aria-pressed={filter===d} onClick={()=>set(d)}>{d==="all"?"全部":domains[d]}</button>)}</div>
        {rows.length?<PageList key={filter} size={5} items={rows} render={m=><Item m={m} key={m.id}/>}/>:
          <div className="om-paper om-blank"><Feather/><h2>还没有{filter==="all"?"":domains[filter]}委托</h2>
            <p>投资观察、家庭安排、工作交付与学习练习都能在这里接续。</p><button className="om-primary" onClick={create}>写下第一件事</button></div>}
      </section>
      <aside className="om-agenda">
        <section className="om-paper"><h3><CircleAlert/>需要你处理 <small>{attention.length}</small></h3>
          {attention.length?<PageList items={attention} size={3} render={m=><a key={m.id} className="om-mini" href={"#"+m.id}>
            <strong>{subject(m.current.profile.goal)}</strong><p>{m.active?.problem || m.active?.wake?.reason}</p></a>}/>:<p>暂时没有需要补充的材料。</p>}</section>
        <section className="om-paper"><h3><Clock3/>接下来的检查</h3>
          {later.length?<PageList items={later} size={3} render={m=><a key={m.id} className="om-mini" href={"#"+m.id}>
            <small>{stamp(m.active?.wake?.at)}</small><strong>{m.active?.wake?.reason}</strong></a>}/>:<p>到达时间或满足条件后，负责人会继续跟进。</p>}</section>
        <a href="#lab" className="om-paper om-title"><h3><FlaskConical/>研究室</h3><ChevronRight/></a>
      </aside>
    </div>
  </>;
}

export function PersonalDesk() {
  useEffect(()=>{ document.title="我的委托 · OpenMausBot"; },[]);
  const [route,setRoute]=useState(location.hash.slice(1)||"home");
  const [desk,show]=useState<Desk>(),[m,display]=useState<Mandate>();
  const [error,fail]=useState(""),[busy,setBusy]=useState(false);
  const [sheet,open]=useState<"create"|"edit"|"once"|"settings">();
  const [refresh,update]=useState(0);
  const [key,view]=route.split("/");
  useEffect(()=>{document.querySelector(".om-desk")?.scrollTo(0,0);},[key.split("?")[0],view]);
  const home=key==="home", lab=key.split("?")[0]==="lab";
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
        const [data,entry]=await Promise.all([get<Desk>("home"),!home && !lab?get<Mandate>("mandates/"+key):undefined]);
        if(live){show(data);display(entry);}
      }catch(e){if(live)fail(e instanceof Error?e.message:"当前无法连接个人助手");}
    };
    void fetchData();
    const job=setInterval(()=>{if(!document.hidden && !lab)void fetchData();},7000);
    return ()=>{live=false;clearInterval(job);};
  },[key,refresh,home,lab]);
  async function send<T>(url:string,body:object) {
    if(busy)return;
    fail("");setBusy(true);
    try {
      const data=await get<T>(url,{event:crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-"),...body});
      update(n=>n+1);open(undefined);return data;
    } catch(e){fail(e instanceof Error?e.message:"未能提交，请稍后再试");}
    finally {setBusy(false);}
  }
  const act=(data:Record<string,unknown>)=>send("mandates/"+key+"/action",{version:record?.revisions.at(-1)?.version,...data});
  const errorBox=error && <div className="om-alert" role="alert">{error}<button onClick={()=>{fail("");update(n=>n+1);}}>重新读取</button></div>;
  return <div className="om-desk" lang="zh-CN"><button className="om-skip" onClick={()=>document.getElementById("desk-content")?.focus()}>跳到主要内容</button><header className="om-mast"><div>
    <a href="#home" className="om-brand"><Compass/>OpenMausBot</a>
    <nav aria-label="个人空间"><a href="#home" aria-current={!lab?"page":undefined}>我的委托</a><a href="#lab" aria-current={lab?"page":undefined}>研究室</a></nav>
    <button type="button" aria-label="委托设置" title="委托设置" onClick={()=>open("settings")}><Settings2/></button>
    <a href="/" className="om-back"><ArrowLeft/>回到对话</a>
  </div></header>
  <main id="desk-content" tabIndex={-1}>{!sheet && errorBox}
    {!desk && !error && <p role="status">读取你的委托…</p>}
    {desk && (home?<Home desk={desk} create={()=>open("create")}/>:lab?<Laboratory route={route}/>:
      record?<Details key={record.id} m={record} desk={desk} viewId={view} busy={busy} edit={once=>open(once?"once":"edit")} act={act}/>:null)}
    <footer>OpenMausBot　·　个人投资与生活助手　 /　时间 UTC+8　 /　投资观察不下单</footer>
  </main>
  {sheet && desk && <Sheet title={{settings:"委托设置",create:"新委托",edit:"修订委托",once:"仅本次复核"}[sheet]} close={()=>{open(undefined);fail("");}}>
    {errorBox}
    {sheet==="settings"?<Defaults desk={desk} save={async data=>{await send("defaults",data);}}/>:
      <Edit desk={desk} m={record} once={sheet==="once"} busy={busy} save={async data=>{
        if(sheet==="create"){
          const result=await send<{id:string}>("mandates",data);
          if(result)location.hash=result.id;
        } else await act(sheet==="once"?{action:"ask",text:data.text,context:data.profile.market,view,override:data.override}:
          {action:"revise",text:data.text,profile:data.profile,override:data.override});
      }}/>}
  </Sheet>}</div>;
}
