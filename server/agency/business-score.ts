import { proofHash } from "./independence.ts";

export type BusinessReceipt = {
  key:string;
  kind:"dispatch"|"passive_event"|"rejection"|"confirmed"|"unknown";
  work:string;
  method?:string;
  status:string;
  at:number;
  elapsedMs?:number;
  noticeKey?:string;
  resultDigest?:string;
};

export type BusinessTrial = {
  id:string;
  method:string;
  signature:string;
  work:string;
  fromMs:number;
  untilMs:number;
  knownMs:number;
  quality:"supported"|"refuted"|"inconclusive";
  costTokens:number|null;
};

export type BusinessScore = {
  receipts:BusinessReceipt[];
  counts:Record<BusinessReceipt["kind"],number>;
  dispatches:number;
  passiveEvents:number;
  confirmed:number;
  rejected:number;
  unresolved:number;
  measuredLatencyMs:number|null;
  trialPairs:{first:string;second:string;method:string;costDelta:number|null}[];
  verifiedTrials:number;
  unitCost:number|null;
  verdict:"pending"|"rejected"|"validated";
};

const kinds:BusinessReceipt["kind"][]=["dispatch","passive_event","rejection","confirmed","unknown"];

export const unitCost=(total:number,verified:number,complete:boolean)=>
  complete && Number.isFinite(total) && Number.isFinite(verified) && verified>0?total/verified:null;

export function classifyBusinessReceipts(rows:readonly BusinessReceipt[]):BusinessReceipt[] {
  const seen=new Set<string>();
  return rows.filter(row=>{
    if(!row.key || seen.has(row.key))return false;
    seen.add(row.key);
    return Number.isFinite(row.at) && row.at>=0;
  }).map(row=>({...row,kind:row.kind}));
}

function readyTrial(row:BusinessTrial) {
  return row.fromMs<row.untilMs && row.untilMs<=row.knownMs &&
    row.quality!=="inconclusive" && Number.isFinite(row.costTokens??NaN);
}

export function pairBusinessTrials(rows:readonly BusinessTrial[]) {
  const waiting:BusinessTrial[]=[];
  const pairs:{first:string;second:string;method:string;costDelta:number|null}[]=[];
  for(const row of [...rows].sort((a,b)=>a.fromMs-b.fromMs)){
    if(!readyTrial(row))continue;
    const index=waiting.findIndex(prev=>prev.method===row.method && prev.signature===row.signature &&
      prev.untilMs<=prev.knownMs && prev.untilMs<=row.fromMs && prev.work!==row.work);
    if(index<0){waiting.push(row);continue;}
    const prev=waiting.splice(index,1)[0];
    pairs.push({first:prev.id,second:row.id,method:row.method,
      costDelta:prev.costTokens!=null&&row.costTokens!=null?prev.costTokens-row.costTokens:null});
  }
  return pairs;
}

export function businessScore(rows:readonly BusinessReceipt[], trials:readonly BusinessTrial[], totalTokens?:number):BusinessScore {
  const receipts=classifyBusinessReceipts(rows);
  const counts=Object.fromEntries(kinds.map(kind=>[kind,receipts.filter(row=>row.kind===kind).length])) as Record<BusinessReceipt["kind"],number>;
  const pairs=pairBusinessTrials(trials);
  const verifiedTrials=trials.filter(readyTrial).length;
  const unresolved=counts.unknown+receipts.filter(row=>row.kind==="passive_event" && row.status!=="confirmed").length;
  const measured=receipts.filter(row=>row.elapsedMs!=null && Number.isFinite(row.elapsedMs));
  const measuredLatencyMs=measured.length?measured.reduce((sum,row)=>sum+row.elapsedMs!,0)/measured.length:null;
  const complete=unresolved===0 && verifiedTrials===trials.length && trials.length>0;
  const positive=pairs.length>=2 && pairs.every(pair=>pair.costDelta!=null && pair.costDelta>0);
  const verdict=rows.some(row=>row.kind==="rejection" && row.status==="rejected")?"rejected":
    complete&&positive?"validated":"pending";
  return {receipts,counts,dispatches:counts.dispatch,passiveEvents:counts.passive_event,
    confirmed:counts.confirmed,rejected:counts.rejection,unresolved,measuredLatencyMs,
    trialPairs:pairs,verifiedTrials,unitCost:unitCost(totalTokens??0,verifiedTrials,complete),verdict};
}

export const businessPairId=(first:string,second:string)=>proofHash([first,second]);
