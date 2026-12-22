import { newsTriggers, type Mandate, type Observation, type Report } from "../../shared/agency.ts";
import { assetKey } from "../../shared/investment-scope.ts";
import { normalize, productCodes, symbolText, typoHint } from "./telegram-quote.ts";

const detail = /^(?:原件|依据|为什么|证据|当时行情|当时输入|市场上下文|数据来源|哪些数据缺失|缺了哪些数据)$/;
const newsDetail = /^(?:(?:当时|本次|那次|查看)(?:的)?(?:新闻|情报)(?:来源|依据)?|(?:新闻|情报)来源)$/;
const historicalList = /^(?:当时|那次|本次)(?:的)?(?:交易)?名单$/;

// 先核对用户引用的那版判断。一次观察即使没有立项，也有自己的取材和处置记录。
export function historicalEvidence(line: string, m: Mandate, view: Report | undefined,
  read: <T>(key: string) => T, clock: Intl.DateTimeFormat) {
  const why = symbolText(line).match(/^(?:当时)?(?:为什么|为何)(?:没(?:有)?|不)?(?:研究|关注|选了?|看)\s*(它|这个|[a-z0-9:._/-]+)?$/i);
  if (!why && !detail.test(line) && !historicalList.test(line) && !newsDetail.test(line)) return;
  if (!view) return "这项工作还没有判断原件。";
  const work = m.work.find(row => row.id === view.work);
  if (newsDetail.test(line)) {
    const { news, disposition, reason } = newsTriggers(work, view);
    if (!news.length) return "这版判断没有单列触发报道。其他研究材料可查看「当时输入」。";
    return [
      "触发情报 " + news.length + " 条 · " + disposition,
      reason?.slice(0, 220),
      ...news.slice(0, 5).map(e => [
        e.source, e.ref && "#" + e.ref.slice(0, 8), "可见 " + clock.format(e.available_at * 1000) + " UTC+8",
        e.title.slice(0, 130),
      ].filter(Boolean).join(" · ")),
      "完整出处和可见时间见这版判断的「触发情报」。",
    ].filter(Boolean).join("\n");
  }
  const list = work?.tradeList;
  const scope = !list ? "当时的交易名单未记录。" : list.length ? "当时名单 · " + list.join("、") : "当时名单留空。";
  if (historicalList.test(line)) return scope;
  const code = why?.[1] && !["这个", "它"].includes(why[1]) ? normalize(why[1]) : "";
  if (code === "NVIDA") return typoHint;

  const lines = [scope];
  const refs = new Set<string>();
  let found = false;
  for (const [i, hash] of [view.snapshot, ...work?.evidence ?? []].entries()) {
    if (!hash) continue;
    let obs: Observation;
    try {
      obs = read<Observation>(hash);
    } catch {
      lines.push("当时原件不可读，未用今天行情代替。");
      continue;
    }
    const items = obs.instruments.map((item, index) => ({ item, index })).filter(({ item }) =>
      !code || productCodes(item.product).includes(code) || assetKey(item.product) === code);
    if (!items.length) continue;
    found = true;
    const stamp = clock.format(obs.as_of * 1000) + " UTC+8";
    lines.push((i ? "关联补查" : "冻结输入") + " · 截止 " + stamp);
    if (i) {
      const source = m.work.find(w => w.parent === view.work && w.artifact === hash);
      if (source) refs.add(source.id);
    }
    for (const { item, index } of items.slice(0, 6)) {
      const p = item.product;
      lines.push([p.venue, p.symbol, p.kind, p.currency, obs.scope.interval / 60 + " 分钟",
        item.closed + "/" + item.requested + " 根", item.missing.length ? "缺失 " + item.missing.join("、") : "",
        item.gaps ? "缺口 " + item.gaps : ""].filter(Boolean).join(" · "));
      const reasons = obs.discovery?.reasons[p.id];
      if (reasons?.length) lines.push("程序线索 · " + reasons.join("、").slice(0, 180));
      if (!i) {
        refs.add("product" + index);
        refs.add(index + ".focus");
        for (const name of obs.scope.include) refs.add(index + "." + name);
      }
    }
    if (items.length > 6) lines.push("其余 " + (items.length - 6) + " 项见 Web 当时输入。");
  }
  if (code && !found) {
    lines.push("这版原件中未查到 " + code + " 的独立行情样本，无法据此认定 AI 主动排除了它。");
    return lines.join("\n");
  }
  const uses = view.uses.filter(u => !code || refs.has(u.ref));
  if (code && !uses.length) lines.push("判断未单独引用这个产品的样本。");
  for (const u of uses.slice(0, 6)) {
    lines.push(({ adopt: "采纳", reject: "拒绝", cite: "引用" })[u.use] + " " + u.ref + " · " + u.reason.slice(0, 140));
  }
  if (view.change) lines.push("判断变化 · " + view.change.slice(0, 190));
  if (view.counter) lines.push("反证或缺口 · " + view.counter.slice(0, 150));
  if (work?.once) lines.push("单次观察，未自动开启持续跟踪。");
  return lines.join("\n");
}
