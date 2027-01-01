import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ChevronDown, FileText, X } from "lucide-react";
import { reportForWork, riskLabels } from "../../../shared/agency";
import {displayRiskField} from "../quant/risk-input";
import { api } from "../../state/api";
import type { Domain, Mandate, Source, Report } from "../../../shared/agency";

export async function get<T>(path: string, data?: object, signal?:AbortSignal) {
  // Some read-only endpoints use POST. Never cancel a submitted mutation on hide.
  const action=(data as {action?:string}|undefined)?.action;
  const read=!data || ["records","lab","market","balance","frozen-balance"].includes(path)
    || path==="live" && (action==="list" || action==="probe") || action==="recall";
  const init=data?{method:"POST",body:JSON.stringify(data)}:{};
  const url="/api/agency/"+path;
  if(!read)return api<T>(url,init);
  return boundedRead(s=>api<T>(url,{...init,signal:s}),signal);
}

// A transport that ignores AbortSignal must not hold the screen or a poll lock.
export function boundedRead<T>(read:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal){
  const controller=new AbortController();
  let timeout:ReturnType<typeof setTimeout>,stop:()=>void;
  const visible=()=>{if(document.hidden)stop();};
  return new Promise<T>((resolve,reject)=>{
    const cancel=(error:Error)=>{reject(error);controller.abort();};
    stop=()=>cancel(new DOMException("Aborted","AbortError"));
    if(document.hidden || signal?.aborted){stop();return;}
    signal?.addEventListener("abort",stop);
    document.addEventListener("visibilitychange",visible);
    timeout=setTimeout(()=>cancel(Error("读取超时，请重新核对")),35_000);
    read(controller.signal).then(resolve,reject);
  }).finally(()=>{
    clearTimeout(timeout);
    signal?.removeEventListener("abort",stop);
    document.removeEventListener("visibilitychange",visible);
  });
}

export function useDeadline(deadlines:(number|undefined)[]){
  const [clock,tick]=useState(0);
  const now=Date.now();
  const deadline=Math.min(...deadlines.filter((t):t is number=>t!=null && t>now));
  useEffect(()=>{
    if(!Number.isFinite(deadline))return;
    const timer=setTimeout(()=>tick(n=>n+1),Math.min(deadline-Date.now(),2_147_483_647));
    return ()=>clearTimeout(timer);
  },[deadline,clock]);
}

export function startRead<T>(read:(signal:AbortSignal)=>Promise<T>,done:(data:T)=>void,fail:(error:unknown)=>void){
  const request=new AbortController();
  const valid=()=>!request.signal.aborted && !document.hidden;
  if(valid())void read(request.signal).then(data=>{if(valid())done(data);}).catch(e=>{if(valid())fail(e);});
  return ()=>request.abort();
}
// 从某版判断进入子工作时保留判断编号和列表筛选，避免回到最新判断。
export function detailHref(mandate:string,view?:string,tab?:string,work?:string) {
  const query=new URLSearchParams();
  if(tab)query.set("tab",tab);
  if(work)query.set("work",work);
  const from=new URLSearchParams(location.hash.split("?")[1]).get("from");
  if(from?.startsWith("records?"))query.set("from",from);
  return "#"+mandate+(view?"/"+view:"")+(query.size?"?"+query:"");
}
export { reportForWork };
export function linkedDecision(m:Mandate,params:URLSearchParams){
  if(!params.has("topic") && !params.has("work"))return;
  const topic=m.topics?.find(t=>t.id===params.get("topic"));
  const work=params.has("topic")?topic?.work:params.get("work");
  return {topic,report:work?reportForWork(m,work):undefined};
}
export function subject(goal:string) {
  const first=goal.split(/[。！？!?\n]/,1)[0].trim()||goal;
  return first.length>42?first.slice(0,42)+"…":first;
}
export const domains:Record<Domain,string>={investment:"投资",life:"生活",work:"工作",learning:"学习"};
export const labels:Record<Source,string>={bars:"价格与成交",derivatives:"衍生品",book:"盘口",factors:"因子",signals:"信号",strategies:"策略记录",news:"新闻"};
export const verdicts:Record<Report["action"],string>={hold:"维持",wait:"主动等待",propose:"提出目标",deliver:"交付成果",learn:"学习反馈",unresolved:"证据不足"};
export const states:Record<string,string>={
  COMPLETED:"已完成",PARTIAL:"部分可用",rejected:"已拒绝",available:"可用",suspended:"暂停使用",superseded:"已替换",investigating:"查证中",reflection_available:"待回顾",reflection_pending:"回顾待确认",reflection_unconfirmed:"回顾未确认",reflection_reviewed:"回顾已核实",reflection_rejected:"回顾未采纳",reflection_skipped:"回顾无新增",reflection_failed:"回顾失败",reflection_stale:"回顾依据已过期",answered:"已解答",merged:"已合并",abandoned:"已停止",approved:"已批准",deferred:"已暂缓",restored:"已恢复",expired:"已过期",
  observed:"已核实",degraded:"部分来源不可用",unverified:"原文未核实",budget:"本次预算不足",ignored:"已停止采用",
  changed:"版本已变化",searching:"检索中",too_large:"完整窗口超出余额",already_read:"已读取",no_next_window:"没有后续段落",
  reused:"已复用",unresolved:"证据不足",complete:"已完整报告",partial:"仅部分用量",discovery:"自主选题",list:"交易名单",specific:"本次指定",
  OBSERVED_DATABASE_WRITE:"当时在线",RECONSTRUCTED_CLOSED_BAR:"历史重建",DELETED:"已删除",ACTIVE:"使用中",INACTIVE:"未使用",TRIGGERED:"已触发",reviewed:"已独立复核",exploratory:"探索中",received:"已收到",returned:"已返回",accepted:"已接手",requested:"已请求",recorded:"已保存",triggered:"条件满足",read:"已查阅",ready:"待处理",running:"正在处理",judgment_blocked:"判断受阻",judgment_recovered:"判断已恢复",correcting:"自动自纠",blocked:"需要处理",waiting:"等待条件",done:"已交付",cancelled:"已取消",unknown:"回执未知",active:"跟进中",closed:"已结束",paused:"已暂停",pending:"待处理",sent:"已送达 Telegram",scheduled:"等待投递",failed:"失败",sending:"投递中",unavailable:"不可用",read_only:"只读",committed:"已确认",withdrawn:"已撤回",unconfirmed:"未确认",withdrawal_pending:"待确认撤回",empty:"暂无记录",disabled:"未启用",recalled:"已召回",no_visible_match:"无可见匹配",AVAILABLE:"可用",STALE:"数据过期",MISSING:"缺少绑定",INCOMPLETE:"材料不全",UNAVAILABLE:"暂不可读",RESTRICTED:"受限",...riskLabels,MARKET_ONLY:"已观察，未成交"};
export const state=(s?:string)=>s?states[s]??s:"尚未收到";
export const stamp=(t?:number)=>t?new Intl.DateTimeFormat("zh-CN",{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false,timeZone:"Asia/Singapore"}).format(t):"未指定";
export const kind=(key:string)=>({CRYPTO:"加密资产",US_EQUITY:"美股相关",COMMON:"通用",PERPETUAL:"永续合约",TOKENIZED_EQUITY:"代币化股票",EQUITY:"股票"} as Record<string,string>)[key]??key;
export const percent=(v:unknown)=>typeof v==="number"?(100*v).toFixed(2)+"%":"无数据";
export function Pages({page,more,turn}:{page:number;more:boolean;turn:(page:number)=>void}) {
  return <div className="om-pages"><button type="button" disabled={page<=1} onClick={()=>turn(page-1)}><ArrowLeft/>上一页</button>
    <span aria-live="polite">第 {page} 页</span><button type="button" disabled={!more} onClick={()=>turn(page+1)}>下一页<ArrowRight/></button></div>;
}
export function PageList<T>({items,size=6,render}:{items:T[];size?:number;render:(item:T,index:number)=>ReactNode}) {
  const [current,set]=useState(1);
  const page=Math.min(current,Math.max(1,Math.ceil(items.length/size)));
  return <>{items.slice((page-1)*size,page*size).map((a,i)=>render(a,(page-1)*size+i))}
    {items.length>size && <Pages page={page} more={page*size<items.length} turn={set}/>}</>;
}
export function Raw({value,title="查看原始字段"}:{value:unknown;title?:string}) {
  const [open,set]=useState(false);
  return <details className="om-raw" onToggle={e=>set(e.currentTarget.open)}><summary><FileText/>{title}<ChevronDown/></summary>
    {open && <pre tabIndex={0}>{JSON.stringify(value,displayRiskField,2)}</pre>}</details>;
}
export function Artifact({mandate,hash,title}:{mandate:string;hash:string;title:string}) {
  const [open,toggle]=useState(false);
  const [value,set]=useState<{path:string;body:unknown}>();
  const path="mandates/"+mandate+"/artifacts/"+hash;
  useEffect(()=>{
    if(!open || value?.path===path)return;
    return startRead(signal=>get(path,undefined,signal),body=>set({path,body}),()=>set({path,body:"原件当前不可用"}));
  },[open,path,value?.path]);
  return <details className="om-raw" onToggle={e=>toggle(e.currentTarget.open)}><summary><FileText/>{title}<ChevronDown/></summary>
    {open && value?.path===path && <pre tabIndex={0}>{JSON.stringify(value.body,displayRiskField,2)}</pre>}</details>;
}
export function Sheet({title,close,children}:{title:string;close:()=>void;children:ReactNode}) {
  const [node,set]=useState<HTMLDialogElement|null>(null);
  useEffect(()=>{if(!node)return;node.showModal();return ()=>node.close();},[node]);
  return <dialog className="om-sheet" ref={set} onCancel={close} aria-label={title}>
    <div className="om-sheet-title"><h2>{title}</h2><button type="button" aria-label="关闭" onClick={close}><X/></button></div>
    {children}</dialog>;
}

const periods=[[60,"1m"],[180,"3m"],[300,"5m"],[900,"15m"],[3600,"1h"],[14400,"4h"],[86400,"1d"]] as const;
export const periodText=(n?:number|string)=>periods.find(([seconds])=>seconds===n)?.[1]??n;
export function MarketFilters({saved,period,exchange}:{saved:Record<string,string>;period?:"lab"|"records";exchange?:boolean}) {
  return <>
    <label>市场<select name="market" defaultValue={saved.market}>
      <option value="">全部市场</option><option value="CRYPTO">加密资产</option><option value="US_EQUITY">美股相关</option></select></label>
    {exchange && <label>交易场所<select name="exchange" defaultValue={saved.exchange}>
      <option value="">全部场所</option><option value="binance">Binance</option><option value="hyperliquid">Hyperliquid</option></select></label>}
    {period && <label>周期<select name="period" defaultValue={saved.period}>
      <option value="">全部周期</option>{periods.map(([n,v])=><option key={n} value={period==="records"?n:v}>{v}</option>)}</select></label>}
  </>;
}
export function dateFilters(saved:Record<string,string>) {
  return {
    start:saved.start?Date.parse(saved.start+"T00:00:00+08:00")/1000:undefined,
    end:saved.end?Date.parse(saved.end+"T00:00:00+08:00")/1000+86400:undefined,
  };
}
