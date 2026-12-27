import type { DrillReceipt, ManualDrill, Mandate } from "../../shared/agency.ts";
import { atMs, type UsageSample } from "./request-accounting.ts";

export function usageOrigin(id:string,sample:Pick<UsageSample,"investment"|"drill"|"turnId">){
  const {drill,investment}=sample;
  if(drill?.mandate!==id && investment?.mandate!==id)return "other";
  if(!drill)return "natural";
  if(investment || drill.origin!=="manual_drill" || !drill.receipt || sample.turnId!==drill.receipt)return "conflict";
  return "manual";
}

type Expected={run:ManualDrill;receipt:DrillReceipt};
const count=(n:number)=>Number.isSafeInteger(n) && n>=0;
export function drillSpend(m:Mandate,samples:UsageSample[],from:number,until:number) {
  const total={requests:0,input:0,output:0,cachedInput:0,failed:0,unknownUsage:0,unknownCost:0,
    reportedMicros:0,estimatedMicros:0,duplicates:0,conflicts:0,unattributedTokens:0,unmatched:0};
  const expected=new Map<string,Expected>();
  const seen=new Map<string,UsageSample>();
  const matched=new Set<string>();
  const natural=new Set(m.receipts.map(r=>r.id));
  const within=(at:number)=>at>=from && at<until;
  for(const run of m.drills??[]){
    for(const receipt of run.receipts){
      if(receipt.kind!=="model")continue;
      if(expected.has(receipt.id) || natural.has(receipt.id))total.conflicts++;
      expected.set(receipt.id,{run,receipt});
    }
  }
  for(const row of samples){
    const d=row.drill,at=atMs(row.endedAt??row.at);
    if(!d || !within(at))continue;
    const binding=expected.get(d.receipt);
    if(usageOrigin(m.id,row)!=="manual" || !binding || binding.run.runId!==d.runId ||
      binding.run.revision!==d.revision || binding.run.rootWork!==d.rootWork ||
      binding.run.mandate!==d.mandate || binding.run.origin!==d.origin ||
      !count(row.input) || !count(row.output) || !count(row.cachedInput??0) || (row.cachedInput??0)>row.input ||
      binding.receipt.at>at || !binding.receipt.endedAt || at>binding.receipt.endedAt){
      total.conflicts++;
      if(count(row.input) && count(row.output))total.unattributedTokens+=row.input+row.output;
      continue;
    }
    const previous=seen.get(d.receipt);
    if(previous){
      if(JSON.stringify(row)===JSON.stringify(previous))total.duplicates++;
      else {total.conflicts++;total.unattributedTokens+=row.input+row.output;}
      continue;
    }
    seen.set(d.receipt,row);
    const receipt=binding.receipt;
    const usage=receipt.usage;
    if((usage?.input??0)!==row.input || (usage?.output??0)!==row.output ||
      (usage?.cachedInput??0)!==(row.cachedInput??0) ||
      (receipt.status==="received")!==(row.outcome?.status==="ok"))total.conflicts++;
    matched.add(d.receipt);
    total.requests++;
    total.input+=row.input;
    total.output+=row.output;
    total.cachedInput+=row.cachedInput??0;
    if(row.outcome?.status!=="ok")total.failed++;
    if(row.usageStatus!=="complete" || !usage)total.unknownUsage++;
    const amount=typeof row.costUsd==="number" && Number.isFinite(row.costUsd) && row.costUsd>=0?
      Math.round(row.costUsd*1_000_000):undefined;
    if(amount!==undefined && row.costSource==="reported")total.reportedMicros+=amount;
    else{
      total.unknownCost++;
      if(amount!==undefined && row.costSource==="estimated")total.estimatedMicros+=amount;
    }
  }
  for(const [id,{receipt}] of expected){
    if(within(receipt.endedAt??receipt.at) && !matched.has(id) &&
      !samples.some(s=>s.drill?.receipt===id && !within(atMs(s.endedAt??s.at))))total.unmatched++;
  }
  return total;
}
export type DrillSpend=ReturnType<typeof drillSpend>;
