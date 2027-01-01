/** Independent lead sessions. A precommitted reference cannot advance either clock. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,privateFolder,store} from "./site.ts";
import {lock,type Budget} from "./receipt.ts";
import {comparisonGuide} from "./paired_review.ts";
import {type Step,tradeInput,reviewInput,memoryGuide} from "./trade_memory.ts";
import {answer,referenceGuide,finalGuide} from "./paired_decision.ts";
import {checkOpen,type Arm} from "./prospective.ts";
import {type Lesson} from "./learning_protocol.ts";
import {dialogue,host,type Host,type Question} from "./extension_host.ts";

export const syntax="\nFor plan.trigger only you may also use {\"all\":[condition,condition,...]}. Each distinct condition has exactly field, op and value as above. In this list gt and lt are strict, gte and lte inclusive. All conditions must hold on ONE completed minute. A trigger never implies a fill. next still accepts at with at most one condition. Never infer fees, a fill or a position from an alert.";
const attribution="\nWhen an amendment is present, evaluate it against the specific reference and current evidence. It may change only its named field. Preserve all unrelated fields for that comparison. Do not change the reference to create an application. State the observable context and contrary evidence. A mandatory correction must be identified as such, not credited as learning.";
export const compareNote="\nStage development_validation_review. Only evaluate the newly proposed entry trigger. Consider each comparison, whether the context was observable, the actual trigger, fills, misses and net cost. A nonfill has no realized gain. Do not assign hypothetical profit to an unsigned choice. Compare alternative entry conditions with unchanged terms and no subsequent discretion, separate from actual management. The original action was committed before seeing the amendment. Include all contrary evidence. The nominated sourceDecision must be the first valid linked change in the revised path. Never retain an untested or unsupported revision.";

export const guides={reference:referenceGuide+memoryGuide+syntax,
  final:finalGuide+memoryGuide+syntax+attribution,review:comparisonGuide+memoryGuide+syntax+compareNote};
export function pairedQuestion(s:Parameters<typeof tradeInput>[0],p:Parameters<typeof tradeInput>[1],
  phase:Exclude<Parameters<typeof tradeInput>[2],{kind:"formation"}>):Question{
  const q=tradeInput(s,p,phase);
  return {...q,guide:q.guide+syntax+(phase.kind==="final"?attribution:"")};
}
export function comparison(s:Parameters<typeof reviewInput>[0],phase:Extract<Parameters<typeof reviewInput>[1],
  {kind:"comparison"}>):Question{
  const q=reviewInput(s,phase);
  return {...q,guide:q.guide+syntax+compareNote};
}
export async function first(h:Host){
  const initial=await h.point([]);
  ensure(initial.s && initial.s.n===60 && initial.p.id && !initial.p.summary.active &&
    initial.p.replay.closedTrades.length===0 && initial.p.replay.previous.length===0,"Invalid initial state");
  return {s:initial.s,p:initial.p};
}

export async function arm(name:string,index:number,which:Arm,budget:Budget,expected:string,signal:AbortSignal,
  lesson?:Lesson){
  ensure((which==="v2")===!!lesson,"Wrong revision arm");
  const h=host(index);
  try{
    const start=await first(h);
    ensure(lock(start.s)===expected,"Changed initial state");
    const folder=name+"-"+which;
    const refs=dialogue(h,folder+"-ref",start.s,budget,signal);
    const finals=dialogue(h,folder,start.s,budget,signal);
    let {s,p}=start;
    const trace:object[]=[],chain:Step[]=[];
    let fix:string|undefined;
    while(p.id){
      checkOpen(signal);
      const ref=await refs.ask(s,pairedQuestion(s,p,{kind:"reference"}));
      const reference=answer(ref.text);
      let correction:object|undefined;
      for(;;){
        const question=pairedQuestion(s,p,{kind:"final",reference,amendment:lesson,correction});
        const {text,summary}=await finals.ask(s,question);
        const step={id:p.id,at:p.summary.at,receipt:summary.receipt,text};
        const next=await h.point([...chain,step]);
        if(!next.s){
          ensure(!fix && next.error,"Another rejected decision");
          fix=summary.receipt;
          correction={error:next.error,rejected:text,instruction:"Correct the rejected object at this cutoff. No change was applied."};
          continue;
        }
        ensure(next.p.summary.decisions===chain.length+1 && lock(next.s)===expected,"Missing decision");
        const action=next.p.replay.previous.at(-1).action;
        trace.push({n:p.n,event:p.replay.event,action,reference:ref.summary.receipt,request:summary.request,
          receipt:step.receipt,proof:next.p.summary.proof});
        chain.push(step);
        console.log(which,p.n,action,refs.spent.calls,finals.spent.calls);
        s=next.s;
        p=next.p;
        break;
      }
    }
    checkOpen(signal);
    const stable=await h.point(chain);
    ensure(!p.summary.active && stable.s && same(stable.p,p),"Unsettled or changed path");
    const end=await h.point(chain,"review"),record=end.p;
    ensure(end.s && end.s.n===240 && lock(end.s)===expected && record.cutoff===end.s.frame.end &&
      record.proof===p.summary.proof && same(record.closedTrades,p.replay.closedTrades),"Invalid closing record");
    await h.recheck(start.s);
    const evidence={trading:{trace,fix,proof:p.summary.proof,reviewDigest:hash(record)},
      ...finals.evidence(),references:refs.evidence()};
    store(join(privateFolder(folder),"sealed.json"),evidence);
    return {evidence,record};
  }finally{await h.finish();}
}
