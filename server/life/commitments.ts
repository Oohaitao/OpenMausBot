import type { Mandate, Profile, Report } from "../../shared/agency.ts";
import { riskLabel } from "../../shared/agency.ts";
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
  const what = {investment:"投资观察",life:"生活安排",work:"工作进展",learning:"学习反馈"}[m.domain];
  const number = m.views.findIndex(x=>x.id===v.id)+1;
  const first = what+" · "+m.id.slice(0,8)+" · 第 "+number+" 版";
  const actual = v.risk ? (v.execution?"执行 · "+v.execution.status+"。":"观察 · ")+riskLabel(v.risk)+"。" : "";
  // A group only receives the public result. Detailed inputs and balances stay in the Web record.
  const once=m.work.find(w=>w.id===v.work)?.once;
  const lines = [first, group && m.domain!=="investment" ? "新的交付内容已保存，请打开原件查看。" : v.claim.slice(0,500),
    !group && v.change ? v.change.slice(0,350) : "", actual,
    !group || m.domain==="investment" ? "下一步 · "+v.next.reason.slice(0,220) : "",
    once?"本次观察已结束，后续建议未自动启动。":"回复这条消息即可补充资料或质疑本次判断。",
    m.domain==="investment"?"/case "+m.id.slice(0,8)+"/"+number:""];
  return lines.filter(Boolean).join("\n");
}
