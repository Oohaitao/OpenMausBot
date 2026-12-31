import { lossVerdict } from "./gain-audit.ts";
import { registeredComparisons } from "./trial-registration.ts";
import { isDeepStrictEqual } from "node:util";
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

const count=(n:unknown):n is number=>typeof n==="number" && Number.isSafeInteger(n) && n>=0;
const key=(s:unknown):s is string=>typeof s==="string" && !!s.trim();
export const unitCost=(total:number|null|undefined,verified:number,complete:boolean)=>
  complete && count(total) && count(verified) && verified>0?total/verified:null;

export function classifyBusinessReceipts(rows:readonly BusinessReceipt[]):BusinessReceipt[] {
  const groups=new Map<string,BusinessReceipt>();
  for(const row of rows){
    const old=groups.get(row.key);
    const conflict=()=>({...row,kind:"unknown" as const,status:"unknown",elapsedMs:undefined});
    if(!key(row.key) || !key(row.work) || !key(row.status) || !kinds.includes(row.kind) ||
      !count(row.at) || row.elapsedMs!=null && !count(row.elapsedMs)){
      groups.set(row.key,conflict());
      continue;
    }
    if(!old){groups.set(row.key,{...row});continue;}
    const {elapsedMs:a,...left}=old,{elapsedMs:b,...right}=row;
    groups.set(row.key,!isDeepStrictEqual(left,right) || a!=null && b!=null && a!==b?
      conflict():{...old,elapsedMs:a??b});
  }
  return [...groups.values()];
}

function readyTrial(row:BusinessTrial) {
  return [row.id,row.work,row.method,row.signature].every(key) &&
    [row.fromMs,row.untilMs,row.knownMs].every(count) &&
    row.fromMs<row.untilMs && row.untilMs<=row.knownMs &&
    (row.quality==="supported" || row.quality==="refuted") &&
    (row.costTokens===null || count(row.costTokens));
}

export function pairBusinessTrials(rows:readonly BusinessTrial[]) {
  const waiting:BusinessTrial[]=[];
  const pairs:{first:string;second:string;method:string;costDelta:number|null}[]=[];
  // Ambiguous identity makes first-match selection order dependent.
  if(new Set(rows.map(t=>t.id)).size!==rows.length || new Set(rows.map(t=>t.work)).size!==rows.length)return [];
  for(const row of [...rows].sort((a,b)=>a.fromMs-b.fromMs || (a.id<b.id?-1:a.id>b.id?1:0))){
    if(!readyTrial(row))continue;
    const index=waiting.findIndex(prev=>prev.method===row.method && prev.signature===row.signature &&
      prev.knownMs<=row.fromMs && prev.work!==row.work);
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
  const verifiedTrials=trials.filter(t=>readyTrial(t) && count(t.costTokens)).length;
  const unresolved=counts.unknown+receipts.filter(row=>row.kind==="passive_event" && row.status!=="confirmed").length;
  const measured=receipts.filter(row=>row.kind==="dispatch" && count(row.elapsedMs));
  const measuredLatencyMs=measured.length?measured.reduce((sum,row)=>sum+row.elapsedMs!,0)/measured.length:null;
  const complete=unresolved===0 && verifiedTrials===trials.length && trials.length>0 &&
    new Set(trials.map(t=>t.work)).size===trials.length && new Set(trials.map(t=>t.id)).size===trials.length &&
    trials.every(t=>t.quality==="supported") && trials.reduce((n,t)=>n+t.costTokens!,0)===totalTokens;
  // This input has no signed comparison, risk or independent verifier proof.
  // Only a joined audit can validate an improvement.
  const verdict=counts.rejection || trials.some(t=>t.quality==="refuted")?"rejected":"pending";
  return {receipts,counts,dispatches:counts.dispatch,passiveEvents:counts.passive_event,
    confirmed:counts.confirmed,rejected:counts.rejection,unresolved,measuredLatencyMs,
    trialPairs:pairs,verifiedTrials,unitCost:unitCost(totalTokens,verifiedTrials,complete),verdict};
}

export const businessPairId=(first:string,second:string)=>proofHash([first,second]);

// The parallel business report uses the same precommitted comparison and
// method receipts as v1. A lower token count alone has no promotion path.
export type BusinessEvidence={
  registrationComplete?:boolean;
  comparisons?:ReturnType<typeof import("./comparison-audit.ts").comparisonAudit>;
  research?:ReturnType<typeof import("./research-proof.ts").auditResearch>;
  trials?:ReturnType<typeof import("./trial-registration.ts").auditTrials>;
  programs?:ReturnType<typeof import("./program-evidence.ts").auditPrograms>;
  requestDigest?:string;
  methodDigest?:string;
  tools:import("./business-tools.ts").BusinessTools;
  decisions:{verified:number;digest:string};
  assessments:Record<string,number>;
  memoryEvaluations:number;
  legacyEffective:number;
  methods:number;
  methodKeys:string[];
  sourcesComplete:boolean;
};

export function businessAudit(
  report:import("./cost-audit.ts").CostAuditReport,
  methods:ReturnType<typeof import("./method-audit.ts").methodAudit>,
  audit:{assessments:Record<string,number>;gain:import("./gain-audit.ts").GainVerdict;
    pit:number|null;reconciled:boolean;validated:boolean;independent?:BusinessEvidence},
){
  const {businessTools:tools,summary,chain,comparison}=report;
  const remote=audit.independent;
  const verified=report.results.filter(r=>r.outcome==="solved" || r.outcome==="verified_wait");
  const digest=proofHash(verified.map(r=>r.problem).sort());
  const requestsMatch=remote?.requestDigest===report.requestDigest;
  const toolsMatch=!!remote && isDeepStrictEqual(tools,remote.tools);
  const assessmentsMatch=!!remote && isDeepStrictEqual(audit.assessments,remote.assessments);
  const problemSetMatch=!!remote && remote.decisions.verified===verified.length && remote.decisions.digest===digest;
  const methodsMatch=!!remote && remote.methods===methods.frozen && remote.methodDigest===methods.sampleDigest &&
    isDeepStrictEqual(methods.pairs.map(p=>businessPairId(p.firstMethod,p.secondMethod)).sort(),remote.methodKeys.toSorted());
  const programsMatch=isDeepStrictEqual(methods.programs,remote?.programs);
  const comparisonsMatch=isDeepStrictEqual(methods.comparisons,remote?.comparisons);
  const {digest:comparisonEvidenceDigest,...comparisons}=methods.comparisons;
  const researchMatch=isDeepStrictEqual(methods.research,remote?.research);
  const {digest:researchDigest,...research}=methods.research;
  const researchComplete=researchMatch && research.eligibleSources===research.frozen;
  const trialsMatch=isDeepStrictEqual(methods.trials,remote?.trials);
  const {digest:trialDigest,comparisonDigest,...trials}=methods.trials;
  const {digest:programDigest,...programs}=methods.programs;
  const programsComplete=programsMatch && programs.total===programs.verified;
  const comparable=!!remote?.sourcesComplete && methodsMatch && programsComplete && researchComplete && audit.pit===0 && methods.independent;
  const independentReuse=comparable?methods.pairs.filter(p=>p.qualified && p.status==="frozen" &&
    p.stance==="adopt" && !p.negative).length:0;
  const independentRejection=comparable?methods.pairs.filter(p=>p.stance==="reject" && p.status==="rejected").length:0;
  const gaps:string[]=[];
  if(!requestsMatch || !toolsMatch || !assessmentsMatch || !problemSetMatch || !methodsMatch || !programsMatch || !trialsMatch || !researchMatch ||
    !comparisonsMatch || !audit.reconciled)
    gaps.push("independent_verification");
  if(!registeredComparisons(methods.trials,comparison) || !remote?.registrationComplete)gaps.push("prospective_registration");
  if(!programsComplete)gaps.push("program_evidence");
  if(!researchComplete)gaps.push("method_source");
  if(comparisons.total!==comparisons.verified)gaps.push("comparison_origin");
  if(comparisons.verified!==comparisons.settled)gaps.push("unsettled_comparison");
  if(!report.complete || !remote?.sourcesComplete || tools.unverified || chain.all.unknownUsage)
    gaps.push("source_integrity");
  if(summary.unfinished || summary.crosses || !summary.effective || summary.problems!==summary.effective)
    gaps.push("incomplete_window");
  if(audit.pit!==0)gaps.push("point_in_time");
  if(chain.all.unknownCost || chain.all.unknownTime || tools.totalMs==null || chain.all.costUsd==null)
    gaps.push("missing_costs");
  if(independentReuse<2 || comparison.unpaired || methods.unverified ||
      comparison.candidates!==summary.problems || !comparison.independent)gaps.push("insufficient_pairs");
  if(!audit.validated)gaps.push("unproven_gain");
  const negative=audit.gain==="REJECT_NEGATIVE_GAIN" || comparison.pairs.some(p=>lossVerdict(p)==="REJECT_NEGATIVE_GAIN");
  const verdict=negative?"rejected":gaps.length?"pending":"validated";
  return {tools,toolsMatch,requestsMatch,assessmentsMatch,problemSetMatch,methodsMatch,programsMatch,programs,trialsMatch,trials,researchMatch,research,
    comparisonsMatch,comparisons,
    assessments:Object.values(audit.assessments).reduce((sum,n)=>sum+n,0),
    memoryEvaluations:remote?.memoryEvaluations??null,effective:verified.length,
    independentEffective:remote?.decisions.verified??null,legacyEffective:remote?.legacyEffective??null,
    verifiedMethods:methods.frozen,unverifiedMethods:methods.unverifiedCount,
    methodPairs:methods.pairs.length,independentReuse,independentRejection,
    unitCost:unitCost(chain.all.tokens,verified.length,verdict==="validated"),
    // These comparisons cover observation quality and cost only.
    investmentReturn:null,verdict,gaps};
}
