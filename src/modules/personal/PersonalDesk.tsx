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
function Home({desk,create,domain,accept,busy}:{desk:Desk;create:(goal?:string,domain?:Domain)=>void;domain?:Domain;accept:(text:string,domain?:Domain)=>Promise<void>;busy:boolean}) {
  const [goal,write]=useState("");
  const [all,archive]=useState(false);
  const rows=desk.mandates.filter(m=>(!domain || m.domain===domain) && (all || m.status!=="closed"));
  const live=rows.filter(m=>m.status==="active");
  const attention=live.filter(m=>m.active?.state==="blocked" || m.active?.wake?.kind==="input");
  const later=live.filter(m=>m.active?.wake && m.active.wake.kind!=="input")
    .sort((a,b)=>(a.active?.wake?.at??Infinity)-(b.active?.wake?.at??Infinity));
  const date=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Singapore",month:"long",day:"numeric",weekday:"long"}).format(Date.now());
  const name=domain?domains[domain]:"今天";
  const examples:Record<Domain,string>={
    investment:"研究 BTC 这周的上涨是否值得承担风险，找一个反例…",
    life:"下月出行前帮我列出待办和需要确认的材料…",
    work:"周五前整理项目风险，收到对方的清单后再更新…",
    learning:"教我识别回测过拟合，每次用不同的数据考我…"
  };
  const caption=domain?{
    investment:"投资组合",life:"生活安排",work:"工作交付",learning:"学习与练习"
  }[domain]:"今天想交给我什么？";
  return <>
    <div className="om-banner">
      <LocationMark/>
      <div><p className="om-kicker">{date} · 新加坡</p>
        <h1>{caption}</h1>
        <p>{domain==="investment"?"由 AI 判断是否承担风险。当前仅观察，未授权下单。":
          live.length?"正在跟进 "+live.length+" 件事，"+(attention.length?attention.length+" 件等你补充。":"暂无需要你处理的事项。"):"交代目标，随时回来查看结果或改变安排。"}</p></div>
      <form className="om-compose" onSubmit={e=>{e.preventDefault();if(goal.trim())void accept(goal,domain);}}>
        <textarea rows={2} name="request" aria-label="交代目标" value={goal}
          placeholder={domain?examples[domain]:"直接说目标，投资、生活、工作和学习都可以…"}
          onChange={e=>write(e.target.value)} onKeyDown={e=>{if(e.key==="Enter" && (e.metaKey || e.ctrlKey))e.currentTarget.form?.requestSubmit();}}/>
        <div><button type="button" onClick={()=>create(goal,domain)}><Plus/>详细委托</button>
          <button type="submit" disabled={busy || !goal.trim()}>{busy?"正在接手…":"交给助手"}<ArrowUpRight/></button></div>
      </form>
    </div>
    {domain==="investment" && <div className="om-portfolios">
      {rows.flatMap(m=>m.current.profile.market?[<a href={"#"+m.id} key={m.id} className="om-paper">
        <small>{m.current.profile.market.products.map(k=>k.split("/").at(-1)).join(" · ")}</small>
        <h3>{m.latest?verdicts[m.latest.action]:"待判断"} <ChevronRight/></h3>
        <p>{m.latest?.intent?"目标待核算":m.latest?.risk?state(m.latest.risk.status):"尚无核算"} · {m.latest?.risk?.orders_sent??0} 笔提交</p>
        <small>{m.current.profile.reserve!=null?"最低现金 "+Number((m.current.profile.reserve*100).toFixed(3))+"%":"未另设现金比例"} · {m.latest?.at?stamp(m.latest.at):"未出判断"}</small>
      </a>]:[])}
    </div>}
    <div className="om-split">
      <section>
        <div className="om-title om-recent"><h2>{domain?name+"进展":"最近进展"}</h2>
          <button aria-pressed={all} onClick={()=>archive(!all)}>{all?"隐藏已结束":"含已结束"}</button></div>
        {rows.length?<PageList size={5} items={rows} render={m=><Item m={m} key={m.id}/>}/>:
          <div className="om-paper om-blank"><Feather/><h2>还没有{domain?domains[domain]:""}委托</h2>
            <p>直接写下目标，或从一件具体的事开始。</p>
            {(domain?[domain]:disciplines).map(key=><button className="om-example" key={key} onClick={()=>write(examples[key].replace("…",""))}>{examples[key]}</button>)}
          </div>}
      </section>
      <aside className="om-agenda">
        <section className="om-paper"><h3><CircleAlert/>需要你处理 <small>{attention.length}</small></h3>
          {attention.length?<PageList items={attention} size={3} render={m=><a key={m.id} className="om-mini" href={"#"+m.id}>
            <strong>{subject(m.current.profile.goal)}</strong><p>{m.active?.problem || m.active?.wake?.reason}</p></a>}/>:<p>暂时没有需要补充的材料。</p>}</section>
        <section className="om-paper"><h3><Clock3/>接下来的检查</h3>
          {later.length?<PageList items={later} size={3} render={m=><a key={m.id} className="om-mini" href={"#"+m.id}>
            <small>{m.active?.wake?.at?stamp(m.active.wake.at):"符合条件时"}</small><strong>{m.active?.wake?.reason}</strong></a>}/>:<p>到达时间或满足条件后，助手会继续跟进。</p>}</section>
        <a href="#lab" className="om-paper om-title"><h3><FlaskConical/>研究室</h3><ChevronRight/></a>
      </aside>
    </div>
  </>;
}

export function PersonalDesk() {
  useEffect(()=>{ document.title="个人投资与生活 · OpenMausBot"; },[]);
  const [route,setRoute]=useState(location.hash.slice(1)||"home");
  const [desk,show]=useState<Desk>(),[m,display]=useState<Mandate>();
  const [error,fail]=useState(""),[busy,setBusy]=useState(false);
  const [draft,prepare]=useState<{goal?:string;domain?:Domain}>({});
  const [sheet,open]=useState<"create"|"edit"|"once"|"settings">();
  const [refresh,update]=useState(0);
  const [key,view]=route.split("/");
  useEffect(()=>{document.querySelector(".om-desk")?.scrollTo(0,0);},[key.split("?")[0],view]);
  const domain=disciplines.find(d=>d===key);
  const home=key==="home" || !!domain, lab=key.split("?")[0]==="lab";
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
  async function accept(text:string,domain?:Domain) {
    const result=await send<{id:string}>("requests",{text,domain});
    if(result)location.hash=result.id;
  }
  function create(goal?:string,domain?:Domain) {prepare({goal,domain});open("create");}
  const act=(data:Record<string,unknown>)=>send("mandates/"+key+"/action",{version:record?.revisions.at(-1)?.version,...data});
  const errorBox=error && <div className="om-alert" role="alert">{error}<button onClick={()=>{fail("");update(n=>n+1);}}>重新读取</button></div>;
  return <div className="om-desk" lang="zh-CN"><button className="om-skip" onClick={()=>document.getElementById("desk-content")?.focus()}>跳到主要内容</button><header className="om-mast"><div>
    <a href="#home" className="om-brand"><Compass/>OpenMausBot</a>
    <nav aria-label="个人空间"><a href="#home" aria-current={key==="home"?"page":undefined}>今天</a>
      {disciplines.map(d=><a key={d} href={"#"+d} aria-current={(domain??record?.domain)===d?"page":undefined}>{domains[d]}</a>)}
      <a href="#lab" aria-current={lab?"page":undefined}>研究室</a></nav>
    <button type="button" aria-label="委托设置" title="委托设置" onClick={()=>open("settings")}><Settings2/></button>
    <a href="/?chat=1" className="om-back"><ArrowLeft/>会话</a>
  </div></header>
  <main id="desk-content" tabIndex={-1}>{!sheet && errorBox}
    {!desk && !error && <p role="status">读取你的委托…</p>}
    {desk && (home?<Home key={key} desk={desk} domain={domain} busy={busy} create={create} accept={accept}/>:lab?<Laboratory route={route}/>:
      record?<Details key={record.id} m={record} desk={desk} viewId={view} busy={busy} edit={once=>open(once?"once":"edit")} act={act}/>:null)}
    <footer>OpenMausBot　·　个人投资与生活助手　 /　时间 UTC+8　 /　投资观察不下单</footer>
  </main>
  {sheet && desk && <Sheet title={{settings:"委托设置",create:"新委托",edit:"修订委托",once:"仅本次复核"}[sheet]} close={()=>{open(undefined);fail("");}}>
    {errorBox}
    {sheet==="settings"?<Defaults desk={desk} save={async data=>{await send("defaults",data);}}/>:
      <Edit desk={desk} draft={draft} m={record} once={sheet==="once"} busy={busy} save={async data=>{
        if(sheet==="create"){
          const result=await send<{id:string}>("mandates",data);
          if(result)location.hash=result.id;
        } else await act(sheet==="once"?{action:"ask",text:data.text,context:data.profile.market,view,override:data.override}:
          {action:"revise",text:data.text,profile:data.profile,override:data.override});
      }}/>}
  </Sheet>}</div>;
}
