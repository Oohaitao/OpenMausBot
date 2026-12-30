import { businessPairId, type BusinessEvidence } from "./business-score.ts";
import type { AuditSource } from "./audit-source.ts";
import type { GainVerdict, PairProof } from "./gain-audit.ts";
import { proofHash } from "./independence.ts";
import { integrationAudit, type AgyEvidence } from "./integration-audit.ts";
import { lossVersion } from "./quality-comparison.ts";

type Task={work_id:string;view_id:string};
type Candidate={
  id:string;source:string;method_id:string;freeze_digest:string;later_freeze_digest:string;
  ledger_verified:boolean;evidence_digest_verified:boolean;pit_violation_count:number;
  b_stance?:string;b_negative?:boolean;withdrawn:boolean;superseded:boolean;review_required:boolean;
  task_a:Task;task_b:Task;
};
type PairResult={id:string;comparison_id:string;d:number|null;checks:Record<string,string>;issues:string[]};
type Gain={
  verdict:GainVerdict;l4_accepted:boolean;valid_verified_pairs:number;negative_or_degraded_count:number;
  unbound_pairs:number;duplicate_or_reused_pairs:number;incomparable_pairs:number;pairs:PairResult[];
};
type VerifierReport={
  drills?:AgyEvidence["drills"];
  drill_evidence?:{issues:number};
  business_tools?:BusinessEvidence["tools"];
  usage_source?:{usage_conflicts:number;malformed:number};
  verifier:string;independent_from_codex:boolean;read_only:boolean;
  mandate_head:{id_prefix:string;version:number;revision:number};
  accounting:{
    request_digest?:string;
    business_outcomes?:BusinessEvidence["decisions"];
    window_utc:{from:string;until:string;half_open:boolean};total:Record<string,number>;
    counts:Record<string,number>;ratios:Record<string,number>;cost_dimensions:Record<string,number>;
    breakdown:{correction_total_tokens:number;attention_correction:{tokens:number};attention:{tokens:number};
      correction_or_attention_union:{tokens:number};blocked_work:{tokens:number}};
  };
  historical_inventory:{assessments_by_result?:Record<string,number>;cutoff_utc:string;judgments:number;evaluations_total:number;evaluations_by_status:Record<string,number>;
    knowledge_cross_work_cited_all:number;studies_total:number};
  integrity_and_pit:{digest_valid:number;digest_mismatched:number;digest_missing:number;non_json_objects:number;pit_violation_count:number};
  frozen_methods_audit:{comparisons?:BusinessEvidence["comparisons"];research?:BusinessEvidence["research"];programs?:BusinessEvidence["programs"];trials?:BusinessEvidence["trials"];sample_digest?:string;verified_samples?:number;until_utc:string;gate_candidates:Candidate[];invalid_samples:unknown[];frozen_comparisons:{invalid:unknown[];verified?:number;digest?:string}};
  method_gain_evaluation:Gain;
};

function binding(c:Candidate){
  const ids=[c.task_a?.work_id,c.task_a?.view_id,c.task_b?.work_id,c.task_b?.view_id];
  return ids.every(s=>typeof s==="string" && s.length)?proofHash(ids):undefined;
}

export function pairedProofs(report:Pick<VerifierReport,"method_gain_evaluation"|"frozen_methods_audit">){
  const {method_gain_evaluation:g,frozen_methods_audit:f}=report;
  if(g.verdict!=="VALIDATED_POSITIVE_GAIN" || g.l4_accepted!==true || g.valid_verified_pairs<2 ||
    g.unbound_pairs!==0 || g.duplicate_or_reused_pairs!==0 || g.incomparable_pairs!==0 ||
    g.negative_or_degraded_count!==0 || f.invalid_samples.length || f.frozen_comparisons.invalid.length)return;
  const candidates=f.gate_candidates;
  const checked=new Map(g.pairs.map(r=>[r.id,r]));
  const methods=candidates.filter(c=>c.source==="c05_frozen_method");
  const comparisons=candidates.filter(c=>c.source==="c06_frozen_comparison" && c.method_id===lossVersion);
  if(methods.length<2 || methods.length!==comparisons.length || candidates.length!==2*methods.length ||
    checked.size!==methods.length || checked.size!==g.pairs.length || g.valid_verified_pairs!==g.pairs.length ||
    new Set(candidates.map(c=>c.id)).size!==candidates.length ||
    new Set(g.pairs.map(r=>r.comparison_id)).size!==methods.length)return;
  const dimensions=["frozen_method","independent_problem","independent_input","non_overlapping_window",
    "evidence_digest_verified","costs_and_slippage","quality_and_risk","full_cost_accounting",
    "error_recurrence","user_intervention","not_withdrawn_or_invalidated"];
  for(const c of candidates){
    const row=checked.get(c.id);
    if(row && (row.d==null || !Number.isFinite(row.d) || row.d<=0 || row.issues.length ||
      !dimensions.every(k=>row.checks[k]==="PASS")))return;
    if(c.ledger_verified!==true ||
      c.evidence_digest_verified!==true || c.pit_violation_count!==0 || c.withdrawn!==false ||
      c.superseded!==false || c.review_required!==false)return;
  }
  const proofs:PairProof[]=[];
  for(const m of methods){
    const tasks=binding(m);
    const links=comparisons.filter(c=>binding(c)===tasks);
    if(!tasks || links.length!==1 || m.b_stance!=="adopt" || m.b_negative!==false)return;
    const c=links[0],row=checked.get(m.id);
    if(!row || row.comparison_id!==c.id || row.d==null)return;
    const D=row.d;
    proofs.push({method:m.method_id,tasks,firstMethod:m.freeze_digest,secondMethod:m.later_freeze_digest,
      firstFreeze:c.freeze_digest,secondFreeze:c.later_freeze_digest,D});
  }
  return proofs;
}

export function reconcileVerifier(source:AuditSource,report:VerifierReport,from:number,until:number){
  const {accounting:a,historical_inventory:h,integrity_and_pit:p,mandate_head:head}=report;
  const {total:t,counts:c,breakdown:b,ratios:q,window_utc:window}=a;
  if(report.verifier!=="verify_l4_evidence/1" || report.independent_from_codex!==true || report.read_only!==true ||
    head.id_prefix!==source.mandate.id.slice(0,8) || head.revision!==source.mandate.revisions.at(-1)?.version ||
    window.half_open!==true || Date.parse(h.cutoff_utc)!==until || Date.parse(report.frozen_methods_audit.until_utc)!==until)
    throw new Error("Unverified evidence source or cutoff");
  const f=report.frozen_methods_audit;
  const assessments=h.assessments_by_result && {supported:0,refuted:0,inconclusive:0,...h.assessments_by_result};
  const business:BusinessEvidence|undefined=report.business_tools && a.business_outcomes && assessments &&
    f.verified_samples!=null?{
      registrationComplete:f.trials?.complete===true && f.trials.compared>0 &&
        f.trials.compared===f.frozen_comparisons.verified && f.trials.comparisonDigest===f.frozen_comparisons.digest,
      requestDigest:a.request_digest,methodDigest:f.sample_digest,programs:f.programs,trials:f.trials,research:f.research,
      comparisons:f.comparisons,
      tools:report.business_tools,decisions:a.business_outcomes,assessments,
      legacyEffective:c.verified_effective_original_problems,memoryEvaluations:h.evaluations_total,
      methods:f.verified_samples,methodKeys:f.gate_candidates.filter(x=>x.source==="c05_frozen_method")
        .map(x=>businessPairId(x.freeze_digest,x.later_freeze_digest)),
      sourcesComplete:head.version===source.version && Date.parse(window.from)===from && Date.parse(window.until)===until &&
        report.usage_source?.usage_conflicts===0 && report.usage_source.malformed===0 &&
        !f.invalid_samples.length && !f.frozen_comparisons.invalid.length && !!f.programs && f.programs.total===f.programs.verified,
    }:undefined;
  const totals=business?.assessments??h.evaluations_by_status;
  const evidence:AgyEvidence={
    business,
    drills:report.drills,from:Date.parse(window.from),until:Date.parse(window.until),requests:t.requests,input:t.input,output:t.output,tokens:t.tokens,
    correctionTokens:b.correction_total_tokens,attentionCorrectionTokens:b.attention_correction.tokens,
    attentionTokens:b.attention.tokens+b.attention_correction.tokens,unionTokens:b.correction_or_attention_union.tokens,
    cacheInput:q.subsequent_cached_input,cacheDenominator:q.subsequent_reported_input,subsequent:q.subsequent_total_requests,
    reported:q.subsequent_reported_requests,hits:q.subsequent_cache_hits,blockedTokens:b.blocked_work.tokens,
    judgments:c.judgments,problems:c.distinct_original_problems,judged:c.judged_original_problems,
    effective:business?.decisions.verified??c.verified_effective_original_problems,providerMs:t.provider_elapsed_ms,
    unknownCost:a.cost_dimensions.unknown_cost_requests,toolReceipts:c.tool_calls,manual:c.manual_resumes,
    digestValid:p.digest_valid,pitViolations:p.pit_violation_count,historicalJudgments:h.judgments,
    evaluations:business?Object.values(totals).reduce((sum,n)=>sum+n,0):h.evaluations_total,
    supported:totals.supported,refuted:totals.refuted,inconclusive:totals.inconclusive,crossWork:h.knowledge_cross_work_cited_all,studies:h.studies_total,
    methodGain:report.method_gain_evaluation.verdict,verifiedPairs:pairedProofs(report),
    independentComplete:!!f.programs && f.programs.total===f.programs.verified &&
      !report.drill_evidence?.issues && !report.drills?.conflicts && !report.drills?.unmatched && head.version===source.version && [p.digest_mismatched,p.digest_missing,p.non_json_objects,
      c.ambiguous_usage_links,c.incomplete_requests,c.invalid_usage_links,c.orphan_usage_in_window,c.unmatched_usage].every(n=>n===0),
  };
  return integrationAudit(source,from,until,evidence);
}
