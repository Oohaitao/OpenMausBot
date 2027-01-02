/** The only path to a personal revision. Both the trade path and the review are immutable first. */
import {existsSync} from "node:fs";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {modelAction} from "../../../server/agency/reasoning.ts";
import {lessonText,reviewProof,trainingLesson,trainingProof,revisesMethod} from "../../../server/agency/training-experience.ts";
import {ensure,hash,read,sha,store} from "../p36/site.ts";
import {lock,type Budget} from "../p36/receipt.ts";
import {dialogue,directory,emptySpend,reviewGuide,root,setup} from "./entry.ts";
import {type Clock,type Scope} from "./clock.ts";
import {audit,verifyTurn} from "./check-receipts.ts";
import {data,lead,publish,readExperience,type LessonReceipt} from "./memory.ts";
import {prefix} from "./practice.ts";
import {reviewRecord,type DayBook} from "./day-record.ts";

export const dailyReview=reviewGuide+`
Report only on this sealed session, flag gaps, uncertainty, carry and adverse outcomes. Identify your own errors or justified restraint, including the difference between changing a decision and improving the result. If contrast is present, its common entries are [time, your ref, changed fields, earlier action, earlier side, path already different]. Separate consequences of a changed path from evidence that a method affected your decision. Review how you used or rejected any applicable principle and whether it survives contrary evidence. Look up relevant methods at your discretion. Evidence refs must be current d-numbers such as d1, not ranges or previous-round refs. Use record, market, current decision refs or returned method refs in uses. If fresh evidence refutes an earlier method you may replace it by adding experience.supersedes with a method ref retrieved in this review and rejecting that same ref in uses with an explanation. A replacement must give an independently intelligible revised boundary or withdrawal principle. Do not restate an unchanged lesson just to make an entry. Keep each internal narrative field concise. No sample-specific detail in the four portable fields.`;
export type ReviewPlan=Scope & {reviewBudget:Budget};
const english=(s:unknown)=>typeof s==="string" && /[a-z]/i.test(s) && !/[\u3400-\u9fff]/.test(s);
export function parseReview(text:string,book:DayBook,consulted:Record<string,string>,prior:LessonReceipt[]){
  const raw=JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g,""));
  ensure(raw && Object.keys(raw).every(k=>["kind","action","claim","thesis","counter","change","invalidation",
    "uses","next","experience"].includes(k)),"UNEXPECTED_REVIEW_FIELDS");
  const r=modelAction({text},"investment");
  const refs=new Set(book.rows.map(row=>row.ref));
  ensure(r.kind==="report" && r.action==="wait" && /[\u3400-\u9fff]/.test(r.claim) &&
    [r.thesis,r.counter,r.change,r.invalidation,r.next.reason].every(english) && r.next.kind==="none" &&
    r.uses.length && r.uses.some(u=>u.ref==="record" || refs.has(u.ref)) &&
    r.uses.every(u=>english(u.reason) && (refs.has(u.ref) || ["market","record"].includes(u.ref) ||
      Object.hasOwn(consulted,u.ref))),"INVALID_REVIEW_OR_CITATION");
  const exp=r.experience;
  if(!exp)return {report:r,projection:null};
  ensure(exp.refs.length && exp.refs.every(ref=>refs.has(ref)) && Object.keys(raw.experience).every(k=>
    ["before","after","boundary","invalidIf","refs","supersedes"].includes(k)),"UNKNOWN_DECISION_OR_FIELD");
  const {before,after,boundary,invalidIf}=exp;
  const lesson=trainingLesson.safeParse({before,after,boundary,invalidIf});
  ensure(lesson.success,"NON_PORTABLE_METHOD");
  const method=lesson.data;
  const version=hash(lessonText(method));
  ensure(!/\b(?:yesterday|last night|tonight|dollars?|ticker|monday|provider|coinbase|this session|this trade|this day|last trade|took profit|we entered|i exited|i sold|i bought|i shorted)\b/i.test(lessonText(method)),
    "CASE_DETAIL_IN_METHOD");
  const replaced=exp.supersedes && prior.find(v=>v.version===consulted[exp.supersedes!] &&
    "method-"+hash(v.ref).slice(0,12)===exp.supersedes);
  if(exp.supersedes)ensure(replaced && replaced.version!==version &&
    r.uses.some(u=>u.ref===exp.supersedes && u.use==="reject"),"REPLACEMENT_REQUIRES_RETRIEVED_COUNTEREXAMPLE");
  const original=book.rows.find(row=>row.ref===exp.refs[0])!;
  return {report:r,projection:{method,version,original:original.receipt,decision:original.at,
    supersedes:replaced?{source:replaced.source,version:replaced.version}:undefined}};
}

// Keep the ordinary report schema. Never coerce a trading use into a report use.
export function formatFeedback(error:unknown){
  return error instanceof Error && /^uses\.\d+\.use Invalid option/.test(error.message)
    ? {format:"Each report uses[].use must be exactly adopt, reject or cite. Adjust is not a report value. Preserve the evidence and judgments. Correct the invalid fields only."}
    : {};
}

export async function review(h:Clock,plan:ReviewPlan,book:DayBook,prior:LessonReceipt[],first?:DayBook){
  const {day,round}=book.proof,cutoff=day+86400;
  const name=prefix(day,round),folder=directory(name);
  const frame=await h.review(day),s=setup(frame);
  const point={day,round,asOf:cutoff,run:plan.run,policy:plan.policy};
  ensure(lock(s)===plan.lock && frame.market.asOf===cutoff && book.proof.prior===hash(prior) &&
    book.proof.run===plan.run && same(read(join(folder,"sealed.json")),book.proof),"Unverified review basis");
  async function guard(){
    ensure(lock(setup(await h.binding()))===plan.lock && same(read(join(folder,"sealed.json")),book.proof),
      "Review basis changed");
  }
  const record=reviewRecord(book,first),spent=emptySpend();
  const trace=audit();
  let correction:object|undefined;
  const fix=read(join(root,"daily-1-report-format.json"));
  const recovery=fix.proof===hash(book.proof);
  if(recovery)ensure(fix.rejections.length===4 && fix.rejections.every((v:string,i:number)=>
    sha(join(directory(name+"-review-"+i),"rejection.json"))===v),"Unconfirmed rejection history");
  for(let k=0;k<(recovery?6:4);k++){
    const path=directory(name+"-review-"+k);
    const query={guide:dailyReview,packet:{stage:"closed_review",record,...correction && {correction}}};
    const get=(job:object)=>h.reviewTool(day,job);
    const session=dialogue(s,point,prior,{guard,market:get},path,plan.reviewBudget,spent);
    const r=await session.run(query);
    const checked=await verifyTurn(path,s,query,plan.reviewBudget,point,prior,get,trace);
    ensure(checked.data.text===r.text && r.summary.response===checked.data.receipt &&
      same(checked.data.consulted,r.consulted) && same(spent,trace.spent),"Unverified close review");
    let parsed;
    try{parsed=parseReview(r.text,book,r.consulted,prior);}
    catch(error){
      const reason=error instanceof Error && /^[A-Z_]+$/.test(error.message)?error.message:"REVIEW_SCHEMA";
      correction={reason,rejected:r.text,effect:"Nothing written. Repair only the malformed fields or omit an unsupported lesson."};
      store(join(path,"rejection.json"),correction);
      // Prior wire inputs must match byte for byte. The first new request explains the invalid field.
      if(!recovery || k>=3)correction={...correction,...formatFeedback(error)};
      continue;
    }
    const {report,projection}=parsed;
    const summary={day,round,run:plan.run,record:hash(record),proof:hash(book.proof),request:r.summary.request,
      response:r.summary.response,received:r.summary.received,spent,consulted:r.consulted,attempt:k,report,projection};
    store(join(folder,"review.json"),summary);
    await session.guard();
    ensure(same(frame,await h.review(day)),"Review cutoff changed");
    let lesson:LessonReceipt|null=null;
    if(projection && !prior.some(receipt=>receipt.version===projection.version)){
      const p=reviewProof.parse({bot:lead,day,round,cutoff,at:r.summary.received,run:plan.run,policy:plan.policy,
        request:r.summary.request,response:r.summary.response,original:projection.original,decision:projection.decision,
        version:projection.version,...projection.supersedes && {supersedes:projection.supersedes}});
      if(p.supersedes){
        const old=prior.find(receipt=>receipt.source===p.supersedes!.source)!;
        const prev=trainingProof(data,old.source);
        ensure(prev && revisesMethod(prev,old.source,p,old.confirmedAt),"Revision not permitted");
      }
      lesson=await publish(p,projection.method,folder);
      ensure(lesson.confirmedAt>=p.at && same(trainingProof(data,lesson.source),p),"Unverified private proof");
      const check=readExperience();
      const original=await check.read(lead,2000,{refs:[lesson.ref]});
      ensure(original.items.length===1 && original.items[0].text===lessonText(projection.method) &&
        original.items[0].source===lesson.source && original.items[0].version===lesson.version &&
        original.items[0].confirmedAt===lesson.confirmedAt,"Private read back failed");
      if(p.supersedes){
        const previous=prior.find(receipt=>receipt.source===p.supersedes!.source)!;
        ensure(!check.visible(lead,previous.ref),"Retired method remained active");
      }
    }
    const completed={proof:hash(book.proof),review:hash(JSON.parse(JSON.stringify(summary))),lesson,
      prior:hash(prior),withdrawn:lesson && projection?.supersedes?.source || null,
      reason:lesson?"confirmed":projection?"duplicate_method":"no_new_method"};
    ensure(!existsSync(join(folder,"lesson.claim")) || lesson,"Outstanding lesson receipt");
    await guard();
    store(join(folder,"closed.json"),completed);
    return completed;
  }
  throw Error("Review not valid after schema corrections");
}
