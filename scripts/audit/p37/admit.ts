/** Reuse a verified historical trade and a fresh same-clock observation to test the boundary.
 * This is neither a complete training day nor an independent result. */
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {readdirSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {auditSource} from "../../../server/agency/audit-source.ts";
import {judgmentTools,packetSnapshot} from "../../../server/agency/packet.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";
import {instructions,investmentGuide,modelAction,type Job} from "../../../server/agency/reasoning.ts";
import {lessonText,reviewProof} from "../../../server/agency/training-experience.ts";
import {ensure,hash,local,read,repo,root as old,sha,store,type Setup} from "../p36/site.ts";
import {lock} from "../p36/receipt.ts";
import {access,allowedTools,directory,dialogue,emptySpend,intro,makeRequest,reviewGuide,root,setup,start} from "./entry.ts";
import {data,lead,publish,retrieval,type LessonReceipt} from "./memory.ts";

const name="admission-1";
const run=hash([name,sha(join(root,"registration.json"))]);
const budget={calls:22,tokens:420000,timeoutMs:180000,output:3500};
const observedAt=start+17*3600,cutoff=start+86400;
const observation={guide:intro+`
Evaluate the visible market and any applicable experience independently. Use your tools as needed. This capability check is observation only. No proposal, target, monitoring change or instruction. End with {"kind":"report","action":"wait" or "unresolved","thesis":"current evidence and expected tradeoff","claim":"Chinese summary","counter":"contrary evidence","change":"what would change your mind","invalidation":"what invalidates the view","uses":[{"ref":"market","use":"adopt","reason":"basis"}],"next":{"kind":"scan","reason":"what to review"}}. For a relevant memory, use its returned ref in uses and explain adoption or rejection. No invented references.`,
  packet:{stage:"observation",triggeredBy:"regular scan"}};
function published(file:string){
  const raw=execFileSync("git",["show","origin/main:scripts/audit/p36/"+file],{cwd:repo});
  ensure(hash(raw)===sha(join(old,file)),"Historical evidence drift");
  return JSON.parse(raw.toString());
}
function original(s:Setup){
  const result=published("formation-2-result.json"),check=published("formation-2-check.json");
  const plan=published("formation-2.json").plan;
  ensure(plan.policyVersion===s.frame.version && plan.route.identity===s.site.route.identity &&
    result.index===1 && !result.holdoutAuthorized && !check.holdoutAuthorized &&
    check.result===sha(join(old,"formation-2-result.json")) && check.base.fills===1,"Unverified historical path");
  const req=read(join(local,"formation-2/review-0.request"));
  ensure(req.hash===hash(req.body) && req.lock===plan.lock &&
    result.attempts.some((a:{request:string})=>a.request===req.hash),"Historical request changed");
  const {record}=JSON.parse(req.body.messages[1].content);
  ensure(record.cutoff===start+20*3600 && record.decisions.length===result.trading.trace.length &&
    record.events.length===check.base.events.length && record.events.every((e:{type:string;at:number},i:number)=>
      e.type===check.base.events[i].type && e.at===check.base.events[i].at && e.at<=record.cutoff),"Invalid review cutoff");
  const decisions=record.decisions.map((row:{at:string;action:string},i:number)=>{
    const t=result.trading.trace[i];
    ensure(row.action===t.action && Date.parse(row.at)/1000===start+16*3600+t.n*60 &&
      result.attempts.some((a:{receipt:string;request:string})=>a.request===t.request && a.receipt===t.receipt),
      "Original decision drift");
    return {ref:"d"+(i+1),...row};
  });
  return {trace:result.trading.trace,packet:{stage:"closed_review",record:{
    scope:"One verified earlier practice episode only. All monetary values are virtual. Do not assume a full day.",
    decisions,events:record.events,cutoff:record.cutoff,netPct:check.base.netPct,feePct:check.base.feePct}}};
}
function ordinary(s:Setup){
  const dir=join(data,"mandates"),files=readdirSync(dir).filter(f=>f.endsWith(".sqlite"));
  const sources=files.map(f=>auditSource(join(dir,f))).filter(source=>source.mandate.domain==="investment");
  ensure(sources.length===1,"Unbound investment mandate");
  const [source]=sources,m=source.mandate;
  ensure(m.status==="paused" && m.revisions.at(-1)?.profile.agent===lead,"Investment not paused");
  for(const r of m.receipts.slice().reverse()){
    if(r.kind!=="model" || r.trigger!=="scan" || !r.input || !r.result || r.recallSuppressed || r.status!=="received")continue;
    const raw=source.original<{messages:Turn[];tools:typeof allowedTools;model:string}>(r.input);
    const reply=source.original<{text?:string}>(r.result);
    if(!raw.messages || !reply.text || !raw.tools)continue;
    const packet=packetSnapshot(raw.messages);
    if(packet.domain!=="investment" || packet.identity?.botId!==lead ||
       packet.identity?.version!==s.site.identity.version || !packet.memory)continue;
    const current=judgmentTools({canReadMemory:true,news:false,cli:false,collaborators:false,remember:false,skills:false});
    ensure(allowedTools.every(t=>raw.tools.some(x=>x.name===t.name) && current.some(x=>same(x,t))),"Tool contract drift");
    const p=makeRequest(s,observation,budget);
    const normal=makeRequest(s,{guide:instructions+investmentGuide,packet:observation.packet},budget);
    ensure(same(normal.body.messages.slice(1),p.body.messages.slice(1)) && same(p.body.tools,normal.body.tools)
      && normal.body.model===p.body.model,"Envelope mismatch");
    return {originalRequest:r.input,originalResponse:r.result,originalTools:hash(raw.tools),
      originalModelMatches:raw.model===p.body.model,projected:hash(normal.body),observation:hash(p.body),
      roleAndIdentityMatch:true,contracts:allowedTools.map(t=>t.name)};
  }
  throw Error("Missing original scan");
}

function point(s:Setup,round:number){
  return {day:start,asOf:s.frame.market.asOf,round,policy:s.frame.version,run};
}
function validate(text:string,stage:"review"|"observe",known:string[]){
  const action=modelAction({text},"investment");
  ensure(action.kind==="report" && ["wait","unresolved"].includes(action.action) &&
    !action.targets.length && !action.monitors.length && !action.topics.length && !action.changes.length &&
    !action.notify && !action.ownerCorrection && !action.paperExperiment && !action.retireSkills &&
    action.thesis && action.counter && action.change && action.invalidation && /[\u3400-\u9fff]/.test(action.claim) &&
    action.uses.some(u=>stage==="review"?u.ref==="record" || /^d[1-9]\d*$/.test(u.ref):u.ref==="market") &&
    action.uses.every(u=>known.includes(u.ref) && u.reason.trim()) &&
    (stage==="review"?action.next.kind==="none":action.next.kind==="scan" && !action.experience),"Invalid observation or review");
  return action;
}
async function main(){
  const first=setup(access({kind:"frame",now:observedAt})),end=setup(access({kind:"frame",now:cutoff}));
  ensure(lock(first)===lock(end),"Binding drift");
  const normal=ordinary(first),record=original(end);
  const review={guide:reviewGuide,packet:record.packet};
  const plan={name,row:"P3.7-01",purpose:"Boundary check only. No full-day coverage or independent score.",
    run,lock:lock(first),policy:first.frame.version,route:first.site.route,observedAt,cutoff,budget,
    ordinary:normal,proofs:[first.frame.proof,end.frame.proof],review:hash(makeRequest(end,review,budget).body),
    handling:"Same initial observation twice. No order, forced answer, replacement or unknown resubmission. One confirmed provisional private revision only if warranted by the sealed record.",
    files:Object.fromEntries(["admit.ts","entry.ts","memory.ts","access.py","registration.json",
      "../../../server/agency/training-experience.ts","../../../server/agent-experience.ts"].map(f=>[f,sha(join(root,f))]))};
  const file=join(root,name+".json");
  if(process.argv[2]==="--register"){
    store(file,plan);
    console.log("Registered",plan.row,hash(plan),normal.contracts);return;
  }
  // The first closed review cited specific original decisions instead of the parent record.
  // Permit those existing refs, pin the amendment and keep every prior wire request unchanged.
  const initial=read(file),amendment=join(root,"admission-1-refs.json");
  ensure(same(initial,JSON.parse(JSON.stringify({...plan,files:{...plan.files,"admit.ts":initial.files["admit.ts"]}}))) &&
    initial.files["admit.ts"]==="361fe2b445afd79ac8246df6932a50600fbe1429edbe0cdfadb900fe9d65f37d","Registration drift");
  const refsPlan={registration:sha(file),current:"9b85e7f93a5fb3a6e09fa42fb48646b017502696d267edc395bff6ecf30c9c74",
    rule:"Accept actual decision refs within record. No other references, input, answer or budget changes.",
    sealed:["before","review"].map(label=>{
      const dir=directory(name+"-"+label);
      return readdirSync(dir).filter(f=>f.endsWith(".summary")).sort().map(f=>sha(join(dir,f)));
    })};
  if(process.argv[2]==="--amend"){store(amendment,refsPlan);return;}
  ensure(process.argv[2]==="--run" && same(read(amendment),refsPlan),"Amendment drift");
  const spent=emptySpend();
  function session(s:Setup,label:string,round:number,prior:LessonReceipt[]=[]){
    const now=s.frame.market.asOf;
    return dialogue(s,point(s,round),prior,{
      guard:()=>ensure(lock(setup({...access({kind:"guard"}),market:s.frame.market}))===plan.lock,"Account or mandate changed"),
      market:(job:Job)=>access({kind:"tool",now,job})},directory(name+"-"+label),budget,spent);
  }
  const firstResult=await session(first,"before",1).run(observation);
  const before=validate(firstResult.text,"observe",["market"]);
  ensure(!Object.keys(firstResult.consulted).length,"Prior exposure");
  console.log("Original observation sealed",spent.calls,firstResult.toolsUsed);
  const reviewer=session(end,"review",1);
  const report=await reviewer.run(review);
  const refs=record.packet.record.decisions.map((r:{ref:string})=>r.ref);
  const closed=validate(report.text,"review",["record","market",...refs]);
  console.log("Review sealed",spent.calls,report.toolsUsed,!!closed.experience);
  const e=closed.experience;
  ensure(e && e.refs.length && e.refs.every(r=>refs.includes(r)),"No traceable lesson");
  const {before:prior,after,boundary,invalidIf}=e;
  const lesson={before:prior,after,boundary,invalidIf};
  const index=refs.indexOf(e.refs[0]),decision=record.packet.record.decisions[index];
  const proof=reviewProof.parse({...pointWithoutAsOf(point(end,1)),bot:lead,decision:Date.parse(decision.at)/1000,cutoff,
    at:report.summary.received,request:report.summary.request,response:report.summary.response,
    original:record.trace[index].receipt,version:hash(lessonText(lesson))});
  await reviewer.guard();
  // Both failures were terminal with no outcome or effects. Reopen exactly
  // the corrected attempt, which retains the same review and effective decision.
  const failures=["review","recovery"].map(label=>{
    const dir=directory(name+"-"+label);
    const prior=read(join(dir,"lesson.claim")),failed=read(join(dir,"retry-lesson-result.json"));
    ensure(prior.version===proof.version && same(failed,read(join(dir,"retry-lesson.json"))) &&
      failed.origin==="ownership_record_not_private" && failed.state==="failed" && failed.effects===0 &&
      !failed.outcome && failed.operation==="remember","Unresolved write");
    return {prior,failed};
  });
  const fixed=directory(name+"-repaired");
  const recovery=read(join(fixed,"recovery.json"));
  ensure(same({...recovery,at:undefined},{...failures[1],at:undefined}) && recovery.at>=proof.at &&
    read(join(fixed,"lesson.json")).version===proof.version,"Incorrect recovery");
  const receipt=await publish({...proof,at:recovery.at},lesson,fixed);
  console.log("Private revision confirmed",receipt.version.slice(0,12));
  const query="trade evidence price flow entry exit risk training";
  const originalQuery=retrieval(point(first,1),[receipt],Date.now());
  const freshQuery=retrieval(point(first,2),[receipt],Date.now());
  const found=await freshQuery.search(query);
  ensure(!(await originalQuery.search(query)).length && found.length===1 && found[0].text===lessonText(lesson)
    && (await originalQuery.open(found[0].ref)).status==="unavailable" &&
    (await freshQuery.open(found[0].ref)).text===found[0].text,"Incorrect memory scope");
  const repeated=await session(first,"after",2,[receipt]).run(observation);
  const replay=validate(repeated.text,"observe",["market",...Object.keys(repeated.consulted)]);
  ensure(firstResult.steps[0].request===repeated.steps[0].request &&
    same(setup(access({kind:"frame",now:observedAt})).frame,first.frame) &&
    same(setup(access({kind:"frame",now:cutoff})).frame,end.frame),"Clock or original drift");
  const outputs=[firstResult,report,repeated];
  const evidence={row:plan.row,registration:sha(file),policy:plan.policy,steps:outputs.map(r=>r.steps),
    tools:outputs.map(r=>r.toolsUsed),before:before.action,after:replay.action,
    revision:receipt.version,source:proof.original,receipt:hash(receipt),consulted:repeated.consulted,
    usage:replay.uses.filter(u=>u.ref in repeated.consulted).map(u=>u.use),
    originalMemoryVisible:false,scopedReadBack:true,unchanged:true,spent,
    recovered:failures.map(f=>f.failed),amendment:sha(amendment),verifier:plan.files["admit.ts"]};
  store(join(root,name+"-result.json"),evidence);
  console.log("Verified",spent,evidence.tools,evidence.usage);
}
function pointWithoutAsOf(p:ReturnType<typeof point>){
  return {day:p.day,round:p.round,run:p.run,policy:p.policy};
}
main().catch(error=>{console.error((error instanceof Error?error.message:"Failure").slice(0,140));process.exitCode=1;});
