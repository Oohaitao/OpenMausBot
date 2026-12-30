import { executionReasons, executionSummary, modeText, reviewTiming, riskLabel } from "../../../shared/agency";
import { useState,useEffect,useRef } from "react";
import { ArrowLeft, Paperclip, Send, SlidersHorizontal } from "lucide-react";
import { currentDecision, decisionNumber, investmentDestination } from "../../../shared/agency";
import type { Desk, Mandate, Product, Report } from "../../../shared/agency";
import { detailHref, domains, PageList, Raw, reportForWork, stamp, state, subject, verdicts } from "./common";
import { DecisionNotes, DecisionPath, evidenceName, MarketEvidence, OutcomeDetails, Receipts, Research, useName, useProvided } from "./Evidence";

import { ExecutionHistory, executionLabels } from "./LiveControls";
import { EvidencePicker, TopicList } from "./Universe";
import { EfficiencySummary, Progress } from "./WorkTrack";

type Change = (data:Record<string,unknown>,signal?:AbortSignal)=>Promise<unknown>;
export function Details({m,viewId,busy,edit,act,desk,route}:{route:string;desk:Desk;m:Mandate;viewId?:string;busy:boolean;edit:(once:boolean)=>void;act:Change}) {
  const params=new URLSearchParams(route.split("?")[1]);
  const selected=params.get("work");
  const topic=m.topics?.find(t=>t.id===params.get("topic"));
  const back=params.get("from");
  const listUrl=back?.startsWith("records?")?"#"+back:"#records";
  const select=(tab:string)=>{
    const query=new URLSearchParams({tab});
    if(selected)query.set("work",selected);
    if(back)query.set("from",back);
    location.hash=route.split("?")[0]+"?"+query;
  };
  const [line,set]=useState(""),[file,upload]=useState<File>(),[confirm,ask]=useState(false);
  const [problem,error]=useState("");
  const [evidence,choose]=useState<Product[]>([]);
  const [revisit,historical]=useState(false), [reserve,minimum]=useState("");
  const revision=m.revisions.at(-1)!,p=revision.profile;
  const expired=p.until!=null && p.until<=Date.now();
  const live=currentDecision(m);
  const v=selected!==null?reportForWork(m,selected):viewId?m.views.find(x=>x.id===viewId && !x.withdrawn):live;
  const onceCompleted=m.status==="paused" && v===live && m.work.some(w=>w.id===live?.work && w.once && w.state==="done");
  const source=m.work.find(w=>w.id===v?.work);
  const review=source?.riskReview;
  const paper=source?.trigger==="paper";
  const timing=review && reviewTiming(review);
  const elapsed=(ms?:number)=>ms==null?"待核实":(ms/1000).toFixed(1)+" 秒";
  const waitingRepair=m.work.find(w=>w.repair?.status==="pending");
  const row=m.work.findLast(x=>x.state==="running" || x.state==="blocked" || x.state==="ready")??m.work.findLast(x=>x.state==="waiting");
  const history=!!v && (live?.id!==v.id || v.revision!==revision.version);
  const original=v?m.revisions.find(c=>c.version===v.revision):revision;
  const works=selected?m.work.filter(w=>w.id===selected):m.work.toReversed();
  const provided=useProvided(m,v);
  const owner=desk.agents.find(a=>a.id===p.agent);
  const delivery=investmentDestination(desk.channels,p.agent,p.delivery);
  const recipient=desk.channels.find(c=>delivery && c.account===delivery.account && c.chat===delivery.chat && c.topic===delivery.topic);
  const lockedModel=desk.defaults?.agent===p.agent?desk.defaults.model:undefined;
  const configured=lockedModel??owner?.model;
  const configuredSource=lockedModel?"交易配置独立锁定模型":owner?.model?"沿用负责人默认模型":"未配置推理 API";
  const tabs:Record<string,string>={report:"判断与证据",work:"研究与执行",versions:"版本与记忆"};
  const target=params.get("tab")??"report";
  const tab=["work","log","topics"].includes(target)?"work":["memory","versions"].includes(target)?"versions":"report";
  const [raw,toggleRaw]=useState(false);
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  useEffect(()=>{
    const anchor=document.getElementById("tx-"+target);
    anchor?.scrollIntoView({block:"start"});
  },[route,target]);
  async function submit() {
    error("");
    if(file && file.size>1_500_000){error("请提供 1.5 MB 以内的文本材料。");return;}
    const attachment=file?{name:file.name,body:await file.text()}:undefined;
    if(!mounted.current)return;
    if(await act({action:"ask",text:line.trim(),topic:topic?.id,view:v?.id,file:attachment,
        evidenceProducts:evidence.length?evidence.map(p=>p.id):undefined,
        revisit:!topic && !evidence.length && v?.revision===revision.version && revisit||undefined,
        scenario:topic || reserve===""?undefined:{reserve:Number(reserve)/100}}) && mounted.current && location.hash==="#"+route){
      historical(false);minimum("");
      set("");choose([]);upload(undefined);select("work");
    }
  }
  return <div className="tx-detail" data-raw={raw}>
    <div className="om-toolbar"><a href={listUrl}><ArrowLeft/>决策记录</a>
      <div>{m.status!=="closed" && !expired && p.market && <button type="button" disabled={busy} onClick={()=>edit(true)}>单次提问</button>}
        {m.status!=="closed" && <button type="button" onClick={()=>edit(false)}><SlidersHorizontal/>修订委托</button>}
        {m.status!=="closed" && !expired && <button disabled={busy} onClick={()=>void act({action:m.status==="paused"?"resume":"pause"})}>{onceCompleted?"继续跟踪":m.status==="paused"?"恢复":"暂停"}</button>}
        {m.status!=="closed" && <button className={confirm?"om-warn":""} disabled={busy}
          onClick={()=>confirm?void act({action:"close"}):ask(true)}>{confirm?"确认结束":"结束"}</button>}
        <button type="button" aria-pressed={raw} onClick={()=>toggleRaw(!raw)}>原始 JSON</button></div>
    </div>
    <p className="om-kicker">{domains[m.domain]} · {m.id.slice(0,8)} · 委托第 {v?.revision??revision.version} 版</p>
    <h1>{original?subject(original.profile.goal):"原委托版本不可用"}</h1>
    {original && <details><summary>查看此版委托与约束</summary><p>{original.profile.goal}</p>{original.profile.constraints && <p>{original.profile.constraints}</p>}</details>}
    <div className="om-badges"><span>{expired?"委托已到期":state(m.status)}</span><span>更新于 {stamp(m.updated)}</span>
      {m.domain==="investment" && <span>{paper?"独立模拟复盘":v?.execution?executionLabels[v.execution.status]:"观察判断"}</span>}
      {configured && <span>{configured.model} · {configuredSource}</span>}{p.due && <span>到期 {stamp(p.due)}</span>}
      {m.delivery?.view===v?.id && m.delivery && <span>Telegram · {m.delivery.state==="sent"?"已送达":state(m.delivery.state)}</span>}</div>
    {waitingRepair && <a className="om-alert" href={"#"+m.id+"?tab=work&work="+waitingRepair.id}>大总管请示 · {waitingRepair.repair?.problem}　查看并决定</a>}
    {onceCompleted && !expired && <p className="om-mini">单次观察已完成，委托已暂停。后续建议未启动。点击「继续跟踪」后，负责人会根据当前委托继续跟踪。</p>}
    {row && !history && tab==="report" && !expired && m.status==="active" && row.state!=="waiting" && <a className="om-mini" href={"#"+m.id+"?tab=work&work="+row.id}>{state(row.state)} · {row.problem||row.task}　查看工作</a>}
    <div className="om-switch om-tabs">{Object.entries(tabs).map(([k,t])=>
      <button key={k} aria-pressed={tab===k} onClick={()=>select(k)}>{t}</button>)}</div>
    {!selected && !viewId && m.views.at(-1)?.scenario && <p className="om-mini">已保存独立的现金情景。 <a href={"#"+m.id+"/"+m.views.at(-1)?.id}>查看最近一次测算</a></p>}
    {!selected && !viewId && m.work.find(w=>w.id===m.views.at(-1)?.work)?.revisit && <p className="om-mini">已按原始行情重新核实。 <a href={"#"+m.id+"/"+m.views.at(-1)?.id}>查看核实结果</a></p>}
    {selected!==null && !v?<p role="status">这项工作没有可查看的对应判断。</p>:
      viewId && !v && <p role="alert">未找到这版判断。请在历史版本中重新选择。</p>}
    {v && history && <p className="om-alert">{paper?"模拟结果，仅供复盘":source?.once?"单次观察结果":"正在查看历史判断"} · {stamp(v.at)} <a href={"#"+m.id}>查看最新版</a></p>}
    {params.has("topic") && !topic && <p role="alert">该课题已不可用。请在 AI 课题中重新选择。</p>}
    {tab==="report" && <div className="om-split">
      <div>{v?<section className="om-paper om-letter">
        <p className="om-kicker">{verdicts[v.action]} · 判断第 {decisionNumber(m,v)} 版 · {stamp(v.at)}</p>
        {v.scenario && <p className="om-alert">本次仅测算最低现金 {v.scenario.reserve*100}% 的影响，未改变长期约定。</p>}
        <h2>{subject(v.claim)}</h2>
        {subject(v.claim)!==v.claim && v.claim.length>subject(v.claim).length+1 && <p>{v.claim}</p>}
        <DecisionPath key={v.id} m={m} v={v} desk={desk} provided={provided}/>
        <DecisionNotes v={v}/>
        {!!v.uses.length && <details><summary>查看 {v.uses.length} 条证据的取舍原文</summary>
          {v.uses.map((u,i)=><p key={i}><b>{useName[u.use]} · {evidenceName(m,u.ref)}</b>　{u.reason}</p>)}</details>}
        {v.risk?.modeState && <p>当时授权与工作资格 · {modeText(v.risk.modeState)}</p>}
        {review && timing && <p>持仓失效复核 · {review.product} · {review.trigger?"条件命中":"窗口结束"}到发现 {elapsed(timing.discoveryMs)}
          {" · "}发现到核实 {elapsed(timing.verificationMs)} · 核实到执行确认 {elapsed(timing.confirmationMs)}
          {" · "}<a href={detailHref(m.id,review.prior)}>原判断</a> · <a href={detailHref(m.id,review.discovery)}>失效依据</a></p>}
        {v.risk && <div className="om-band"><strong>{riskLabel(v.risk)} · {executionSummary(v).label}</strong>
          <button onClick={()=>select("evidence")}>看行情与核算</button></div>}
        {v.preflight && <p>执行前复核 · 原测算 {riskLabel(v.preflight.original)} · {v.preflight.difference?
          executionReasons[v.preflight.difference]??v.preflight.difference:v.preflight.refreshed?
          "复核结果 "+riskLabel(v.preflight.refreshed):"沿用原目标，以新事实重算"}</p>}
        {v.outcome && <OutcomeDetails value={v.outcome}/>}
        {v.corrections?.map(c=><p key={c.evidence}>后到行情 · {c.product} · {stamp(c.close*1000)} 收盘 ·
          {c.effect==="changed"?"原条件不再成立":c.effect==="same"?"原条件仍成立":"需复查原条件"} · 保留当时判断</p>)}
        {v.assessments?.map(a=>{
          const ref=m.questions.find(q=>q.id===a.ref)?.view??a.ref;
          const prior=m.views.find(item=>item.id===ref);
          return <p key={a.ref}>复盘 · {({supported:"支持",refuted:"反驳",inconclusive:"证据不足"})[a.result]} · {a.reason}
            {prior && <>　<a href={detailHref(m.id,prior.id)}>核对 {stamp(prior.at)} 的原判断</a></>}</p>;
        })}
        <Raw value={v} title="此版观点与完整引用"/>
      </section>:<div className="om-paper"><h3>尚未收到负责人结论</h3><p>可以先查看已取得的工具结果和进度。</p>
        <button onClick={()=>select("log")}>查看回执</button></div>}</div>
      <aside>
        {!paper && !expired && m.status==="active" && (!params.has("topic") || topic) && (!viewId && selected===null || v) && <form className="om-paper" onSubmit={e=>{e.preventDefault();void submit();}}>
          {desk.settingsError && <p role="alert">{desk.settingsError}</p>}
          {topic && <div className="om-mini"><strong>纠正课题 · {topic.question}</strong><p>{topic.reason}</p>
            <a href={"#"+m.id+"?tab=topics"}>取消纠正</a></div>}
          <label>{topic?"哪里需要纠正？":history?"质疑这一版":"追加问题或材料"}<textarea autoFocus={!!topic} rows={4} value={line} onChange={e=>set(e.target.value)}
            placeholder="补充事实，或告诉我哪里需要重新核实"/></label>
          <label className="om-upload"><Paperclip/>{file?.name || "添加文本、表格或笔记"}
            <input type="file" accept=".md,.csv,.txt,.tsv,.json,.log" onChange={e=>upload(e.target.files?.[0])}/></label>
          {!revisit && <EvidencePicker chosen={evidence} choose={choose}/>}
          {problem && <p role="alert">{problem}</p>}
          {v?.snapshot && !topic && <details><summary>重新核实范围与现金情景</summary>
            {!evidence.length && v.revision===revision.version && <label className="om-check"><input type="checkbox" checked={revisit} onChange={e=>historical(e.target.checked)}/>沿用这版的行情原件</label>}
            <label>只测算本次最低现金比例 · %<input type="number" min={0} max={100} step="any" value={reserve} onChange={e=>minimum(e.target.value)} placeholder="例如 64…"/></label>
            <p>仅看影响，不会降低已有现金底线或改动长期设置。</p>
          </details>}
          <button className="om-primary" disabled={busy || !!desk.settingsError || (!line.trim() && (!file || !!evidence.length))}><Send/>交给负责人重新核实</button>
          {p.market && !topic && !evidence.length && <button type="button" onClick={()=>edit(true)}>只调整本次范围</button>}
        </form>}
        <div className="om-paper"><h3>当前约定</h3>
          <p>{owner?.name??"原负责人"} · {configured?.model??"未设置默认推理模型"}</p>
          <p>{p.market?p.market.products.map(k=>decodeURIComponent(k.split("/").at(-1)!)).join("、")||"跟随交易配置（名单留空时自主选题）":"未记录资金池"}</p>
          {p.market && <p>默认核算 · {p.assessmentScope==="BINANCE_UM"?"仅币安 U 本位合约":"全账户"}</p>}
          {p.reserve!=null && <p>最低现金比例 · {Number((p.reserve*100).toFixed(4))}%</p>}
          {p.reserveUsd!=null && <p>预留 · {p.reserveUsd} USD</p>}
          <p>{!delivery?"仅 Web 查看":recipient?.title??"Telegram 目标不可用，请在修订委托中更换。"}</p>
          {p.quietUntil && <p>普通提醒延至 {stamp(p.quietUntil)}</p>}
          <Raw value={revision} title="查看完整范围"/></div>
      </aside></div>}
    {tab==="report" && v?.snapshot && <div id="tx-evidence"><MarketEvidence key={v.id} m={m} v={v} provided={provided}/></div>}

    {tab==="work" && <section id="tx-topics" className="om-paper"><h3>AI 课题与退出记录</h3>
      {m.scan && <p>上次发现 · {stamp(m.scan.at)}　{m.scan.error||m.scan.summary}</p>}
      {m.topics?.length?<TopicList topics={m.topics} mandate={m.id} readOnly={expired || m.status!=="active"}/>:<p>暂无课题记录。</p>}
      {!!m.topicHistory?.length && <details><summary>查看课题变更历史</summary>
        <TopicList topics={m.topicHistory} mandate={m.id} readOnly/></details>}
    </section>}
    {tab==="work" && <>
      {v && (v.execution || !!v.executions?.length) && <div className="om-paper">
        <h3>实盘与成交保护</h3><ExecutionHistory view={v}/></div>}
      {!selected && <EfficiencySummary updated={m.updated}/>}
      {selected && <a href={detailHref(m.id,v?.id,"work")}>查看全部工作与投资用量</a>}
      {!works.length && <p>未找到对应工作。</p>}
      <div className="om-split"><section className="om-paper"><h3>交办与成果</h3>
        <PageList key={selected} items={works} render={w=><Progress m={m} work={w} key={w.id} act={act} busy={busy}/>}/>
        <PageList items={m.attachments} render={file=><Raw key={file.id} title={file.name} value={{text:file.body,sha256:file.sha256}}/>}/>
      </section>
      <section className="om-paper"><h3>问题去向</h3>
        <PageList items={[...m.questions].reverse()} render={q=><article className="om-mini" key={q.id}>
          <small>{stamp(q.at)} · {state(q.state??"pending")}</small><strong>{q.text}</strong><p>{q.reason||q.disposition||"等待负责人处置"}</p>
          {q.mergedInto && <p>已合并至 · {m.questions.find(entry=>entry.id===q.mergedInto)?.text??q.mergedInto}</p>}
          {q.answer && <a href={"#"+m.id+"/"+q.answer}>回看结论</a>}
          <Raw value={q} title="相关研究和问题编号"/></article>}/></section></div>
      <PageList items={m.studies.filter(s=>!selected || s.parent===selected || s.work===selected).reverse()}
        render={s=><Research key={s.id} study={s} id={m.id}/>}/></>}
    {tab==="work" && <div id="tx-log" className="om-paper"><h3>全过程回执</h3>{selected && <a href={detailHref(m.id,v?.id,"log")}>查看委托全部回执</a>}
      <Receipts m={m} rows={selected?m.receipts.filter(r=>r.work===selected):m.receipts}/></div>}
    {tab==="versions" && <div className="om-split"><div className="om-paper"><h3>历次判断</h3>
      <PageList items={[...m.views].reverse()} render={item=>
        <a href={"#"+m.id+"/"+item.id} key={item.id} className="om-mini">
          <small>{m.work.some(w=>w.id===item.work && w.trigger==="paper")?"模拟复盘 · ":""}第 {decisionNumber(m,item)} 版 · {stamp(item.at)}</small><strong>{item.claim}</strong></a>}/></div>
      <div className="om-paper"><h3>委托修订</h3><PageList items={[...m.revisions].reverse()} render={c=>
        <Raw key={c.version} value={c.profile} title={"第 "+c.version+" 版 · "+c.reason+" · "+stamp(c.at)}/>}/></div></div>}
    {tab==="versions" && <Memory key={v?.id} m={m} view={v} act={act} busy={busy}/>}
  </div>;
}

function memoryLink(source:string|undefined,id:string) {
  const path=source?.match(/^mandate\/([0-9a-f-]{36})\/view\/([0-9a-f-]{36})\//);
  return path?"#"+path[1]+"/"+path[2]+"?tab=memory&memory="+id:undefined;
}
function Memory({m,view,act,busy}:{m:Mandate;view?:Report;act:Change;busy:boolean}) {
  const [text,set]=useState(m.knowledge.find(x=>x.view===view?.id && !x.withdrawn)?.text??view?.finding??"");
  const [result,show]=useState<unknown>();
  const reading=useRef<AbortController>(null);
  useEffect(()=>()=>reading.current?.abort(),[]);
  async function recallText(){
    const request=reading.current=new AbortController();
    show(undefined);
    const value=await act({action:"recall",text},request.signal);
    if(!request.signal.aborted)show(value);
  }
  const k=m.knowledge.find(x=>x.view===view?.id && !x.withdrawn && x.remote);
  const work=m.work.find(w=>w.id===view?.work);
  const recall=work?.recall;
  const recalled=recall?.items??[];
  const calls=m.receipts.filter(r=>r.work===work?.id && r.kind==="model" && r.trigger!=="intake");
  const pending=recall?.candidates?.filter(c=>c.status!=="read")??[];
  const focus=new URLSearchParams(location.hash.split("?")[1]).get("memory");
  const entries=[...m.knowledge].reverse().sort((a,b)=>Number(b.id===focus)-Number(a.id===focus));
  const layers={MEDIUM_TERM:"中期",LONG_TERM:"长期",DISTANT_TERM:"远期"};
  return <section id="tx-memory" className="om-paper">
    <h3>记忆与证据</h3>
    <p>短期 · 本次快照、脚本与工具回执仅保留在工作中。</p>
    {view?.executions?.some(e=>e.reviewPending) && <p role="status">成交复盘等待写入账户私有记忆。</p>}
    {recall && <div className="om-mini tx-memory-source">
      <strong>检索 · {state(recall.status)}{recall.budget!=null && "　"+(recall.tokens??0).toLocaleString()+" / "+recall.budget.toLocaleString()+" Token"}</strong>
      <small>已送入 {recalled.filter(i=>i.sent || view?.uses.some(u=>u.ref===i.ref)).length} 条 · 仅目录 {pending.length} 条 · 按编号读取原件单列</small>
      {!!recall.calls?.length && <details><summary>查看检索、用量与未采用的材料</summary>
        {recall.calls.map((r,n)=><div key={n}>
          <p>{r.query}</p>
          <small>{state(r.status)} · GBrain 返回 {r.remote??"未知"} · 内容估算 {r.estimated} · 计入预算 {r.charged} · 跳过 {r.dropped}</small>
          {r.skipped?.map((reason,i)=><small key={i}>{reason}</small>)}
        </div>)}
        {pending.map(c=><p key={c.ref}>{c.title} · {state(c.status)} · {c.slug}</p>)}
        {calls.map((r,n)=><small key={r.id}>第 {n+1} 次推理 · 记忆输入 {r.sections?.recall??"未知"} 字节 · 整次 API 输入 {r.usage?.input??"未知"} Token</small>)}
      </details>}
    </div>}
    {recalled.map(item=>{
      const use=view?.uses.find(u=>u.ref===item.ref);
      const external=item.external;
      const ignored=item.invalid==="ignored" || external && m.ignoredMemory?.some(row=>row.slug===(external.kind==="fact"?"fact/"+item.remote:external.slug));
      const local=m.knowledge.find(k=>k.id===item.ref);
      const status=ignored?"ignored":local?.withdrawn?local.state:item.invalid;
      return <div key={item.ref} className="om-mini tx-memory-source">
        <small>{layers[item.layer??"MEDIUM_TERM"]} · {item.domain==="shared"?"共享":"账户私有"} · 首次可见 {stamp(item.at)}
          {item.original?" · 原文读取":""} · {item.sent || use?"已提供给负责人":"未确认送入"}{status && " · "+state(status)}</small>
        {external && <><strong>{external.title}</strong><small>{external.slug} · 版本 {external.revision}</small>
          <small>{external.kind==="fact"?"事实 #"+item.remote:external.chunks?.length?"命中段落 "+external.chunks.join("、"):
            "原文字节 "+(external.start??0)+"–"+(external.end??"末尾")+(external.more?" · 后续内容未在此段展示":"")}
            {external.provenance && " · "+external.provenance}</small></>}
        {use?<strong>{useName[use.use]} · {use.reason}</strong>:<small>本版判断未使用</small>}
        {external?<details><summary>查看当时提供的内容</summary><p>{item.text}</p></details>:<p>{item.text}</p>}
        {memoryLink(item.source,item.ref) && <a href={memoryLink(item.source,item.ref)}>查看出处与撤回状态</a>}
        {external && !ignored && <button type="button" disabled={busy} title="仅停止本人的投资业务采用，保留发布者原件"
          onClick={()=>void act({action:"ignore",knowledge:item.ref})}>停止采用此资料</button>}
      </div>;
    })}
    {work?.trigger==="paper"?<p>本版模拟复盘仅供查阅，不加入账户或共享经验。</p>:
      !m.revisions.at(-1)?.profile.memory?<p>这份委托未启用 GBrain。可以在修订委托里开启。</p>:<>
      {view && <label>本版经验<textarea value={text} onChange={e=>set(e.target.value)} rows={4}/></label>}
      <div className="om-actions">
        {view && <button className="om-primary" disabled={busy||!text.trim()||text===k?.text}
          onClick={()=>void act({action:k?"correct":"publish",view:view.id,text,knowledge:k?.id})}>{k?"纠正并重议":"保存经验"}</button>}
        <button disabled={busy} onClick={()=>void recallText()}>查看召回</button>
      </div>
      {result!=null && <Raw value={result} title="本次召回原件"/>}</>}
    <PageList key={focus} items={entries} render={a=><div key={a.id} className="om-mini">
      <small>{layers[a.evidence?.layer??"MEDIUM_TERM"]} · {a.evidence?.domain==="shared"?"共享":"账户私有"} · {state(a.state)} · {stamp(a.at)}</small><p>{a.text}</p>
      <a href={"#"+m.id+"/"+a.view}>查看原判断</a>
      {a.reviewRequired && <p className="om-alert">依据有变化，已暂停引用，等待复核</p>}
      {a.observations?.map(o=><a key={o.evidence} href={"#"+m.id+"/"+o.view}>
        {o.result==="supported"?"支持":o.result==="refuted"?"反驳":"证据不足"} · {o.reason}</a>)}
      {a.evidence?.boundary && <p>失效边界 · {a.evidence.boundary}</p>}
      {a.evidence?.window && <small>验证区间 · {a.evidence.window.map(t=>stamp(t*1000)).join(" 至 ")}</small>}
      {a.evidence?.validation && <small>{a.evidence.validation.method} · 独立样本 {a.evidence.validation.sample} · 单侧检验 p = {a.evidence.validation.probability}</small>}
      {a.evidence?.signals?.map(ref=><a key={ref} href={"#lab?kind=triggers&row="+ref}>触发原件 #{ref}</a>)}
      {a.evidence?.sources.map(s=><small key={s}>证据 · {s}</small>)}
      {[...a.evidence?.parents??[],...a.children??[]].map(id=>{
        const linked=m.knowledge.find(item=>item.id===id);
        const href=memoryLink(linked?.source??a.links?.[id],id);
        return href?<a key={id} href={href}>关联原文 · {id.slice(0,8)}</a>:<small key={id}>关联原文 · {id}</small>;
      })}
      {a.remote && a.state!=="withdrawn" && <button disabled={busy} onClick={()=>void act({action:"withdraw",view:a.view,knowledge:a.id})}>撤回并重议</button>}
      <Raw value={a} title="来源与回执"/></div>}/>
  </section>;
}
