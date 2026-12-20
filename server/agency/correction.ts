import type { Mandate, Work } from "../../shared/agency.ts";
import { receipt, type Ledger } from "./ledger.ts";

// 只有已收到的模型答复能进入自纠。网络、执行、账户和授权错误沿用原来的处理路径。
export class AnswerIssue extends Error {
  readonly kind: "format" | "reference" | "plan" | "repeat";
  readonly refs: string[];
  constructor(kind: AnswerIssue["kind"], message: string, refs: string[] = []) {
    super(message);
    this.kind = kind;
    this.refs = refs;
  }
}

export function checkRefs(refs: string[], known: Set<string>) {
  const invalid = [...new Set(refs.filter(key => !known.has(key)))];
  if (invalid.length) throw new AnswerIssue("reference", "未提供的引用：" + invalid.join("、").slice(0, 200), invalid);
}

export function queueCorrection(m: Mandate, work: Work, issue: AnswerIssue, available: string[], ledger: Ledger) {
  const row = m.receipts.findLast(r => r.work === work.id && r.kind === "model" && r.trigger !== "intake");
  if (!row?.result || !row.input || row.status !== "received" || work.stage || m.domain !== "investment") return false;
  // 本人选择沿用原答复时只重新应用该答复，不能自行改为购买新推理。
  if (m.receipts.some(r=>r.work===work.id && r.action==="沿用原答复" && r.ref===row.id))return false;
  const prior = m.receipts.filter(r => r.work === work.id && r.kind === "event" && r.status === "correcting");
  if (prior.length >= 2 || prior.some(r => r.ref === row.id)) return false;
  // 只从同一轮允许的目录补读，不能把目录编号直接当成模型已看过的证据。
  const read = issue.refs.filter(key => available.includes(key));
  if (read.length) {
    work.activeRead = read;
    work.expanded = [...new Set([...(work.expanded ?? []), ...read])];
  }
  const feedback = {attempt: prior.length + 1, kind: issue.kind, reason: issue.message, read, original: row.id};
  work.correction = feedback;
  receipt(m, work, {kind:"event", action:"自纠 " + feedback.attempt + "/2 · " + issue.message,
    status:"correcting", ref:row.id, input:row.result, result:ledger.artifact(feedback)});
  delete work.savedReport;
  work.state = "ready";
  return true;
}
