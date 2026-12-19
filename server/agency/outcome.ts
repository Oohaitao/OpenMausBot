import type { Mandate, Observation, Outcome, Report } from "../../shared/agency.ts";
import type { Ledger } from "./ledger.ts";

/** A change in a quoted price can test a claim. It is never an account return. */
export function mature(ledger: Ledger, v: Report, next: Observation): Outcome | undefined {
  if (!v.snapshot || v.outcome || !v.next.at || v.next.at > next.as_of*1000) return;
  const prior = ledger.read<Observation>(v.snapshot);
  const end = v.next.at/1000;
  const findings: Record<string,unknown>[] = [];
  for (const prev of prior.instruments) {
    const last = prev.data.bars?.at(-1);
    const current = next.instruments.find(x=>x.product.id===prev.product.id);
    if (!last || !current || next.scope.interval!==prior.scope.interval) continue;
    const rows = current.data.bars?.filter(b=>b.t >= prior.as_of && b.close_at<=end) ?? [];
    if (!rows.length || rows[0].t-prior.as_of >= prior.scope.interval ||
        end-rows.at(-1)!.close_at>=prior.scope.interval || rows.some((r,i)=>i && r.t!==rows[i-1].close_at)) continue;
    const pct = rows.map(b=>b.c/last.c-1);
    findings.push({product:prev.product.id, from:last.close_at, to:rows.at(-1)!.close_at,
      marketChange:pct.at(-1), lowestClose:Math.min(...pct), highestClose:Math.max(...pct),
      realizedReturn:null, state:"MARKET_ONLY", costs:"NO_EXECUTION", actualFill:null});
  }
  return {assessedAt:next.as_of*1000, baseline:"价格变化和不行动对照，未发生交易", findings,
    status:findings.length === prior.instruments.length ? "MARKET_ONLY" : "INCOMPLETE"};
}

export function recordReview(m: Mandate, ledger: Ledger, observation: Observation) {
  for (const v of m.views) {
    const outcome = mature(ledger,v,observation);
    if (!outcome) continue;
    v.outcome=outcome;
    const event = "outcome:"+v.id;
    if (!m.questions.some(q=>q.event===event)) m.questions.push({
      id: event, event, view: v.id, at:Date.now(), text:"到期复盘，原依据是否仍成立？"+JSON.stringify(outcome),
    });
  }
}
