import { useEffect, useRef, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { formatQuantState, qtr, QuantPagination } from "./quant-ui";
import { useQuantParams, useRecordPage } from "./record-navigation";

type Job = {
  id:string; state:string; created_at:string; kind?:string; research_mode?:string|null; symbol?:string|null;
  holdout_qualified?:boolean|null; training_state?:string|null;
  topic_key?:string|null; report_state?:string|null; error_code?:string|null; conclusion?:string|null;
};
export type ResearchPage<T=Job> = {items:T[]; total:number; modes:string[]; errors?:string[]; has_more:boolean};
const keys=["state","keyword","symbol","mode","since","until"];
export function useResearchPage(initialId?:string) {
  const [params,update] = useQuantParams();
  const pager = useRecordPage("job");
  const id = params.has("job_page") ? pager.id : pager.id || initialId || "";
  const query = new URLSearchParams({limit:String(pager.pageSize),offset:String(pager.offset)});
  for (const k of keys) {
    const value=params.get("job_"+k);
    if(value && (k==="since" || k==="until")){
      const d=new Date(value+"T00:00:00");
      if (k==="until") d.setDate(d.getDate()+1);
      query.set(k,String(Math.floor(d.getTime()/1000)));
    } else if (value) query.set(k,value);
  }
  return {...pager,id,query,params,select:(job:string)=>update({job_id:job,job_page:pager.page+1,step_page:null,exp_page:null},!!job&&!id)};
}
type ResearchNavigation = ReturnType<typeof useResearchPage>;

export function ResearchNextAction({code,hint}:{code?:string|null;hint?:string|null}) {
  if (!code || !hint) return null;
  let text=hint;
  switch(code) {
    case "RESEARCH_TOKEN_BUDGET_EXCEEDED": case "RESEARCH_BUDGET_EXHAUSTED": case "QUANT_PROFESSIONAL_HTTP_413":
      text="缩小输入范围或复用已验证脚本，保留原预算。"; break;
    case "RESEARCH_NO_PROGRESS": text="换一个假设或结束研究，避免重复同一实验。"; break;
    case "PROFESSIONAL_RESEARCH_SOURCE_MISSING": case "PROFESSIONAL_NATIVE_EXECUTION_FAILED":
      text="查看原调用回执，在原工作目录修复脚本后再复用。"; break;
    case "RESEARCH_CAPABILITY_INPUT_MISMATCH": text="按当前市场、因子和输入格式重新选择研究能力。"; break;
    case "RESEARCH_MODEL_TIMEOUT": case "RESEARCH_MODEL_FAILED": case "QUANT_PROFESSIONAL_FAILED":
      text="先查看原模型回执。调用失败无法证明策略无效。"; break;
  }
  return <p className="text-sm text-ink-secondary">{qtr(hint,text)}</p>;
}

function jobOutcome(item:Job) {
  if (item.error_code) return formatQuantState(item.error_code);
  if (item.report_state === "UNAVAILABLE") return qtr("Evidence unavailable", "回放依据不足");
  if (item.holdout_qualified === false) return qtr("Insufficient holdout evidence", "留出证据不足");
  if (item.holdout_qualified === true) return qtr("Holdout coverage met", "留出数据覆盖达标");
  if (item.training_state === "REJECTED") return qtr("Training rejected", "训练未通过");
  if (item.training_state === "PASSED") return qtr("Training passed", "训练通过，独立验证另查");
  return formatQuantState(item.report_state || item.conclusion || item.topic_key || "查看步骤与证据");
}

export function ResearchRows({data,nav}:{data?:ResearchPage;nav:ResearchNavigation}) {
  const {params,change}=nav;
  const state=params.get("job_state")??"";
  const selectedReason=data?.errors?.includes(params.get("job_keyword")??"");
  const mode=params.get("job_mode")??"";
  const keyword=params.get("job_keyword")??"";
  const pages=data && <QuantPagination {...nav.pager} total={data.total}/>;
  return <>
    <div className="qr-tools qr-lab-filter">
      <select aria-label="研究状态" value={state} onChange={e=>change({job_state:e.currentTarget.value,...(selectedReason?{job_keyword:null}:{})})}>
        <option value="">全部状态</option><option value="active">进行中</option>
        <option value="FAILED">执行失败</option><option value="COMPLETED">已完成</option><option value="CANCELLED">已取消</option>
      </select>
      <form key={params.get("job_keyword")??""} onSubmit={e=>{e.preventDefault();change({job_keyword:String(new FormData(e.currentTarget).get("keyword")).trim()});}}>
        <input type="search" placeholder="失败原因、课题或作业号" aria-label="搜索研究历史" name="keyword" maxLength={128} defaultValue={params.get("job_keyword")??""}/>
        <button type="submit">搜索</button>
      </form>
      <button type="button" onClick={()=>change(Object.fromEntries(keys.map(k=>["job_"+k,null])))}>重置</button>
    </div>
    <details className="qr-more">
      <summary>失败原因、方式与日期 {[mode,params.get("job_symbol"),params.get("job_since"),params.get("job_until")].filter(Boolean).join(" · ")}</summary>
      {data?.errors?.length ? <div className="qr-tools">
        <select aria-label="失败原因" value={data.errors.includes(keyword)?keyword:""}
          onChange={e=>change({job_state:"FAILED",job_keyword:e.target.value})}>
          <option value="">全部失败原因</option>
          {data.errors.map(code=><option key={code} value={code}>{formatQuantState(code)}</option>)}
        </select>
      </div> : null}
      <form key={nav.query.toString()} className="qr-tools" onSubmit={e=>{
        e.preventDefault();
        const input=new FormData(e.currentTarget);
        change({job_mode:String(input.get("mode")),job_symbol:String(input.get("symbol")).trim(),job_since:String(input.get("since")),job_until:String(input.get("until"))});
      }}>
        <select aria-label="研究方式" name="mode" defaultValue={mode}><option value="">全部方式</option>
          {[...new Set([...(data?.modes??[]),mode])].filter(Boolean).map(key=><option key={key} value={key}>{formatQuantState(key)}</option>)}
        </select>
        <input aria-label="研究标的" name="symbol" maxLength={48} placeholder="标的" defaultValue={params.get("job_symbol")??""}/>
        <label>开始 <input type="date" name="since" defaultValue={params.get("job_since")??""}/></label>
        <label>结束 <input type="date" name="until" defaultValue={params.get("job_until")??""}/></label>
        <button type="submit">应用</button>
      </form>
    </details>
    {pages}
    {data?.items.map(item=><button type="button" key={item.id} className="qr-row" data-row={item.id} aria-current={item.id===(nav.id || data.items[0]?.id)} onClick={()=>nav.select(item.id)}>
      <span><strong>{item.symbol || item.kind} · {formatQuantState(item.research_mode || item.kind || item.topic_key || "—")}</strong>
        <b data-alert={item.state==="FAILED"}>{formatQuantState(item.state)}</b></span>
      <time>{new Date(item.created_at).toLocaleString(undefined,{hour12:false})}</time>
      <small title={item.error_code??undefined}>{jobOutcome(item)}</small>
    </button>)}
    {data && !data.items.length && <p className="p-3">没有符合条件的研究记录。</p>}
    {data && data.total>nav.pageSize && pages}
  </>;
}

export function HistoryPane({list,children,id,ids,onSelect}:{list:ReactNode;children:ReactNode;id:string;ids:string[];onSelect:(key:string)=>void}) {
  const container=useRef<HTMLDivElement>(null);
  const previous=useRef(id);
  const index=ids.indexOf(id);
  useEffect(()=>{
    const node=container.current;
    if(!node)return;
    if(id) {
      node.querySelector(".qr-lab-detail")?.scrollTo(0,0);
      if (window.innerWidth<900) node.scrollIntoView({block:"start"});
    } else if(previous.current) {
      const button=Array.from(node.querySelectorAll<HTMLElement>("[data-row]")).find(b=>b.dataset.row===previous.current);
      button?.focus({preventScroll:true});
      button?.scrollIntoView({block:"nearest"});
    }
    previous.current=id;
  },[id]);
  return <div ref={container} className="qr-lab" data-selected={!!id}>
    <div className="qr-lab-list">{list}</div>
    <div className="qr-lab-detail space-y-3" key={id}>
      {id && <div className="qr-head qr-sticky">
        <button type="button" onClick={()=>onSelect("")}><ArrowLeft size={15}/>返回列表</button>
        <div className="qr-tools">
          <button type="button" disabled={index<=0} onClick={()=>onSelect(ids[index-1])}>上一条</button>
          <button type="button" disabled={index<0||index>=ids.length-1} onClick={()=>onSelect(ids[index+1])}>下一条</button>
        </div>
      </div>}
      {children}
    </div>
  </div>;
}
