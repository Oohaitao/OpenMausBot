import type { NewsHealth } from "../../../shared/quant-news-signals";
import { useQuantQuery } from "./query";

const sources=["sources"] as const;
const stamp=new Intl.DateTimeFormat("zh-CN",{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
const at=(value?:number)=>value?stamp.format(value*1000):"暂无记录";
const states:Record<NewsHealth["state"],string>={current:"采集正常",stale:"超过 24 小时无入库",external:"外部采集",
  checking:"等待来源检查",disabled:"采集已关闭",degraded:"部分来源异常",unknown:"采集状态未知"};
const reasons:Record<string,string>={dns:"域名解析或地址校验失败",http:"来源未返回正常响应",request:"请求失败",parse:"解析失败",storage:"入库或同步失败"};

export function NewsStatus({compact=false,revision=0}:{compact?:boolean;revision?:number}){
  const data=useQuantQuery<NewsHealth>("/api/quant/news/health",revision,sources,60000);
  if(!data?.data || data.error)return <small role="status">{data?.error?"新闻状态未确认":"正在核对新闻来源…"}</small>;
  const h=data.data;
  const state=states[h.state]??states.unknown;
  if(compact)return <a href="#macro">情报 · {state} · 最近入库 {at(h.last_insert)}</a>;
  return <details className="qx-card shrink-0 max-h-64 overflow-auto text-xs px-3 py-2">
    <summary className="cursor-pointer">
      {state} · {h.collector==="external"?"外部负责":h.collector==="openmausbot"?"Home 负责":"采集者待确认"} · 最近入库 {at(h.last_insert)}
      {" · 正式报告 "+at(h.last_report)} · {h.schedule?.enabled?"下次调度 "+at(h.schedule.next_run_at):"未启用定时报告"}
      {h.job?.error_code && <strong className="text-danger"> · 最近失败 {h.job.error_code}</strong>}
    </summary>
    <p className="py-2 text-ink-secondary">新闻服务心跳 {at(h.worker_at)}。仅列可核实的来源记录，外部检查时间未知时留空。</p>
    <table className="w-full text-left tabular-nums">
      <thead><tr>{["来源","最近检查","最近成功","最近入库","连续失败","检查结果"].map(x=><th key={x} scope="col">{x}</th>)}</tr></thead>
      <tbody>{h.sources.map((s,i)=><tr key={s.source+i} className="border-t border-line">
        <th scope="row" className="py-1.5 font-medium">{s.source}</th><td>{at(s.checked)}</td><td>{at(s.success)}</td>
        <td>{at(s.last_change??s.last_article)}</td><td>{s.failures??"—"}</td>
        <td>{s.error?reasons[s.error]??s.error:!s.checked?"未取得检查回执":s.inserted?"新增或更新 "+s.inserted+" 篇":"检查成功，无新稿"}</td>
      </tr>)}</tbody>
    </table>
  </details>;
}
