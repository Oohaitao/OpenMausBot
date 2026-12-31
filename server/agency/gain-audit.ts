import type { CostAuditReport } from "./cost-audit.ts";
import { proofHash } from "./independence.ts";
import type { methodAudit } from "./method-audit.ts";
import { lossVersion } from "./quality-comparison.ts";

type Methods=Pick<ReturnType<typeof methodAudit>,"frozen"|"independent"|"unverified"|"negative"|"rejected"|"pairs">;
type Comparison=CostAuditReport["comparison"];
type MethodPair=Methods["pairs"][number];
type LossPair=Comparison["pairs"][number];
export type GainVerdict="PENDING_OBSERVATION"|"VALIDATED_POSITIVE_GAIN"|"REJECT_NEGATIVE_GAIN"|"REJECT_INCOMPARABLE";
export type PairProof={method:string;tasks:string;firstMethod:string;secondMethod:string;firstFreeze:string;secondFreeze:string;D:number};
type Eligibility=Exclude<GainVerdict,"VALIDATED_POSITIVE_GAIN">|"eligible";
const digest=/^[0-9a-f]{64}$/;
const key=(p:PairProof)=>JSON.stringify([p.method,p.tasks,p.firstMethod,p.secondMethod,p.firstFreeze,p.secondFreeze,p.D]);

export function methodVerdict(p:Pick<MethodPair,"status"|"stance"|"qualified"|"negative">):Eligibility{
  if(p.negative || p.status==="negative")return "REJECT_NEGATIVE_GAIN";
  if(p.stance==="reject" || p.status==="rejected")return "REJECT_INCOMPARABLE";
  return p.status==="frozen" && p.stance==="adopt" && p.qualified===true && p.negative===false?
    "eligible":"PENDING_OBSERVATION";
}

export function lossVerdict(p:Omit<LossPair,"first"|"second"|"firstFreeze"|"secondFreeze"|"tasks">):Eligibility{
  const costs=[p.timeMs,p.tools,p.memoryCalls,p.manual,p.recurrences,p.failures];
  if(p.D!=null && p.D<=0 || p.quality===false || p.duplicates<0 || costs.some(n=>n!=null && n<0) ||
    (p.usd!=null && p.usd<0))
    return "REJECT_NEGATIVE_GAIN";
  if(p.quality!==true || p.expand!==true || ![p.D,p.duplicates,...costs].every(Number.isFinite) ||
    (p.usd!=null && !Number.isFinite(p.usd)))
    return "PENDING_OBSERVATION";
  return "eligible";
}

export function pairedGain(methods:Methods,comparison:Comparison){
  const proofs:PairProof[]=[];
  const result=(verdict:GainVerdict)=>({verdict,proofs});
  const losses=comparison.pairs;
  // A regression in unlinked costs still rejects the business comparison.
  // It cannot establish a causal gain or loss for an unidentified method.
  if(!methods.frozen && !methods.pairs.length && !methods.negative && !methods.rejected &&
    comparison.policy===lossVersion)return result("PENDING_OBSERVATION");
  const verdicts=[...methods.pairs.map(methodVerdict),...losses.map(lossVerdict)];
  if(methods.negative || verdicts.includes("REJECT_NEGATIVE_GAIN"))return result("REJECT_NEGATIVE_GAIN");
  if(methods.rejected || comparison.policy!==lossVersion || verdicts.includes("REJECT_INCOMPARABLE"))
    return result("REJECT_INCOMPARABLE");
  if(!losses.length || methods.unverified!==false || methods.negative!==false || methods.rejected!==false ||
    verdicts.includes("PENDING_OBSERVATION") || comparison.unpaired!==0 || methods.pairs.length!==losses.length ||
    comparison.candidates!==2*losses.length || methods.frozen!==comparison.candidates)return result("PENDING_OBSERVATION");
  if(methods.independent!==true || comparison.independent!==true)return result("REJECT_INCOMPARABLE");
  const used=new Set<string>();
  const sameMethod=new Set<string>();
  for(const loss of losses){
    const links=methods.pairs.filter(m=>m.first===loss.first && m.second===loss.second && m.tasks===loss.tasks);
    if(links.length!==1)return result("REJECT_INCOMPARABLE");
    const method=links[0];
    sameMethod.add(proofHash([method.method,method.version,method.signature,method.criterion]));
    const {firstMethod,secondMethod,tasks}=method;
    const {first,second,firstFreeze,secondFreeze,D}=loss;
    const ids=[first,second,firstMethod,secondMethod,firstFreeze,secondFreeze,tasks];
    if(!method.version || !method.criterion || !digest.test(method.method) || !digest.test(method.signature) ||
      D==null || !ids.every(id=>id && digest.test(id)))return result("PENDING_OBSERVATION");
    for(const id of ids){
      if(used.has(id))return result("REJECT_INCOMPARABLE");
      used.add(id);
    }
    proofs.push({method:method.method,tasks,firstMethod,secondMethod,firstFreeze,secondFreeze,D});
  }
  if(sameMethod.size!==1)return result("REJECT_INCOMPARABLE");
  return result(proofs.length>=2?"VALIDATED_POSITIVE_GAIN":"PENDING_OBSERVATION");
}

export function matchingPairs(local:string[],independent:string[]){
  const remaining=new Set(local);
  return local.length>=2 && remaining.size===local.length && local.length===independent.length &&
    independent.every(id=>remaining.delete(id));
}

export function crossCheckedGain(local:ReturnType<typeof pairedGain>,remote:GainVerdict,verified?:PairProof[]){
  return local.verdict==="VALIDATED_POSITIVE_GAIN" && remote==="VALIDATED_POSITIVE_GAIN" && !!verified &&
    verified.every(p=>Number.isFinite(p.D) && p.D>0) && matchingPairs(local.proofs.map(key),verified.map(key));
}
