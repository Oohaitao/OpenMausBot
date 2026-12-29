import type {Bar, Mandate, Observation, Report} from "../../shared/agency.ts";
import {visibleBars} from "./bar-evidence.ts";
import {marketProof} from "./feedback-audit.ts";
import {proofHash} from "./independence.ts";
import type {Judgment} from "./reasoning.ts";

type Read=<T>(hash:string)=>T;
type Settlement={samples:{product:string;baseline:Bar;closes:Bar[]}[]};
const price=({close_at,available_at,c,source,quote_unit}:Bar)=>({close_at,available_at,c,source,quote_unit});

export function verifiedRead(read:Read):Read {
  return <T>(hash:string)=>{
    const data=read<T>(hash);
    if(proofHash(data)!==hash)throw Error("原件摘要不一致");
    return data;
  };
}

export function settledPrices(v:Report,asOf:number,read:Read) {
  const w=v.reviewWindow,o=v.outcome;
  if(!w || !o?.evidence || o.status!=="MARKET_ONLY" || w.products.length!==1 || w.bars<1 || w.bars>24 ||
      !Number.isSafeInteger(asOf) || o.assessedAt>asOf*1000 || w.until>asOf)return;
  const checked=verifiedRead(read);
  const proof=checked<Settlement>(o.evidence);
  const original=<T>(hash:string)=>hash===o.evidence?proof as T:checked<T>(hash);
  if(!marketProof({original},v,asOf))return;
  const {product,baseline,closes}=proof.samples[0];
  if(!(baseline.c>0) || baseline.close_at>baseline.available_at || baseline.t+w.interval!==baseline.close_at ||
      closes.at(-1)?.close_at!==w.until || closes.some(b=>b.source!==baseline.source || b.quote_unit!==baseline.quote_unit))return;
  return {product,interval:w.interval,baseline:price(baseline),closes:closes.map(b=>({
    ...price(b),changeFromBaseline:b.c/baseline.c-1,
  })),observedAt:o.assessedAt/1000};
}

export function boundReview(m:Mandate,priorWork:string,rootWork:string,obs:Observation,cutoff:number,read:Read){
  const v=m.views.find(v=>v.work===priorWork);
  const w=m.work.find(w=>w.id===priorWork);
  const window=v?.reviewWindow;
  if(!v?.snapshot || v.withdrawn || v.scenario || v.work===rootWork || v.at>=cutoff*1000 ||
    !Number.isSafeInteger(cutoff) || cutoff>obs.as_of || !w?.artifact || w.state!=="done" || w.stage ||
    w.once || w.parent || w.revisit || w.scenario || !w.finished || w.finished>cutoff*1000 ||
    w.snapshot!==v.snapshot || w.revision!==v.revision || v.revision!==m.revisions.at(-1)?.version ||
    !window || window.pool!==obs.scope.pool || window.interval!==obs.scope.interval ||
    window.products.length!==1 || !obs.scope.products.includes(window.products[0]) ||
    !Number.isSafeInteger(window.bars) || window.bars<1 || window.bars>24 ||
    v.corrections?.some(c=>c.at<=cutoff))throw Error("无法在当前范围复核原判断");
  const checked=verifiedRead(read);
  const saved=checked<Report>(w.artifact),input=checked<Observation>(v.snapshot);
  const product=window.products[0],original=input.instruments.find(i=>i.product.id===product);
  const baseline=visibleBars(original?.data.bars??[],input.as_of).findLast(b=>b.t+window.interval===b.close_at && b.c>0);
  if(!baseline || input.scope.pool!==window.pool || input.scope.interval!==window.interval ||
    input.as_of*1000>v.at || saved.id!==v.id || saved.work!==v.work || saved.revision!==v.revision ||
    saved.at!==v.at || saved.snapshot!==v.snapshot || saved.claim!==v.claim || saved.invalidation!==v.invalidation ||
    saved.reviewWindow?.until!==window.until || saved.reviewWindow.bars!==window.bars ||
    saved.reviewWindow.interval!==window.interval || saved.reviewWindow.pool!==window.pool ||
    saved.reviewWindow.products.length!==1 || saved.reviewWindow.products[0]!==product)
    throw Error("原判断或结算窗口不匹配");
  const first=window.until-(window.bars-1)*window.interval;
  if(first!==(Math.floor(Math.max(input.as_of,v.at/1000)/window.interval)+1)*window.interval)
    throw Error("原判断结算起点不匹配");
  const prior={claim:saved.claim,invalidation:saved.invalidation,product,interval:window.interval,
    decisionAt:Math.floor(saved.at/1000),baseline:price(baseline),first,until:window.until,bars:window.bars};
  const reviewResult=settledPrices(v,cutoff,read);
  if(reviewResult && proofHash(reviewResult.baseline)!==proofHash(prior.baseline))
    throw Error("原判断基准价不匹配");
  return {prior,reviewResult};
}

export function checkDrillAssessment(frame:ReturnType<typeof boundReview>,
  report:Pick<Judgment,"action"|"assessments"|"change"|"uses">){
  const a=report.assessments?.[0];
  const cited=(ref:string)=>report.uses.some(u=>u.ref===ref && u.use!=="reject" && u.reason.trim());
  if(!a || report.assessments?.length!==1 || a.ref!=="prior" || !cited("prior") ||
    a.refs.some(ref=>!cited(ref)) || !a.reason.trim())return "assess_prior_once_with_cited_refs";
  if(!frame.reviewResult && (report.action!=="unresolved" || a.result!=="inconclusive"))
    return "unsettled_window";
  if(frame.reviewResult && !a.refs.includes("reviewResult"))return "cite_settled_result";
  if((a.result==="inconclusive")!==!!a.gap)return "assessment_gap_required_only_if_inconclusive";
  if(a.result==="refuted" && !report.change.trim())return "explain_revision_or_retirement";
}
