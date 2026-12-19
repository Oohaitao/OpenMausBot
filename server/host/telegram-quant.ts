import type { QuantMarketType } from "../../shared/quant-market.ts";
import type { Routine } from "../routines.ts";
import { cycleLimitLabel, recentMatchLabel, type RecentMatch, type CycleUsageLimit, cycleSummary, reviewSummary, screeningSummary, selectionOutcome, tradingRecordHref, tradingRecordLabels, type TradingRecordRow, type QuantMarketRisk } from "../../shared/quant-trading.ts";
import type { ProfessionalTaskRecord } from "../professional-task.ts";
import { quantAccountForIdentity, readQuantEngine } from "../routes/quant.ts";

const sessionTime = (ms: number) => new Date(ms).toLocaleString("zh-CN", {
  timeZone: "Asia/Singapore", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});

export function taskIssues(name: string, records: ProfessionalTaskRecord[], now = Date.now()) {
  const dayStart = Math.floor((now + 28_800_000) / 86_400_000) * 86_400_000 - 28_800_000;
  const today = records.filter(r => (r.timing?.finishedAt ?? r.timing?.reconciledAt ?? r.timing?.receivedAt ?? 0) >= dayStart);
  const failed = today.filter(r => r.state === "failed");
  const late = failed.filter(r => r.error === "professional_deadline_exceeded").length;
  const running = records.filter(r => r.state === "running").length;
  const quota = failed.filter(r => r.error === "professional_usage_limit");
  // A provider reset can span midnight. Keep its original estimate separate from today's count.
  const lastSuccess = Math.max(0, ...records.map(r => r.state === "completed" ? r.timing?.finishedAt ?? 0 : 0));
  const reset = Math.max(0, ...records.map(r => r.error === "professional_usage_limit" &&
    (r.timing?.finishedAt ?? r.timing?.receivedAt ?? 0) >= lastSuccess ? r.timing?.limitResetsAt ?? 0 : 0));
  if (!failed.length && !running && reset <= now) return "";
  const unconfirmed = failed.filter(r => r.error === "professional_execution_unconfirmed");
  const lastFailure = Math.max(...failed.map(item => item.timing?.finishedAt ?? item.timing?.reconciledAt ?? 0));
  return [name, running && running + " 项执行或待确认", failed.length && "今日失败 " + failed.length,
    quota.length && "其中额度不足 " + quota.length, reset > now && "额度回执预计 " + sessionTime(reset) + " 恢复",
    late && "已过截止时间 " + late + "，不再采用",
    unconfirmed.length && "结果未确认 " + unconfirmed.length + "，未重发",
    failed.length > 0 && lastSuccess > lastFailure && "后续已有成功记录",
  ].filter(Boolean).join(" · ");
}

export function routineAttention(routines: Routine[], now = Date.now()) {
  const tomorrow = Math.floor((now + 28_800_000) / 86_400_000 + 1) * 86_400_000 - 28_800_000;
  const due = routines.filter(r => r.enabled && (r.warning || r.checkTrouble || r.heldFor ||
    (r.nextRunAt != null && r.nextRunAt < tomorrow)));
  due.sort((a,b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0));
  return due.slice(0,5).map(r => [r.name, (r.warning || r.checkTrouble || r.heldFor) && "日程需检查",
    r.nextRunAt != null && "原定 " + sessionTime(r.nextRunAt)].filter(Boolean).join(" · "));
}

async function dispatchIssue(owner:number, account:number) {
  const reply = await readQuantEngine(process.env, "/trading/market-profile-inputs", {account_id:String(account)}, owner);
  if (reply.status !== 200) return "调度状态未核实";
  const {dispatch} = reply.body as {dispatch?:{mode:string;active?:boolean;usage_limit?:CycleUsageLimit|null;latest_match?:RecentMatch|null;pool_at?:number;cycle_heartbeat?:number;
    completed_at?:number;factor_heartbeat?:number;factor_error?:boolean;matching_heartbeat?:number;matching_error?:boolean;risk_ready?:boolean}};
  if (!dispatch?.active) return "";
  const absent = [!dispatch.factor_heartbeat && "因子", !dispatch.matching_heartbeat && "匹配", !dispatch.cycle_heartbeat && "周期",
    dispatch.mode === "SHADOW" && dispatch.risk_ready !== true && "独立风控"].filter(Boolean);
  const issues = [absent.length && "未核实" + absent.join("、") + "心跳", dispatch.factor_error && "因子进程报错",
    dispatch.matching_error && "匹配进程报错", cycleLimitLabel(dispatch.usage_limit)].filter(Boolean);
  if (!issues.length) return "";
  const last = dispatch.completed_at ? "最近完成 " + sessionTime(dispatch.completed_at * 1000) + "（UTC+8）" : "未见完成记录";
  const time = (at:number) => sessionTime(at * 1000);
  return ["自动匹配已设为开启，" + issues.join("，"), dispatch.latest_match && "最近匹配 " +
    recentMatchLabel(dispatch.latest_match, time), dispatch.pool_at && "候选筛选行情时点 " + time(dispatch.pool_at), last]
    .filter(Boolean).join("，");
}

export async function tradingAttention(markets: Set<QuantMarketType>) {
  const owner = quantAccountForIdentity("local", process.env.QUANT_ENGINE_ACCOUNT_BINDINGS);
  if (owner === undefined) return ["未关联交易账户，无法核对风险。"];
  const query = markets.size === 1 ? { market_type: [...markets][0] } : {};
  const risk = await readQuantEngine(process.env, "/trading/market-risk", query, owner);
  if (risk.status !== 200) return ["未取得交易风险记录，请查看系统设置。"];
  const accounts = (risk.body as QuantMarketRisk).accounts.filter(row=>markets.has(row.market_type));
  const lines: string[] = [];
  for (const account of accounts) {
    const market = account.market_type === "CRYPTO" ? "加密" : "美股";
    const issues = [
      account.market_type === "CRYPTO" && await dispatchIssue(owner, account.account_id),
      account.protection_to_check && account.protection_to_check + " 项已知成交的保护待核",
      account.unresolved_intents && "委托意图待核 " + account.unresolved_intents + " 项，请先查原回执",
      account.unverified_collateral && "抵押关系未确认",
      market === "加密" && account.ledger_stale && (account.ledger_observed_at ?
        "账本快照已过期，上次 " + sessionTime(account.ledger_observed_at*1000) : "缺账本快照"),
    ].filter(Boolean);
    if (issues.length) lines.push(market + " · " + issues.join("，"));
  }
  return accounts.length ? lines : ["当前未查到可核对的交易账户。"];
}

type RecordDetail = {
  record: TradingRecordRow;
  outcomes?: Record<string, unknown>[];
  attempts: Array<{
    role: "analysis" | "decision"; status: string; started_at: number; finished_at?: number;
    envelope: {market_asof?: number};
    market: {timeframes?: Record<string, {candles?: unknown[]; data?: unknown[]}>};
    receipt: {prepared_only?:boolean; timing?:{limitResetsAt?:number}; usage?: {input_tokens?:number; output_tokens?:number; cached_input_tokens?:number}};
  }>;
};

function screeningText(row:TradingRecordRow) {
  if (!row.screening) return "";
  const missing = row.screening.missing;
  const shown = missing.slice(0, 6).join("、");
  return [screeningSummary(row), shown && "缺少 " + shown + (missing.length > 6 ? " 等，详见原记录。" : "。")].filter(Boolean).join("\n");
}

function recordInputs({record, attempts, outcomes}: RecordDetail) {
  const lines = [[record.symbol, record.source, sessionTime(record.at * 1000) + "（UTC+8）"].filter(Boolean).join(" · ")];
  const selection = selectionOutcome(record);
  if (selection) lines.push(selection);
  const cycle = cycleSummary(record);
  if (cycle) lines.push(cycle);
  if (record.venue_capital?.observed_at) lines.push("只读余额时点 " + sessionTime(record.venue_capital.observed_at * 1000) +
    "（UTC+8），内部观察使用计划账本。");
  if (record.review_due && record.terminal_id) {
    const outcome = outcomes?.find(item => item.target_id === record.terminal_id && item.horizon_seconds === 86400);
    lines.push(outcome ? "24 小时观察 · " + reviewSummary(outcome) :
      record.review_due * 1000 > Date.now() ? "24 小时观察将于 " + sessionTime(record.review_due * 1000) + " 到期（UTC+8）。" :
        "24 小时观察已到期，尚未取得完整结果。");
  }
  if (!attempts.length) {
    if (record.screening) lines.push(screeningText(record));
    lines.push("这个时段没有可唯一关联的角色请求，无法还原用量。");
  }
  for (const item of attempts.slice(-6)) {
    const frames = Object.entries(item.market.timeframes ?? {}).map(([period, frame]) =>
      period + " × " + (frame.candles ?? frame.data ?? []).length);
    const usage = item.receipt.usage;
    const asof = item.envelope.market_asof;
    lines.push([(item.role === "analysis" ? "分析" : "决策") + " · " + sessionTime(item.started_at),
      item.status === "completed" ? "已完成" : item.status === "failed" ? "调用失败" : "结果未确认",
      asof && "行情截止 " + sessionTime(asof * (asof < 1e12 ? 1000 : 1)),
    ].filter(Boolean).join(" · "));
    const reset = item.receipt.timing?.limitResetsAt;
    if (reset) lines.push("当时模型额度不足，预计 " + sessionTime(reset) + "（UTC+8）恢复。过期机会不补跑。");
    if (item.receipt.prepared_only) lines.push("仅找到调用前保存的请求，无法确认模型是否收到。");
    const prefix = item.status === "completed" ? "收到 K 线 " : "请求中的 K 线 ";
    lines.push(frames.length ? prefix + frames.join("，") : "未记录分周期 K 线。");
    lines.push("Token 输入 " + (usage?.input_tokens ?? "未计量") + "，输出 " + (usage?.output_tokens ?? "未计量") +
      (usage?.cached_input_tokens != null ? "，其中缓存输入 " + usage.cached_input_tokens : ""));
  }
  if (attempts.length > 6) lines.push("列出最近 6 次，全部 " + attempts.length + " 次可在原记录逐次查看。");
  if (record.flags.includes("gap")) lines.push("行情有缺口，详见当时行情。");
  if (record.flags.includes("stale")) lines.push("清算快照已过期。");
  return lines.join("\n");
}

export async function telegramRecords(market: QuantMarketType, raw: string, recordRef?:string, enrich?:(body:unknown)=>void) {
  const match = raw.trim().toUpperCase().match(/^(?:([A-Z0-9][A-Z0-9:._/-]{0,47})(?:\s+(今天|昨天|刚才|\d{4}-\d\d-\d\d)(?:\s+([01]\d|2[0-3]):([0-5]\d))?)?)?$/);
  if (!match) return { text: "可用 /records BTC、/records BTC 今天，或加上日期和时分查询原时段（UTC+8）。" };
  const [, symbol, day, hour, minute] = match;
  const now = Math.floor(Date.now()/1000);
  const today = Math.floor((now+28800)/86400)*86400-28800;
  let start = now-86400, end = now;
  if (day==="刚才" && !hour) start = now - 300;
  else if (day) {
    start = day==="今天" ? today : day==="昨天" ? today-86400 : Date.parse(day+"T00:00:00+08:00")/1000;
    if (!Number.isFinite(start) || (day.includes("-") && new Date((start+28800)*1000).toISOString().slice(0,10)!==day))
      return {text:"日期无效，请按年-月-日输入。"};
    if (hour) start += Number(hour)*3600+Number(minute)*60;
    end = start + (hour ? 60 : 86400);
    if (start>now) return {text:"该时段还未开始（UTC+8）。"};
  }
  const owner = quantAccountForIdentity("local", process.env.QUANT_ENGINE_ACCOUNT_BINDINGS);
  if (owner === undefined) return { text: "本机未关联交易账户。" };
  const accounts = await readQuantEngine(process.env, "/accounts", { market_type: market }, owner);
  if (accounts.status !== 200) return { text: "暂时无法读取账户，请稍后查询。" };
  const ids = (accounts.body as { accounts: { id: number }[] }).accounts;
  if (ids.length !== 1) return { text: ids.length ? "本市场有多个账户，请在交易记录中选择。" : "本市场没有已关联的账户。",
    href: ids.length ? "#quant/trader?section=records&market=" + market : undefined };
  const account = ids[0]!.id;
  if (recordRef) {
    const ref = new URLSearchParams(recordRef.split("?")[1]);
    if (ref.get("market") !== market || ref.get("account_id") !== String(account))
      return {text:"原记录与当前市场或账户不一致，请回原会话核对。"};
    const reply = await readQuantEngine(process.env, "/trading/records", { market_type: market, account_id: String(account),
      start:ref.get("start"), end:ref.get("end"), record_key:ref.get("trade_id") }, owner);
    if (reply.status !== 200) return {text:"未能读取原始请求，未引用其他时段。",href:recordRef};
    enrich?.(reply.body);
    return {text:recordInputs(reply.body as RecordDetail),href:recordRef};
  }
  const range = { start: String(start), end: String(end), ...(symbol ? { symbol } : {}) };
  const reply = await readQuantEngine(process.env, "/trading/records", { ...range,
    market_type: market, account_id: String(account), filters: "observed", limit: "1" }, owner);
  if (reply.status !== 200) return { text: "交易记录暂时无法读取，未推断执行结果。" };
  const page = reply.body as { items: TradingRecordRow[]; total: number; counts: Record<string, number> };
  const row = page.items[0];
  const label = hour ? "指定开始时间" : day==="刚才" ? "近 5 分钟" : day ?? "近 24 小时";
  if (!row) return { text: (symbol || "本市场") + " · " + label + "未找到运行证据，未引用其他时段。", href: tradingRecordHref(market, account, range) };
  if (hour && page.total !== 1) return {text:"该分钟有多条判断，打开交易记录按场所和账户核对。",
    href:tradingRecordHref(market,account,{...range,filters:"observed"})};
  const unknown = row.flags.includes("unknown");
  const counts = page.counts;
  const lines = [
    [row.symbol, row.source, sessionTime(row.at * 1000) + "（UTC+8）"].filter(Boolean).join(" · "),
    (hour ? "本次 · " : "最近一次 · ") + (tradingRecordLabels[row.kind] ?? row.kind),
    selectionOutcome(row),
    cycleSummary(row),
    screeningText(row),
    row.risk?.reason === "stop_loss_boundary" && "止损边界检查未通过。",
    row.flags.includes("gap") && "行情有缺口，请查看当时各周期的记录。",
    row.flags.includes("entry") && "有入场提议，提议本身不代表成交。",
    row.flags.includes("capital_gap") && "缺少当时的组合快照，无法据此判断可用资金。",
    row.flags.includes("stale") && "该次清算快照已过期，不能作为有效依据。",
    row.linked_at && "完成键与原始请求跨时段，关联记录 " + sessionTime(row.linked_at * 1000) + "。",
    unknown ? "执行回执未确认，未补发。" : row.orders === 0 ? "原记录报单 0 笔。" : "",
    row.attempt_count > 0 && "可追问“两个智能体分别看了什么”或“输入用了多少 Token”。",
    !hour && label + "有 " + page.total + " 个实际时段，提议 " + (counts.entry ?? 0) + "，风控拒绝 " +
      (counts.rejected ?? 0) + "，结果未确认 " + (counts.unknown ?? 0) + "。",
  ];
  return { text: lines.filter(Boolean).join("\n"),
    href: tradingRecordHref(market, account, { ...range, trade_id: row.key, view: row.screening ? "input" : "output", filters: "observed" }) };
}
