import {writeFileSync} from "node:fs";
import {context,contextDigest,fixedGuide,memory,original} from "./context.ts";
import {costBps,standard} from "./decision.ts";
import {digestFile,hashes,signature} from "./run.ts";
import {requireProof as check} from "../p3/native.ts";
import {path,windows} from "./partition.ts";

if(import.meta.main){
  check(digestFile(path("partition.json"))===signature,"unpublished windows");
  const {book}=original(),contexts=[];
  for(const w of windows){
    const c=context(book,w.steps[0]),lessons=await memory(book,w.steps[0]);
    contexts.push({id:w.id,hash:contextDigest(c,lessons),authorized:c.authorized,restricted:c.restricted,
      eligible:c.eligible,ageSeconds:w.steps[0]-c.sourceTime,capitalSnapshotAvailable:c.originalCapitalAvailable,
      excerpts:lessons.map(m=>m.kind)});
  }
  const protocol={
    registered:new Date().toISOString(),partition:signature,guide:fixedGuide,sources:hashes(),contexts,
    design:"BTC perpetual, 12 development episodes. At 3 closes 15 minutes apart, freeze all arms before advancing. Each arm receives its own previous answer only. Keep all attempted observations. One extra close solely for evaluation after the answers are fixed.",
    arms:{D0:"Current investment guide and identity, recorded ordinary-scan eligibility from last known grant and mandate at the episode start. Fixed flat normalized research context.",
      D1:"As D0, hypothetical eligibility true. Identical initial request when already eligible. No real grant.",
      D2:"As D1 plus optional versioned advance plan and required review. Trigger is not a fill. Track only in process memory. No position or return calculation."},
    controls:"Frozen lessons from active private revision and correction only, before the episode. No past target answers, unrestricted retrieval, future feedback, external tools, real orders or notifications. Same 30 raw bars, rolling prior-20, buyer flow, minute book, OI and indicative funding. No live portfolio or news. Research-only structured response replaces full host tool/report exchange.",
    budget:standard,expectedRoundTripBps:costBps,
    presentation:"5 bps/side fixed fee assumption; 4 and 17 bps round up the calibration median and p95 absolute one-minute mid change per side. Slippage proxy, no assumed fee evidence, queue, size or paid funding.",
    recovery:"At most two same-input retries per slot for declared transient errors, with no semantic prompting. Pause on quota. Failures without usage remain unknown. Never retry an interrupted ticket without a return. A missing answer keeps the last observed commitment and cannot count as a wait or successful pair.",
    quality:"Retain all outputs including invalid ones. Check eligibility, signed stop and target geometry, risk bps, review gates and advance version. No output count target. Unsettled reentry, missing plan, invalid price geometry and omitted disposition are defects, not actions.",
    evaluation:[
      "Compare D0/D1 action and direction paired at same cutoff. Report first-turn discordance separately. Count permission as causal support only if a blocked D0 wait flips to valid D1 propose, other changes are diagnostic. Count D1 waits by primary reason. Two naturally eligible episodes check model variability.",
      "D2 plan creation, replacement, cancellation, original terms, expiry, invalidation, touch, ambiguous and assumed state changes are separate from immediate proposals. No production fills or accounting. Distinguish missing execution from new evidence.",
      "For all arms count next-close gate hits including non-price reviews separately, continuing waits and more distant unfulfilled or fulfilled price hurdles. Report terminal review separately. Moving an objective alone never proves error.",
      "Assign each episode by the trailing six-bar close change above +36 or below -36 bps, otherwise range. Active impulse: any of 3 observed closes strictly beyond the previous five highs or lows with above-prior-20 volume and buyer >55% or <45% respectively. At most one independent impulse per episode. Report first and last closes without using them to label an action correct.",
      "At the first cutoff only, compare identified ideas with subsequent three closes. Use both favorable and adverse signed moves vs baseline, descriptive only. Report cases with no direction. No winner inferred from a realized move. No tuning on reserve.",
      "Freeze drawdown, net-return, slippage-deterioration, stability and experience-uptake criteria after development, before any reserve value is seen. No promotion in this step."
    ]
  };
  writeFileSync(path("protocol.json"),JSON.stringify(protocol,null,2)+"\n",{flag:"wx",flush:true});
  console.log(protocol.registered,contexts.length,digestFile(path("protocol.json")));
}
