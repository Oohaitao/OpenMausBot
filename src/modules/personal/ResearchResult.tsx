import { useEffect, useState } from "react";
import type { Bulletin, EvidenceUse, Intelligence, Observation, Source } from "../../../shared/agency";
import { Artifact, get, labels, PageList, Raw, stamp, state } from "./common";
import { LaterEvidence, useName } from "./Evidence";

type Report=Intelligence & {market_cutoff?:number;later?:string[]};
type WorkResult={
  revision:number;tradeListRevision?:number;parent?:string;artifact?:string;snapshot?:string;finished?:number;
  problem?:string;question?:string;uses?:EvidenceUse[];skill?:{mandate:string;work:string;source:string};
  input?:{source?:string;sourceMode?:string;query?:string;offset?:number;name?:string;version?:string;code?:string;refs?:string[];include?:Source[]};
};
const workLink=(mandate:string,work:string)=>"#"+mandate+"?tab=work&work="+encodeURIComponent(work);
const when=(s?:number)=>s?stamp(s*1000):"未记录";

function Bulletins({items,title}:{items:Bulletin[];title:string}){
  if(!items.length)return null;
  return <section className="tx-costs">
    <h4>{title} · {items.length} 条</h4>
    <PageList size={4} items={items} render={b=><article className="om-mini" key={b.id}>
      <strong>{b.title}</strong>
      <small>{b.feed} · {b.source_domain} · 首次可见 {when(b.available_at)}</small>
      {b.summary && <p>{b.summary}</p>}
      <p>发布 {when(b.published_at)} · 首次收录 {when(b.first_seen_at)} · 采集 {when(b.fetched_at)}</p>
      {(b.correction || b.correction_of) && <p>更正报道 · {b.correction_of??"原报道编号未提供"}</p>}
      {b.supersedes && <p>更新自 · {b.supersedes}</p>}
      {b.duplicate_of && <p>同一事件的转载 · {b.duplicate_of}</p>}
      {/^https?:\/\//i.test(b.source_url) && <a href={b.source_url} target="_blank" rel="noreferrer">打开原报道</a>}
      <Raw value={b} title="报道和事件编号"/>
    </article>}/>
  </section>;
}
function News({report:r,mandate}:{report:Report;mandate:string}){
  const later=new Set(r.later);
  const late=(b:Bulletin)=>later.has(b.id) || (r.market_cutoff!=null && b.available_at>r.market_cutoff);
  return <>
    <p>查询「{r.query}」· 此批 {r.items.length} 条，匹配 {r.total} 条</p>
    <p>行情截止 {when(r.market_cutoff)} · 情报截止 {when(r.as_of)} · 采集 {when(r.fetched_at)}</p>
    {r.gaps.map(g=><p key={g} className="om-alert">{g}</p>)}
    <Bulletins title={r.market_cutoff?"行情截止前可见":"报道 · 未记录行情截止时间"} items={r.items.filter(b=>!late(b))}/>
    <Bulletins title="晚到资料，仅供后续核实" items={r.items.filter(late)}/>
    {!!r.affected?.length && <><h4>更正影响</h4>
      <PageList items={r.affected} render={(x,i)=><p key={i}>
        <a href={workLink(mandate,x.work)}>原情报工作</a> · {x.from} → {x.to}
        {x.view && <a href={"#"+mandate+"/"+x.view}>　查看受影响的判断</a>}</p>}/></>}
    <Raw value={r.sources} title="订阅来源与可用性"/>
    <Raw value={r} title="本批情报原件"/>
  </>;
}

function LaterInput({mandate,hash}:{mandate:string;hash:string}){
  const [data,set]=useState<Observation>(),[failed,fail]=useState(false);
  useEffect(()=>{
    let live=true;
    void get<Observation>("mandates/"+mandate+"/artifacts/"+hash).then(o=>{if(live)set(o);}).catch(()=>{if(live)fail(true);});
    return ()=>{live=false;};
  },[mandate,hash]);
  if(failed)return <p role="alert">这次使用的晚到行情原件不可读，不使用最新行情替代。</p>;
  return data?<LaterEvidence value={data}/>:<p role="status">正在读取晚到行情样本…</p>;
}

function Output({mandate,hash,news}:{mandate:string;hash:string;news:boolean}){
  const [value,set]=useState<Record<string,unknown>>(),[failed,fail]=useState(false);
  useEffect(()=>{
    let live=true;
    void get<Record<string,unknown>>("mandates/"+mandate+"/artifacts/"+hash)
      .then(v=>{if(live)set(v);}).catch(()=>{if(live)fail(true);});
    return ()=>{live=false;};
  },[mandate,hash]);
  if(failed)return <p role="alert">原件暂不可读，可从来源工作核对工具回执。</p>;
  if(!value)return <p role="status">正在读取成果原件…</p>;
  if(news)return <News mandate={mandate} report={value as unknown as Report}/>;
  return <>
    <p>执行结果 · {state(String(value.status??"unknown"))}</p>
    {value.error!=null && <p role="alert">{String(value.error)}</p>}
    {value.code_hash!=null && <p>脚本指纹 · {String(value.code_hash)}</p>}
    {value.dataset_hash!=null && <p>数据指纹 · {String(value.dataset_hash)}</p>}
    {value.runtime!=null && <Raw value={value.runtime} title="运行环境与依赖版本"/>}
    {Number(value.nonfinite_values)>0 && <p className="om-alert">存在 {String(value.nonfinite_values)} 个非有限数值，本次结果不能直接复用。</p>}
    {value.result!=null && <Raw value={value.result} title="计算结果"/>}
    <Raw value={value} title="完整运行回执"/>
  </>;
}

export function ResearchResult({mandate,detail,type}:{mandate:string;detail:Record<string,unknown>;type:string}){
  const d=detail as WorkResult,job=d.input;
  return <>
    <p>委托第 {d.revision} 版{d.tradeListRevision!=null && " · 名单第 "+d.tradeListRevision+" 版"}{d.finished && " · 结束于 "+stamp(d.finished)}</p>
    {d.question && <p>原问题 · {d.question}</p>}
    {d.problem && <p role="alert">{d.problem}</p>}
    {d.skill && <p>复用版本 · {job?.name} {job?.version} · <a href={workLink(d.skill.mandate,d.skill.work)}>查看原脚本与成功样本</a></p>}
    {job?.source && <p><a href={workLink(mandate,job.source)}>查看引用的来源工作</a></p>}
    {!!job?.include?.length && <p>输入 · {job.include.map(s=>labels[s]).join("、")}</p>}
    {job?.code && <details><summary>查看本次研究脚本</summary><pre tabIndex={0}>{job.code}</pre></details>}
    {d.snapshot && (job?.sourceMode==="later"?<LaterInput key={d.snapshot} mandate={mandate} hash={d.snapshot}/>:
      <Artifact mandate={mandate} hash={d.snapshot} title="原截止时点的输入数据"/>)}
    {d.artifact?<Output key={d.artifact} mandate={mandate} hash={d.artifact} news={type==="intelligence"}/>:<p>本次工作尚无成果原件。</p>}
    {d.uses?.map((u,i)=><p key={i}>{useName[u.use]} · {u.reason}</p>)}
    <Raw value={d.input} title="工具请求与引用范围"/>
    {d.parent && <p><a href={workLink(mandate,d.parent)}>查看负责人交办的问题</a></p>}
  </>;
}
