import { useState } from "react";
import { ArrowLeft, Clock3, Paperclip, Send, SlidersHorizontal } from "lucide-react";
import type { Desk, Mandate, Report, Work } from "../../../shared/agency";
import { domains, PageList, Raw, stamp, state, subject, verdicts } from "./common";
import { MarketEvidence, OutcomeDetails, Receipts, Research, useName } from "./Evidence";

type Change = (data:Record<string,unknown>)=>Promise<unknown>;
export function Details({m,viewId,busy,edit,act,desk}:{desk:Desk;m:Mandate;viewId?:string;busy:boolean;edit:(once:boolean)=>void;act:Change}) {
  const [tab,select]=useState("report");
  const [line,set]=useState(""),[file,upload]=useState<File>(),[confirm,ask]=useState(false);
  const [problem,error]=useState("");
  const [revisit,historical]=useState(false), [reserve,minimum]=useState("");
  const revision=m.revisions.at(-1)!,p=revision.profile;
  const live=m.views.findLast(x=>!x.scenario && !m.work.find(w=>w.id===x.work)?.revisit);
  const v=viewId?m.views.find(x=>x.id===viewId):live;
  const row=m.work.findLast(x=>x.state==="running" || x.state==="blocked" || x.state==="ready")??m.work.findLast(x=>x.state==="waiting");
  const history=!!v && live?.id!==v.id;
  const children=m.work.filter(w=>w.parent===v?.work && !!w.parent);
  const tabs:Record<string,string>={report:"投资判断",...(v?.snapshot?{evidence:"当时输入"}:{}),work:"研究与复核",log:"全过程回执",memory:"经验",versions:"历史版本"};
  async function submit() {
    error("");
    if(file && file.size>1_500_000){error("请提供 1.5 MB 以内的文本材料。");return;}
    const attachment=file?{name:file.name,body:await file.text()}:undefined;
    if(await act({action:"ask",text:line,view:v?.id,file:attachment,revisit:revisit||undefined,
        scenario:reserve===""?undefined:{reserve:Number(reserve)/100}})){
      historical(false);minimum("");
      set("");upload(undefined);select("work");
    }
  }
  return <>
    <div className="om-toolbar"><a href="#records"><ArrowLeft/>决策记录</a>
      <div>{m.status==="active" && <button type="button" onClick={()=>edit(false)}><SlidersHorizontal/>修订委托</button>}
        {m.status!=="closed" && <button disabled={busy} onClick={()=>void act({action:m.status==="paused"?"resume":"pause"})}>{m.status==="paused"?"恢复":"暂停"}</button>}
        {m.status!=="closed" && <button className={confirm?"om-warn":""} disabled={busy}
          onClick={()=>confirm?void act({action:"close"}):ask(true)}>{confirm?"确认结束":"结束"}</button>}</div>
    </div>
    <p className="om-kicker">{domains[m.domain]} · {m.id.slice(0,8)} · 委托第 {revision.version} 版</p>
    <h1>{subject(p.goal)}</h1>
    <details><summary>查看完整委托与约束</summary><p>{p.goal}</p>{p.constraints && <p>{p.constraints}</p>}</details>
    <div className="om-badges"><span>{state(m.status)}</span><span>更新于 {stamp(m.updated)}</span>
      {m.domain==="investment" && <span>只读观察</span>}{p.due && <span>到期 {stamp(p.due)}</span>}
      {m.delivery?.view===v?.id && m.delivery && <span>Telegram · {m.delivery.state==="sent"?"已送达":state(m.delivery.state)}</span>}</div>
    {row && m.status==="active" && row.state!=="waiting" && <Progress work={row} act={act} busy={busy} m={m}/>}
    <div className="om-switch om-tabs">{Object.entries(tabs).map(([k,t])=>
      <button key={k} aria-pressed={tab===k} onClick={()=>select(k)}>{t}</button>)}</div>
    {!viewId && m.views.at(-1)?.scenario && <p className="om-mini">已保存独立的现金情景。 <a href={"#"+m.id+"/"+m.views.at(-1)?.id} onClick={()=>select("report")}>查看最近一次测算</a></p>}
    {!viewId && m.work.find(w=>w.id===m.views.at(-1)?.work)?.revisit && <p className="om-mini">已在原始行情上完成历史复核。 <a href={"#"+m.id+"/"+m.views.at(-1)?.id} onClick={()=>select("report")}>查看复核结论</a></p>}
    {viewId && !v && <p role="alert">未找到这版判断。请在历史版本中重新选择。</p>}
    {v && history && <p className="om-alert">正在查看历史判断 · {stamp(v.at)} <a href={"#"+m.id}>查看最新版</a></p>}
    {tab==="report" && <div className="om-split">
      <div>{v?<section className="om-paper om-letter">
        <p className="om-kicker">{verdicts[v.action]} · 判断第 {m.views.indexOf(v)+1} 版 · {stamp(v.at)}</p>
        {v.scenario && <p className="om-alert">本次仅测算最低现金 {v.scenario.reserve*100}% 的影响，未改变长期约定。</p>}
        {m.work.find(w=>w.id===v.work)?.revisit && <p className="om-alert">使用所引用判断的冻结行情复核，未获取新的报价。</p>}
        <h2>{subject(v.claim)}</h2>
        {subject(v.claim)!==v.claim && v.claim.length>subject(v.claim).length+1 && <p>{v.claim}</p>}
        {v.change && <><h4>为什么这样判断</h4><p>{v.change}</p></>}
        {v.counter && <><h4>相反证据与缺口</h4><p>{v.counter}</p></>}
        {v.invalidation && <><h4>什么时候需要改判</h4><p>{v.invalidation}</p></>}
        {v.learning && <><h4>上次反馈</h4><p>{v.learning.feedback} {v.learning.issue}</p><h4>下一道练习</h4><p>{v.learning.exercise}</p></>}
        {!!v.uses.length && <><h4>实际取舍</h4>{v.uses.map((u,i)=><p key={i}><b>{useName[u.use]} · {u.ref.slice(0,12)}</b>　{u.reason}</p>)}</>}
        {v.risk && <div className="om-band"><strong>{state(v.risk.status)} · 提交 {v.risk.orders_sent} 笔</strong>
          <button onClick={()=>select("evidence")}>看行情与核算</button></div>}
        <h4>下一步</h4><p>{v.next.reason} {v.next.at && stamp(v.next.at)}</p>
        {v.outcome && <OutcomeDetails value={v.outcome}/>}
        <Raw value={v} title="此版观点与完整引用"/>
        <details><summary>此版输入与输出</summary><Receipts m={m} rows={m.receipts.filter(r=>r.work===v.work || children.some(c=>c.id===r.work))}/></details>
      </section>:<div className="om-paper"><h3>尚未收到负责人结论</h3><p>可以先查看已取得的工具结果和进度。</p>
        <button onClick={()=>select("log")}>查看回执</button></div>}</div>
      <aside>
        {m.status==="active" && (!viewId || v) && <form className="om-paper" onSubmit={e=>{e.preventDefault();void submit();}}>
          <label>{history?"质疑这一版":"追加问题或材料"}<textarea rows={4} value={line} onChange={e=>set(e.target.value)}
            placeholder="补充事实，或告诉我哪里需要重新核实"/></label>
          <label className="om-upload"><Paperclip/>{file?.name || "添加文本、表格或笔记"}
            <input type="file" accept=".md,.csv,.txt,.tsv,.json,.log" onChange={e=>upload(e.target.files?.[0])}/></label>
          {problem && <p role="alert">{problem}</p>}
          {v?.snapshot && <details><summary>复核范围与现金情景</summary>
            <label className="om-check"><input type="checkbox" checked={revisit} onChange={e=>historical(e.target.checked)}/>沿用这版的行情原件</label>
            <label>只测算本次最低现金比例 · %<input type="number" min={0} max={100} step="any" value={reserve} onChange={e=>minimum(e.target.value)} placeholder="例如 64…"/></label>
            <p>仅看影响，不会降低已有现金底线或改动长期设置。</p>
          </details>}
          <button className="om-primary" disabled={busy || (!line.trim() && !file)}><Send/>交回负责人</button>
          {p.market && <button type="button" onClick={()=>edit(true)}>只调整本次市场上下文</button>}
        </form>}
        <div className="om-paper"><h3>当前约定</h3>
          <p>{desk.agents.find(a=>a.id===p.agent)?.name??"原负责人"} · {m.receipts.findLast(r=>r.model && r.work===v?.work)?.actualModel??"等待推理回执"}</p>
          <p>{p.market?p.market.products.map(k=>decodeURIComponent(k.split("/").at(-1)!)).join("、"):"独立个人事项"}</p>
          {p.reserve!=null && <p>最低现金比例 · {Number((p.reserve*100).toFixed(4))}%</p>}
          {p.reserveUsd!=null && <p>预留 · {p.reserveUsd} USD</p>}
          <p>{!p.delivery?"仅 Web 查看":desk.channels.some(c=>c.chat===p.delivery!.chat && c.topic===p.delivery!.topic && c.account===p.delivery!.account)?
            p.delivery.chat>0?"大总管私聊":p.delivery.title:"Telegram 目标不可用，请在修订委托中更换。"}</p>
          {p.quietUntil && <p>普通提醒延至 {stamp(p.quietUntil)}</p>}
          <Raw value={revision} title="查看完整范围"/></div>
      </aside></div>}
    {tab==="evidence" && v?.snapshot && <MarketEvidence key={v.id} m={m} v={v}/>}

    {tab==="work" && <>
      {!!m.studies.length && <PageList items={[...m.studies].reverse()} render={s=><Research key={s.id} study={s} id={m.id}/>}/>}
      <div className="om-split"><section className="om-paper"><h3>交办与成果</h3>
        <PageList items={[...m.work].reverse()} render={w=><Progress m={m} work={w} key={w.id} act={act} busy={busy}/>}/>
        <PageList items={m.attachments} render={file=><Raw key={file.id} title={file.name} value={{text:file.body,sha256:file.sha256}}/>}/>
      </section>
      <section className="om-paper"><h3>问题去向</h3>
        <PageList items={[...m.questions].reverse()} render={q=><article className="om-mini" key={q.id}>
          <small>{stamp(q.at)}</small><strong>{q.text}</strong><p>{q.disposition||"等待负责人处置"}</p>
          {q.answer && <a onClick={()=>select("report")} href={"#"+m.id+"/"+q.answer}>回看结论</a>}
          <Raw value={q} title="相关研究和问题编号"/></article>}/></section></div></>}
    {tab==="log" && <div className="om-paper"><Receipts m={m} rows={m.receipts}/></div>}
    {tab==="versions" && <div className="om-split"><div className="om-paper"><h3>历次判断</h3>
      <PageList items={[...m.views].reverse()} render={(item,i)=>
        <a href={"#"+m.id+"/"+item.id} key={item.id} className="om-mini" onClick={()=>select("report")}>
          <small>第 {m.views.length-i} 版 · {stamp(item.at)}</small><strong>{item.claim}</strong></a>}/></div>
      <div className="om-paper"><h3>委托修订</h3><PageList items={[...m.revisions].reverse()} render={c=>
        <Raw key={c.version} value={c.profile} title={"第 "+c.version+" 版 · "+c.reason+" · "+stamp(c.at)}/>}/></div></div>}
    {tab==="memory" && <Memory key={v?.id} m={m} view={v} act={act} busy={busy}/>}
  </>;
}

function Progress({m,work:w,act,busy}:{m:Mandate;work:Work;act:Change;busy:boolean}) {
  const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="model");
  return <div className="om-mini"><small><Clock3/>{state(w.state)} · {stamp(w.at)}</small>
    <strong>{w.problem||w.wake?.reason||w.task}</strong>
    {w.wake?.at && <p>计划检查 · {stamp(w.wake.at)}</p>}
    {w.state==="blocked" && <div className="om-actions">
      {last?.status==="received" && <button disabled={busy} onClick={()=>void act({action:"retry",work:w.id,replay:last.id})}>{w.stage?"使用原复核结果续做":"使用原答复续做"}</button>}
      <button disabled={busy} onClick={()=>void act({action:"retry",work:w.id})}>重新请求缺少的结果</button>
    </div>}
    <Raw value={w} title="工作来源和交接"/></div>;
}
function Memory({m,view,act,busy}:{m:Mandate;view?:Report;act:Change;busy:boolean}) {
  const [text,set]=useState(m.knowledge.find(x=>x.view===view?.id && !x.withdrawn)?.text??view?.finding??"");
  const [result,show]=useState<unknown>();
  const k=m.knowledge.find(x=>x.view===view?.id && !x.withdrawn && x.remote);
  return <section className="om-paper">
    <h3>来自新研究的经验</h3><p>只写入核对过的脱敏摘要。撤回后保留历史原件，停止在新任务中引用。</p>
    {!m.revisions.at(-1)?.profile.memory?<p>这份委托未启用 GBrain。可以在修订委托里开启。</p>:<>
      {view && <label>本版经验<textarea value={text} onChange={e=>set(e.target.value)} rows={4}/></label>}
      <div className="om-actions">
        {view && <button className="om-primary" disabled={busy||!text.trim()||text===k?.text}
          onClick={()=>void act({action:k?"correct":"publish",view:view.id,text,knowledge:k?.id})}>{k?"纠正并重议":"保存经验"}</button>}
        <button disabled={busy} onClick={()=>void act({action:"recall",text}).then(show)}>查看召回</button>
      </div>
      {result!=null && <Raw value={result} title="本次召回原件"/>}</>}
    <PageList items={[...m.knowledge].reverse()} render={a=><div key={a.id} className="om-mini">
      <small>{state(a.state)} · {stamp(a.at)}</small><p>{a.text}</p>
      {a.remote && a.state!=="withdrawn" && <button disabled={busy} onClick={()=>void act({action:"withdraw",view:a.view,knowledge:a.id})}>撤回并重议</button>}
      <Raw value={a} title="来源与回执"/></div>}/>
  </section>;
}
