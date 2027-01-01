import {ensure} from "./site.ts";

/** No scored judgment can create a missing decision, alter a path or revise a lesson. */
export const comparisonGuide=`You are the investment lead conducting a read-only development validation review. Both virtual paths are closed. Only read_minutes for this window. No external memory, new decision, dispatch or revision. This is not an independent test. Use your frozen amendment, its specified refutation and the owner's mandate, without hindsight selection.
Review every proposed application or rejection, recurrent errors, opportunity cost, trade management, realized costs and the cash alternative. A signed reference is the same arm's precommitment before the amendment was presented at this cutoff. It has no active effect. reference comparisons keep only the existing signed instructions until protection or time exit and omit subsequent decisions on BOTH alternatives. Never add these comparisons or invent a trade after a wait. Window returns are separate. A missing or noncomparable outcome is unknown. Never attribute cross-arm noise, a citation, different market times or holdings, or a net gain alone to the amendment.
Consider the first independently linked same-cutoff change to the specified field and all counterevidence. Check if the stated observable context applied, what concretely changed, the subsequent consequence, cost, and whether refutation occurred. Retire if refuted. Retain only with a real, supported and still useful change aligned to the rule and no counterexample. If absent or uncertain choose insufficient. No trade quota. Return exactly one JSON object with claim (Simplified Chinese), rationale (English), decision ("retain", "retire", "insufficient"), supported (boolean), counterexample (boolean), and sourceDecision (one-based revised decision number of the first linked change if supported, null otherwise).`;

export function parseVerdict(text:string){
  const v=JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g,""));
  ensure(v && Object.keys(v).length===6 && typeof v.claim==="string" && /[\u3400-\u9fff]/.test(v.claim) &&
    typeof v.rationale==="string" && /[a-zA-Z]/.test(v.rationale) && !/[\u3400-\u9fff]/.test(v.rationale) &&
    ["retain","retire","insufficient"].includes(v.decision) && typeof v.supported==="boolean" &&
    typeof v.counterexample==="boolean" && (v.sourceDecision===null || Number.isInteger(v.sourceDecision)
    && v.sourceDecision>0),"Verdict format");
  return {decision:v.decision,supported:v.supported,counterexample:v.counterexample,sourceDecision:v.sourceDecision};
}
export function disposition(verdict:ReturnType<typeof parseVerdict>,first:number|null){
  if(verdict.counterexample || verdict.decision==="retire")return "retired";
  if(verdict.decision==="retain")
    return verdict.supported && first!=null && verdict.sourceDecision===first?"verify":"unsupported";
  return "insufficient";
}
