import type { Condition } from "./agency.ts";

export const metricNames:Record<string,string>={
  funding_pct:"资金费率",oi_change_pct:"未平仓量变化",return_pct:"涨跌幅",range_pct:"振幅",volume_ratio:"量比",taker_buy_ratio:"主动买入占比",distance_sma_pct:"偏离均线幅度",volatility_pct:"波动率",close:"收盘价",
};
export const operators:Record<string,string>={gt:">",gte:"≥",lt:"<",lte:"≤"};
export function metricValue(metric:string,n:number) {
  if(metric==="taker_buy_ratio")return Number((100*n).toFixed(4))+"%";
  return String(n)+(metric.endsWith("_pct")?"%":metric==="volume_ratio"?" 倍":"");
}
export function conditionDetail(c:Condition,interval:number|undefined,stamp:(ms:number)=>string) {
  interval=c.interval??interval;
  const product=c.product?.split("/").at(-1);
  const rule=c.rule;
  const details=c.kind==="condition" && rule ? [
    product,interval && interval/60+" 分钟线",
    [rule,...(c.and??[])].map(r=>r.window+" 根 "+(metricNames[r.metric]??r.metric)+" "+(operators[r.operator]??r.operator)+" "+metricValue(r.metric,r.threshold)).join(" 且 "),
  ]:c.kind==="price" && c.price!=null?[product,(c.direction==="above"?"≥ ":"≤ ")+c.price]:
    c.kind==="bar"?[product,interval && interval/60+" 分钟线"]:[];
  return [...details,c.at && stamp(c.at),c.deadline && "最迟 "+stamp(c.deadline)].filter(Boolean).join(" · ");
}
