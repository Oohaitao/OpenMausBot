import type { Mandate, Profile, Report } from "../../shared/agency.ts";
import { executionLabels, nextLabels, riskLabel } from "../../shared/agency.ts";
import { current } from "../agency/ledger.ts";

export function householdReserve(m: Mandate, entries: Mandate[], at: number) {
  const constraints = entries.filter(other => other.owner===m.owner &&
    (other.id===m.id && other.status!=="closed" ||
      other.status==="active" && other.domain==="life" && current(other).profile.sharedWith===m.id))
    .map(other=>current(other)).filter(({profile:p})=>(!p.until || p.until>at) && (!p.reserveUntil || p.reserveUntil>at));
  // Each instruction is a minimum for this same pool, not another withdrawal.
  return {
    reserve: Math.max(0,...constraints.map(c=>c.profile.reserve ?? 0)),
    reserve_usd: Math.max(0,...constraints.map(c=>c.profile.reserveUsd ?? 0)),
  };
}
export function noticeTime(p: Profile, view: Report) {
  return Math.max(view.at, p.quietUntil ?? 0);
}
export function digest(m: Mandate, v: Report, group: boolean) {
  const work=m.work.find(w=>w.id===v.work);
  const what = work?.trigger==="paper"?"模拟复盘":{investment:"投资观察",life:"生活安排",work:"工作进展",learning:"学习反馈"}[m.domain];
  // Group messages must be safe even when a summary quotes private source material.
  if (group) return what+" · 新的结果已保存，请在本人页面查看。";
  const number = m.views.findIndex(x=>x.id===v.id)+1;
  const first = what+" · "+m.id.slice(0,8)+" · 第 "+number+" 版";
  const actual = v.risk ? (v.execution?"执行 · "+(executionLabels[v.execution.status]??"待核实")+"。":"观察 · ")+riskLabel(v.risk)+"。" : "";
  const once=work?.once;
  const lines = [first, v.claim.slice(0,500),
    actual,
    "下一步 · "+nextLabels[v.next.kind],
    work?.trigger==="paper"?"本次模拟复盘仅供查阅。请回到最新投资判断继续。":
      once?"本次观察已结束，后续建议未自动启动。":"回复这条消息即可补充资料或质疑本次判断。",
    m.domain==="investment"?"/case "+m.id.slice(0,8)+"/"+number:""];
  return lines.filter(Boolean).join("\n");
}
