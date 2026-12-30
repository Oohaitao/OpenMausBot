import { registeredComparisons } from "./trial-registration.ts";
import { isDeepStrictEqual } from "node:util";
import { businessAudit, type BusinessEvidence } from "./business-score.ts";
import type { AuditSource } from "./audit-source.ts";
import { costAudit, type CostAuditReport } from "./cost-audit.ts";
import { delegateAudit, delegationLead, promptAudit } from "./prompt-audit.ts";
import { feedbackAudit, researchContinuation } from "./feedback-audit.ts";
import { methodAudit } from "./method-audit.ts";
import { recoveryAudit } from "./recovery-audit.ts";
import { crossCheckedGain, pairedGain, type GainVerdict, type PairProof } from "./gain-audit.ts";
import { observationEvidence, windowEvidence } from "./window-evidence.ts";

export type AgyEvidence={
  business?:BusinessEvidence;
  drills?:import("./drill-accounting.ts").DrillSpend;
  from:number;until:number;requests:number;input:number;output:number;tokens:number;
  correctionTokens:number;attentionCorrectionTokens:number;attentionTokens:number;unionTokens:number;
  cacheInput:number;cacheDenominator:number;subsequent:number;reported:number;hits:number;
  blockedTokens:number;judgments:number;problems:number;judged:number;effective:number;
  toolReceipts:number;providerMs:number;unknownCost:number;manual:number;
  digestValid:number;pitViolations:number;historicalJudgments:number;evaluations:number;
  supported:number;refuted:number;inconclusive:number;crossWork:number;studies:number;
  methodGain:GainVerdict;verifiedPairs?:PairProof[];independentComplete?:boolean;
};
type Historical={judgments:number;evaluations:number;supported:number;refuted:number;inconclusive:number;crossWork:number;studies:number};
type Evidence={history:Historical;proof:ReturnType<typeof windowEvidence>;gain:ReturnType<typeof pairedGain>};
type Value=number|string|null|undefined;
function check(name:string,codex:Value,agy:Value){
  const known=(v:Value)=>typeof v==="number"?Number.isFinite(v):!!v;
  return {name,codex:codex??null,agy:agy??null,match:known(codex) && known(agy)?codex===agy:null};
}

export function reconcileEvidence(report:CostAuditReport,agy:AgyEvidence,evidence?:Evidence){
  const {chain,summary,results}=report,{cache,all}=chain;
  const {history,proof,gain}=evidence??{};
  const checks=[
    check("from",report.from,agy.from),check("until",report.until,agy.until),
    check("requests",all.requests,agy.requests),check("input",all.input,agy.input),check("output",all.output,agy.output),
    check("tokens",all.tokens,agy.tokens),check("correction_tokens",chain.correction.tokens,agy.correctionTokens),
    check("attention_correction_tokens",chain.intersection.tokens,agy.attentionCorrectionTokens),
    check("attention_tokens",chain.attention.tokens,agy.attentionTokens),check("union_tokens",chain.union.tokens,agy.unionTokens),
    check("cache_input",cache.cachedInput,agy.cacheInput),check("cache_denominator",cache.denominator,agy.cacheDenominator),
    check("subsequent",cache.subsequent,agy.subsequent),check("cache_reported",cache.reported,agy.reported),
    check("cache_hits",cache.hits,agy.hits),
    check("blocked_tokens",results.reduce((n,r)=>n+r.blockedTokens,0),agy.blockedTokens),
    check("judgments",summary.judgments,agy.judgments),check("original_problems",summary.problems,agy.problems),
    check("judged_problems",summary.judged,agy.judged),check("effective_problems",summary.effective,agy.effective),
    check("tools",results.reduce((n,r)=>n+r.stats.toolReceipts,0),agy.toolReceipts),
    check("manual",results.reduce((n,r)=>n+r.stats.manual,0),agy.manual),
    check("provider_ms",all.measuredMs,agy.providerMs),check("unknown_cost",all.unknownCost,agy.unknownCost),
    check("digest_valid",proof?.valid,agy.digestValid),check("pit_violations",proof?.pitViolations,agy.pitViolations),
    check("historical_judgments",history?.judgments,agy.historicalJudgments),
    check("evaluations",history?.evaluations,agy.evaluations),check("supported",history?.supported,agy.supported),
    check("refuted",history?.refuted,agy.refuted),check("inconclusive",history?.inconclusive,agy.inconclusive),
    check("cross_work",history?.crossWork,agy.crossWork),check("studies",history?.studies,agy.studies),
    check("method_gain",gain?.verdict,agy.methodGain),
  ];
  const keys=Object.keys(report.drills) as (keyof typeof report.drills)[];
  if(keys.some(key=>report.drills[key] || agy.drills?.[key])){
    for(const key of keys)checks.push(check("manual_"+key,report.drills[key],agy.drills?.[key]));
  }
  if(gain?.verdict==="VALIDATED_POSITIVE_GAIN" && agy.methodGain===gain.verdict){
    const bound=agy.independentComplete===true && crossCheckedGain(gain,agy.methodGain,agy.verifiedPairs);
    checks.push(check("verified_pairs",1,agy.independentComplete===true && agy.verifiedPairs?Number(bound):null));
  }
  const mismatches=checks.filter(c=>c.match===false).map(c=>c.name);
  const unverified=checks.filter(c=>c.match===null).map(c=>c.name);
  if(!report.complete || report.chain.all.unknownUsage)unverified.push("request_integrity");
  if(agy.independentComplete===false)unverified.push("independent_integrity");
  const complete=unverified.length===0;
  const status=mismatches.length?"mismatch":complete?"matched":"partial";
  return {checks,mismatches,unverified,status,pass:status==="matched",complete};
}

export type LevelReport={level:"L0"|"L1"|"L2"|"L3"|"L4";reason:string;basis:string[]};
const level=(value:LevelReport["level"],reason:string,basis:string[]):LevelReport=>({level:value,reason,basis});

export function promptEvidence(prompt:ReturnType<typeof promptAudit>,expected:number){
  const same=prompt.filter(r=>r.phase==="same");
  const changes=prompt.filter(r=>r.phase==="tier" || r.phase==="boundary");
  const promptStable=prompt.length===expected && same.length>0 && prompt.every(r=>r.bytesMatch) &&
    same.every(r=>r.stable && r.prefix);
  const discovery=prompt.flatMap(r=>r.discovery?[r.discovery]:[]);
  const discoveryReduced=discovery.length>0 && discovery.every(d=>d.sent<d.full && d.readable && d.headlines);
  return {promptStable,same:same.length,changes:changes.map(r=>({at:r.at,phase:r.phase,bytes:r.toolBytes,cachedInput:r.cachedInput})),
    evidence:same.filter(r=>r.evidence).length,discoveryReduced,discovery};
}

export function delegationEvidence(rows:ReturnType<typeof delegateAudit>,identified:boolean){
  const failed=rows.filter(r=>r.failed).length;
  const verified=rows.filter(r=>r.verified && !r.failed).length;
  const pending=rows.length-failed-verified;
  return {identified,appeared:rows.length,failed,verified,pending,
    passed:identified && verified>0 && !failed && !pending};
}

export function integrationAudit(source:AuditSource,from:number,until:number,agy:AgyEvidence,confirmedLead?:string){
  const report=costAudit(source,from,until);
  const proof=windowEvidence(source,from,until);
  const prompt=promptAudit(source,from,until);
  const packets=promptEvidence(prompt,report.chain.main.requests);
  const chief=delegationLead(prompt,confirmedLead);
  const delegations=delegationEvidence(chief?delegateAudit(source,from,until,chief):[],!!chief);
  const continuation=researchContinuation(source,until,from);
  const topics=prompt.filter(r=>r.topics>0).length;
  const methods=methodAudit(source,until,from);
  const available=new Set(source.mandate.views.filter(v=>!v.withdrawn && !v.scenario).map(v=>v.id));
  const allFeedback=feedbackAudit(source,until).filter(f=>available.has(f.assessment));
  const history={
    judgments:source.mandate.views.filter(v=>v.at<until && !v.withdrawn && !v.scenario).length,
    evaluations:allFeedback.length,
    supported:allFeedback.filter(r=>r.result==="supported").length,
    refuted:allFeedback.filter(r=>r.result==="refuted").length,
    inconclusive:allFeedback.filter(r=>r.result==="inconclusive").length,
    crossWork:methods.used.filter(r=>r.referenced).length,studies:methods.studies,
  };
  const feedback=allFeedback.filter(r=>r.assessedAt>=from && r.original && r.verified);
  const handled=feedback.filter(r=>r.result==="refuted" && r.observedUse && r.followup?.at &&
    (r.followup.state==="rejected" || r.followup.topicRef && ["revised","retired"].includes(r.followup.state))).length;
  const recovery=recoveryAudit(source,until,from).filter(r=>r.verified);
  const observation=observationEvidence(report,proof);
  const gain=pairedGain(methods,report.comparison);
  const reconciliation=reconcileEvidence(report,agy,{history,proof,gain});
  const improved=agy.independentComplete===true && reconciliation.pass && observation.passed &&
    registeredComparisons(methods.trials,report.comparison) &&
    agy.business?.registrationComplete===true && isDeepStrictEqual(methods.trials,agy.business.trials) &&
    methods.comparisons.total===methods.comparisons.settled && methods.comparisons.total===report.comparison.candidates &&
    isDeepStrictEqual(methods.comparisons,agy.business.comparisons) &&
    methods.research.frozen===methods.research.eligibleSources && isDeepStrictEqual(methods.research,agy.business.research) &&
    methods.programs.total===methods.programs.verified && isDeepStrictEqual(methods.programs,agy.business?.programs) &&
    report.summary.problems===report.comparison.candidates &&
    crossCheckedGain(gain,agy.methodGain,agy.verifiedPairs);
  const levels={
    E01:level(continuation.length?"L2":topics?"L1":"L0",continuation.length?
      "Autonomous follow-up linked to an earlier decision and evidence":
      "No verified autonomous continuation in this window",["topic_packets="+topics,"continuations="+continuation.length]),
    E02:level(packets.promptStable?"L1":"L0",packets.promptStable?
      "In-phase tool schemas and message prefixes verified":"Insufficient or unstable same-phase evidence",
      ["prompt_rows="+prompt.length,"same_phase="+packets.same]),
    E03:level(handled?"L2":feedback.length?"L1":"L0",handled?
      "A verified refutation has a linked disposition":"No verified response to a refutation in this window",
      ["verified="+feedback.length,"handled_refuted="+handled]),
    E04:level(improved?"L4":"L0",improved?"Independent method reuse and improvement verified":
      "Independent positive reuse has not been cross-checked",["frozen="+methods.frozen,"pairs="+methods.pairs.length]),
    E05:level(recovery.length?"L3":"L0",recovery.length?"Repair and original-business recovery verified":
      "No complete natural recovery chain in this window",["verified="+recovery.length]),
    E06:level(observation.passed?"L2":"L0",observation.passed?"Autonomous observation only, no live orders":
      "Insufficient independent decisions or incomplete safety evidence",
      ["verified_views="+observation.verified,"original_problems="+observation.problems]),
    E07:level(improved?"L4":"L0",improved?"Independent cost and quality improvement verified":
      "No cross-checked positive gain",["local="+gain.verdict,"agy="+agy.methodGain,"paired="+gain.proofs.length]),
  };
  const pending:string[]=[];
  if(!delegations.passed)pending.push(!chief?"Intelligence lead identity unverified":delegations.appeared?
    "Investment delegation failed or remains unverified":"No natural investment delegation in this window");
  if(!continuation.length)pending.push("No verified autonomous continuation");
  if(!handled)pending.push("No verified disposition of counterevidence");
  if(!recovery.length)pending.push("No complete natural repair recovery chain");
  if(!observation.passed)pending.push("Observation safety not verified");
  if(!improved)pending.push("No cross-checked independent method and gain evidence");
  if(!reconciliation.pass)pending.push("Reconciliation "+reconciliation.status);
  const {supported,refuted,inconclusive}=history;
  const business=businessAudit(report,methods,{assessments:{supported,refuted,inconclusive},
    gain:gain.verdict,pit:proof.pitViolations,reconciled:reconciliation.pass,validated:improved,independent:agy.business});
  return {window:{from,until},reconciliation,levels,pending,drills:report.drills,costs:report.chain.all,business,
    runtime:{...packets,cache:report.chain.cache,delegations,observation,proof},summary:report.summary};
}

export type IntegrationAudit=ReturnType<typeof integrationAudit>;
export type DelegationEvidence=ReturnType<typeof delegationEvidence>;
