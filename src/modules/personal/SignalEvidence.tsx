import type { SignalMatch } from "../../../shared/agency";
import { stamp } from "./common";

const events:Record<string,string> = {golden_cross:"金叉",death_cross:"死叉",histogram_positive:"柱转正",histogram_negative:"柱转负",macd_above_zero:"上穿零轴",macd_below_zero:"下穿零轴"};
const operators:Record<string,string> = {gt:">",gte:"≥",lt:"<",lte:"≤",abs_gt:"绝对值 >",abs_lt:"绝对值 <"};
const fmt=(v:unknown)=>typeof v==="number"?v.toLocaleString("zh-CN",{maximumFractionDigits:6}):"—";
function reading(match:SignalMatch){
  const data=typeof match.value==="object" && match.value?match.value as Record<string,unknown>:{};
  if(Array.isArray(data.events))return data.events.map(k=>events[k]??k).join("、")+" · 柱值 "+fmt(data.histogram);
  const unit=String(data.unit??"").replace("bp/settlement"," 基点/结算期").replace("bp/h"," 基点/小时").replace("pp"," 个百分点");
  return [
    fmt(data.measure??data.ratio??match.value)+unit,
    match.threshold!=null?"阈值 "+(operators[match.operator??""]??match.operator??"")+ " "+fmt(match.threshold)+unit:"",
    match.volume_ratio!=null?"量比 "+fmt(data.volume_ratio)+"× ≥ "+fmt(match.volume_ratio)+"×":"",
    match.min_range_pct!=null?"振幅 "+fmt(data.range_pct)+"% ≥ "+fmt(match.min_range_pct)+"%":"",
  ].filter(Boolean).join(" · ");
}

export function SignalEvidence({matches,record,level}:{matches:SignalMatch[];record?:string;level?:number}){
  if(!matches.length)return null;
  return <div className="signal-evidence">
    {record && <a href={"#lab?kind=triggers&row="+record}>触发原件 #{record}</a>}
    {level!=null && <strong>　强度 {level} 级</strong>}
    <ul>{matches.map(m=><li key={m.signal_id}>
      <b>#{m.signal_id} {m.signal_name??m.metric}</b> · {m.time_window} · {reading(m)}
      <div>{m.source} · {stamp(m.observed_at*1000)}</div>
    </li>)}</ul>
  </div>;
}
