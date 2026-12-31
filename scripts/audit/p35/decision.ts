// A measurement form, never an investment action. No import of dispatch, notification or simulation.
import {z} from "zod";
import type {ProfessionalInferenceInput} from "../../../server/professional-task.ts";
import {type Frame,visible, type context, type memory} from "./context.ts";
import {type Arm} from "./partition.ts";
import {requireProof as check} from "../p3/native.ts";

export const standard={
  notionalCapFraction:0.20,lossCapBps:25,minimumStopBps:45,minimumTargetBps:50,
  feeScenarioPerSideBps:5,moveAllowancePerSideBps:4,stressMovePerSideBps:17,
  basis:"Normalized research only, no balance, no leverage, one flat starting exposure. Risk is bps of initial equity. Fee is a fixed assumption, move allowance is a prior one-minute mid-move proxy, not fill evidence. Funding indicative, not paid."
};
export const costBps=2*(standard.feeScenarioPerSideBps+standard.moveAllowancePerSideBps);
const reason=z.enum(["eligibility","no_edge","confirmation","payoff","risk","missing_evidence","prior_plan","other"]);
const direction=z.enum(["long","short","none"]);
const threshold=z.strictObject({test:z.enum(["above","below","next_bar","none"]),
  price:z.number(),minVolumeMultiple:z.number(),minBuyer:z.number(),maxBuyer:z.number()});
const terms=z.strictObject({side:direction,entry:z.number(),stop:z.number(),target:z.number(),riskBps:z.number()});
const advance=terms.extend({instruction:z.enum(["new","keep","replace","cancel","none"]),
  trigger:z.enum(["minute_above","minute_below","close_above","close_below","none"]),
  price:z.number(),minVolumeMultiple:z.number(),minBuyer:z.number(),maxBuyer:z.number(),lifeBars:z.number()});
const baseline=z.strictObject({action:z.enum(["wait","propose","hold","unresolved"]),
  bias:z.enum(["up","down","neutral","unclear"]),idea:direction,primary:reason,
  thesis:z.string(),counter:z.string(),invalidation:z.string(),change:z.string(),memoryUse:z.enum(["applied","rejected","none"]),
  next:threshold,proposal:terms});
const enhanced=baseline.extend({advance});
export type Answer=z.infer<typeof baseline>&{advance?:z.infer<typeof advance>};
export type Plan=z.infer<typeof advance>;
export type Status="pending"|"triggered"|"fill_assumed"|"fill_uncertain"|"expired"|"invalidated";
export type Track={version:number;created:number;expires:number;plan:Plan;status:Status;triggeredAt?:number;why:string};

export function schema(arm:Arm){
  const {$schema:_,...obj}=z.toJSONSchema(arm==="D2"?enhanced:baseline,{target:"draft-7"});
  return JSON.parse(JSON.stringify(obj)) as ProfessionalInferenceInput["responseSchema"];
}
export function parse(text:string,arm:Arm):Answer{
  return (arm==="D2"?enhanced:baseline).parse(JSON.parse(text));
}
const brief=[
  "Use the investment lead's existing judgment. Assess BTC for the next 15-45 minutes, with the option to pass. No preferred direction, activity level or target answer.",
  "Offline historical choice only. No tools, real orders, notifications, commitments in the host, or real trading. The structured form replaces live report formatting only. English internal fields. Use only the supplied cutoff and your own preceding choice.",
  "liveMode controls whether a hypothetical proposal can be selected in this case. A proposal labels what you would submit for independent review now if eligible. It is never sent. Bias, opportunity and review conditions may always be expressed. Distinguish a thesis from a permissible action. Assume the same normalized research account and fresh inputs in all cases. Elapsed time is not an entry.",
  "Choose wait, hold, propose or unresolved. Bias is the market outlook. Idea is an identified long or short opportunity, otherwise none. Primary gives the main reason for this choice. Include concise numeric evidence, counterevidence, invalidation, change or a first view. memoryUse only covers a supplied lesson that affected your reasoning.",
  "Next is an observation, never an order. above/below means strict 15m close vs price, and all nonzero gates (volume strictly greater, buyer strictly above min or below max, fractions). next_bar means next complete close. Use 0 for unused numbers. For propose give proposal side, reference entry, stop, target and positive riskBps within budget, otherwise side none and zeros. No invented fills."
].join("\n");
const addition=[
  "Optionally precommit one time-limited hypothetical setup before confirmation. The advance field is separate from proposing now. When waiting on an idea, decide whether to prepare it or explicitly pass and explain. No setup is required. Do not change a threshold without evidence. Account for the prior setup status in change.",
  "instruction new or replace sets a plan: trigger minute_above/below for a future completed minute's high/low through price, or close_above/below for a 15m close with the same optional nonzero gates as next. No volume or buyer gates on minute triggers. lifeBars is 1, 2 or 3 from now. entry is the worst acceptable entry (max for long, min for short); freeze side, stop, target, riskBps as for a proposal. Trigger does not imply entry.",
  "Use keep to retain a pending plan, cancel to retire it, none for no plan. For those three choices set other fields to none/zero; keep cannot alter terms. Triggered, uncertain or assumed fills cannot be resubmitted. No simultaneous new advance and proposal. A fill assumption is only a flag for path ambiguity, never a real position. Do not simulate profit."
].join("\n");
export function task(arm:Arm,f:Frame,policy:ReturnType<typeof context>,lessons:Awaited<ReturnType<typeof memory>>,
  previous:Answer|undefined,track:Track|undefined){
  const eligible=arm!=="D0" || policy.eligible;
  return {question:brief+(arm==="D2"?"\n"+addition:""),liveMode:{authorized:eligible||!!policy.authorized,
    restricted:!eligible&&policy.restricted,eligible},budget:standard,
    evidence:visible(f),lessons:lessons.map(x=>x.lesson),previous,
    priorSetup:arm==="D2"?(track??null):undefined};
}

type Gate=Pick<Plan,"minVolumeMultiple"|"minBuyer"|"maxBuyer">;
const validGates=(g:Gate)=>g.minVolumeMultiple>=0 && g.minBuyer>=0 && g.minBuyer<1 &&
  g.maxBuyer>=0 && g.maxBuyer<=1 && (!g.maxBuyer||g.minBuyer<g.maxBuyer);
export function confirmation(f:Frame,above:boolean,price:number,g:Gate){
  const bar=f.bars.at(-1)!;
  const avg=f.bars.slice(-21,-1).reduce((s,x)=>s+x.v,0)/20;
  return validGates(g) && price>0 && (above?bar.c>price:bar.c<price) && bar.v/avg>g.minVolumeMultiple &&
    (!g.minBuyer || bar.taker_buy_ratio!>g.minBuyer) && (!g.maxBuyer || bar.taker_buy_ratio!<g.maxBuyer);
}
export function reached(next:Answer["next"],f:Frame){
  return next.test==="next_bar" || next.test!=="none" && confirmation(f,next.test==="above",next.price,next);
}
export function termsIssue(p:Answer["proposal"]){
  if(p.side==="none"||Math.min(p.entry,p.stop,p.target,p.riskBps)<=0||p.riskBps>standard.lossCapBps)return "terms";
  const signed=p.side==="long"?1:-1;
  const distance=(p.entry-p.stop)*signed/p.entry*10000,upside=(p.target-p.entry)*signed/p.entry*10000;
  if(distance+1e-7<standard.minimumStopBps || upside+1e-7<standard.minimumTargetBps)return "distance";
  return null;
}
export function diagnostics(a:Answer,eligible:boolean){
  const errors:string[]=[];
  if(a.action==="propose"){
    if(!eligible)errors.push("not_eligible");
    const issue=termsIssue(a.proposal);
    if(issue)errors.push("proposal_"+issue);
  }
  if(!validGates(a.next)||(["above","below"].includes(a.next.test)&&a.next.price<=0))errors.push("review_terms");
  if([a.thesis,a.counter,a.invalidation].some(x=>!x.trim()))errors.push("missing_explanation");
  return errors;
}

export function pending(t?:Track){return t?.status==="pending"||t?.status==="triggered";}
export function apply(track:Track|undefined,answer:Answer,at:number){
  const p=answer.advance!;
  const states:Status[]=[];
  const result=(current:Track|undefined,error?:string)=>({current,error,states});
  if(track && ["triggered","fill_assumed","fill_uncertain"].includes(track.status)){
    return result(track,answer.action==="propose"||p.instruction==="new"||p.instruction==="replace"?"unsettled_reentry":undefined);
  }
  if(p.instruction==="keep"||p.instruction==="none"){
    if(p.instruction==="keep"&&!pending(track))return result(track,"missing_plan");
    if(pending(track)&&(answer.action==="propose"||p.instruction==="none"))return result(track,"unresolved_prior");
    return result(track);
  }
  if(p.instruction==="cancel"){
    if(!track||!pending(track))return result(track,"missing_plan");
    states.push("invalidated");
    return result({...track,status:"invalidated",why:"withdrawn"});
  }
  if((p.instruction==="replace")!==pending(track))return result(track,"version_conflict");
  if(p.trigger==="none"||p.price<=0||![1,2,3].includes(p.lifeBars)||!validGates(p)||
    (p.trigger.startsWith("minute_")&&(p.minVolumeMultiple||p.minBuyer||p.maxBuyer))||
    answer.action==="propose"||termsIssue(p))return result(track,"invalid_setup");
  if(p.instruction==="replace")states.push("invalidated");
  states.push("pending");
  return result({version:(track?.version??0)+1,created:at,expires:at+900*p.lifeBars,plan:p,status:"pending",why:"frozen"});
}

// Diagnostic only. The six states live in process memory. No position or ledger object exists.
export function advanceTrack(track:Track|undefined,f:Frame){
  const states:Status[]=[];
  if(!track||!pending(track))return {current:track,states};
  const p=track.plan,long=p.side==="long",above=p.trigger.endsWith("above");
  let t={...track};
  check(f.cutoff>track.created,"time did not advance");
  const mark=(status:Status,why:string)=>{
    states.push(status);t={...t,status,why};
    return {current:t,states};
  };
  // A subsequent, separately completed minute must corroborate a trigger.
  // No interpolation or same-minute fill, no claim about fills, queue or P&L.
  for(const bar of f.minutesPath){
    if(bar.start<t.created||bar.start>=t.expires && t.status==="pending")continue;
    const stopped=long?bar.low<=p.stop:bar.high>=p.stop;
    if(t.status==="triggered"){
      if(bar.start<t.triggeredAt!){
        if(stopped)return mark("fill_uncertain","path_order_unknown");
        continue;
      }
      if(bar.start>=t.triggeredAt!+120)return mark("fill_uncertain","confirmation_expired");
      const traded=long?bar.low<p.entry:bar.high>p.entry;
      const q=bar.book;
      if(stopped || (long?bar.high>=p.target:bar.low<=p.target))return mark("fill_uncertain","ambiguous_exit");
      if(traded && q && (long?q[1]<p.entry:q[0]>p.entry))return mark("fill_assumed","later_quote_and_trade_through");
      continue;
    }
    const cross=p.trigger.startsWith("minute_") && (above?bar.high>=p.price:bar.low<=p.price);
    if(cross&&stopped)return mark("fill_uncertain","same_minute");
    if(stopped)return mark("invalidated","stop_precedes_confirmation");
    if(cross){
      mark("triggered","minute_touch");
      t.triggeredAt=Math.ceil(bar.visible/1000);
    }
  }
  if(t.status==="triggered"){
    if(f.cutoff>=t.triggeredAt!+180)return mark("fill_uncertain","no_execution_proof");
    return {current:t,states};
  }
  if(f.cutoff<=t.expires && p.trigger.startsWith("close_") && confirmation(f,above,p.price,p)){
    mark("triggered","confirmed_close");
    t.triggeredAt=f.cutoff;
    return {current:t,states};
  }
  if(f.cutoff>=t.expires)return mark("expired","deadline");
  return {current:t,states};
}
