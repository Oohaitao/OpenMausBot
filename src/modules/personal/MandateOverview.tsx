import { useEffect, useState } from "react";
import { ArrowLeft, ArrowUpRight, ChevronRight, Clock3, ShieldCheck } from "lucide-react";
import { investmentMode, nextLabels, riskLabel, type DecisionTimeline, type Summary } from "../../../shared/agency";
import { get, Pages, stamp, state, subject, verdicts } from "./common";
import { triggerDetail } from "./Evidence";
import { useLive } from "./LiveControls";

export function needsFullMandate(route:string){
  const [path,query]=route.split("?");
  const params=new URLSearchParams(query);
  return !!path.split("/")[1] || ["tab","work","topic","memory","edit"].some(k=>params.has(k));
}

export function overviewRefresh(prior:Summary,brief:Summary){
  if(prior.id!==brief.id || brief.domain!=="investment")return "reject";
  if(brief.current.version!==prior.current.version || brief.status!==prior.status ||
    brief.history?.access!==prior.history?.access || brief.history?.settings!==prior.history?.settings)return "reset";
  return "brief";
}

export function OverviewStatus({summary:m,settingsError}:{summary:Summary;settingsError?:string}){
  const {items,error}=useLive();
  const p=m.current.profile,op=m.operation;
  const grant=items?.find(item=>item.pool===p.market?.pool);
  const mode=investmentMode(p,m.status,grant,undefined,settingsError);
  const next=m.active?.wake??m.latest?.next;
  const detail=next && triggerDetail(next,m.active?.wakeScope?.interval??m.latestScope?.interval);
  const href="#"+m.id;
  return <>
    <section className="tx-card om-attention" aria-label="需要处理">
      <div className="tx-line"><h2>需要处理</h2><a href={href+"?tab=work"}>查看工作和问题 <ArrowUpRight/></a></div>
      {settingsError && <p role="alert">{settingsError}</p>}
      {op?.pendingCommit && <p className="om-alert" role="alert">尚有未确认保存的变化。判断和历史记录仅显示最近一次提交，请核对保护与通知回执。</p>}
      <p>待处理工作 {m.inference?.pending??0} 项 · 未结问题 {m.questions} 个 · 送达未知 {op?.unknown??0} 条</p>
      {next?.kind==="input" && <a className="tx-request" href={href+"?tab=report"}>等待本人补充资料，打开原判断回复</a>}
      {!!op?.unknown && <a href={href+"?tab=work"+(op.uncertainWork?"&work="+encodeURIComponent(op.uncertainWork):"")}>核对未确认的原投递记录</a>}
    </section>
    <div className="om-summary-grid">
      <section className="tx-card">
        <h3><ShieldCheck/>当前风险与授权</h3>
        <strong>{grant?grant.enabled?"账户实盘已开":"账户实盘已关":"实盘授权待核实"} · {op?.tracking??state(m.status)}</strong>
        <p>{error??mode.reason}</p>
        <p>保护 · {op?.protection??"待核实"}</p>
        <small>历史回执只说明当时状态。{grant?.updated?"授权更新于 "+stamp(grant.updated):""}</small>
        <p>普通投递 · {op?.delivery??"待核实"}</p>
        <a href={href+"?tab=log"}>查看执行和投递回执 <ArrowUpRight/></a>
      </section>
      <section className="tx-card">
        <h3><Clock3/>{m.status==="active"?"下次跟进":"暂停或结束前的安排"}</h3>
        <strong>{next?nextLabels[next.kind]:"未记录后续安排"}</strong>
        {detail && <p>{detail}</p>}
        {m.status!=="active" && <p>当前不会按这项安排自动跟进。</p>}
        {p.due && <p>约定到期 {stamp(p.due)}</p>}
        <p>最近巡查 · {m.scan?.at?stamp(m.scan.at):"尚无记录"}</p>
        {m.scan?.error && <p role="alert">本次巡查有缺口，请查看工作记录。</p>}
        <a href={href+"?tab=topics"}>核对课题与条件 <ArrowUpRight/></a>
      </section>
    </div>
    <section className="tx-card">
      <div className="tx-line"><h2>最近判断</h2>{m.latest && <time>{stamp(m.latest.at)} · 委托第 {m.latest.revision} 版</time>}</div>
      {m.latest?<><p>{m.latest.claim}</p><div className="tx-line">
        <small>{verdicts[m.latest.action]} · 当时核算 {m.latest.risk?riskLabel(m.latest.risk):"待核实"}</small>
        <a href={href+"/"+m.latest.id}>查看当时依据与原件 <ArrowUpRight/></a>
      </div></>:<p>尚未收到负责人结论。</p>}
    </section>
  </>;
}

const kinds={paper:"模拟复盘",once:"单次观察",scenario:"现金情景",revisit:"历史复看",regular:""};
export function TimelineRows({page}:{page:DecisionTimeline}){
  return <div className="om-timeline">
    {!page.items.length && <p>暂无可查看的判断。</p>}
    {page.items.map(row=><a className="om-decision" key={row.id} href={"#"+page.mandate+"/"+row.id}>
      <span><b>第 {row.sequence} 版</b><time>{stamp(row.at)}</time></span>
      <span><strong>{kinds[row.kind]||verdicts[row.action]}</strong>　{row.claim}
        <small>{[row.risk,row.execution,nextLabels[row.next]].filter(Boolean).join(" · ")}</small>
      </span>
      <ChevronRight aria-hidden/>
    </a>)}
  </div>;
}

function Timeline({summary:m}:{summary:Summary}){
  const [stack,move]=useState<string[]>([]);
  const [page,setPage]=useState<DecisionTimeline>();
  const [error,fail]=useState("");
  const [retry,again]=useState(0);
  const cursor=stack.at(-1);
  const version=cursor?undefined:m.history?.results;
  const [firstSeen,remember]=useState(version);
  useEffect(()=>{
    let current=true;
    setPage(undefined);fail("");
    const path="mandates/"+m.id+"/timeline"+(cursor?"?cursor="+encodeURIComponent(cursor):"");
    void get<DecisionTimeline>(path).then(data=>{
      if(!current)return;
      if(data.mandate!==m.id || data.revision!==m.current.version || !Array.isArray(data.items))
        throw Error("判断范围已变化");
      if(!cursor)remember(version);
      setPage(data);
    }).catch(e=>{
      if(!current)return;
      if(cursor && e?.status===409){move([]);return;}
      fail("暂时无法读取判断时间线。");
    });
    return ()=>{current=false;};
  },[m.id,m.current.version,version,cursor,retry]);
  return <section className="tx-card" aria-label="判断时间线">
    <div className="tx-line"><h2>判断时间线{page?" · "+page.total+" 版":""}</h2>
      {cursor && <button type="button" onClick={()=>move([])}>{firstSeen!==m.history?.results?"有更新，查看最新":"回到最新一页"}</button>}
    </div>
    {error?<div role="alert">{error} <button onClick={()=>again(n=>n+1)}>重试</button></div>:page?
      <><TimelineRows page={page}/>
      {(page.cursor || cursor) && <Pages page={stack.length+1} more={!!page.cursor}
        turn={n=>{move(n<stack.length+1?stack.slice(0,-1):[...stack,page.cursor!]);
          document.querySelector(".om-timeline")?.scrollIntoView({block:"start"});}}/>}</>:
      <p role="status">正在核对判断记录…</p>}
  </section>;
}

export function MandateOverview({summary:m,settingsError,busy,change}:{
  summary:Summary;settingsError?:string;busy:boolean;change:(action:"pause"|"resume")=>void;
}){
  return <div className="om-overview">
    <div className="tx-line"><a href="#records"><ArrowLeft/>决策记录</a>
      <div className="tx-tabs">
        {m.status!=="closed" && <><a href={"#"+m.id+"?edit=1"}>修订委托</a>
          <button disabled={busy} onClick={()=>change(m.status==="paused"?"resume":"pause")}>{m.status==="paused"?"恢复跟踪":"暂停跟踪"}</button></>}
        <a href={"#"+m.id+"?tab=report"}>完整判断与操作 <ArrowUpRight/></a>
      </div>
    </div>
    <div><h1>{subject(m.current.profile.goal)}</h1>
      <small>委托第 {m.current.version} 版 · {state(m.status)} · 更新于 {stamp(m.updated)}（新加坡时间）</small></div>
    <OverviewStatus summary={m} settingsError={settingsError}/>
    {m.history?<Timeline key={m.history.access+"."+m.history.settings} summary={m}/>:<a href={"#"+m.id+"?tab=versions"}>查看历次判断和记忆</a>}
  </div>;
}
