/** Follow a rejected idea into later windows without reactivating retired executable versions. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {z} from "zod";
import {ensure,hash,prepare,privateFolder,read,replayRules,root,setup,sha,store,type Setup} from "./site.ts";
import {invoke,lock,recheck} from "./receipt.ts";
import {closedData,tools,type Data} from "./research_tools.ts";
import {withdrawal,retireAll,verifyWithdrawal} from "./research_retire.ts";
import {pairedDefinition,pairedFields,pairedProgram} from "../../../server/agency/paired-research.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";

const name="transfer-1",path=join(root,name+".json");
const budget={calls:26,tokens:440000,output:4500,timeoutMs:180000};
const {lib,refs,instruction,proof:retired}=withdrawal();
ensure(same(retired,read(join(root,"research-retirement.json"))),"Withdrawal changed");
const first=setup(4,60),initial=closedData(first);
const ordinary=tools.filter(t=>t.name==="skill"),create=tools.filter(t=>t.name==="program");
const fields={inputMode:"single",intervalMode:"fixed",minimumBars:60,requiredFields:pairedFields};
const guide=replayRules+`
Closed-minute research only. No portfolio, targets, orders or execution. Use the given tool once before deciding. All current evidence comes from one independent 4-hour window, with 60 minutes warmup. No access to other answers, other domains or other market data. Use English throughout except claim. No external memory. Do not describe a signal study as actual account returns. An event uses the open following a completed minute through the open horizon minutes later, no overlap, fees 5 and adverse slippage 4 basis points per side. Absent observations are not zero returns. If both sides qualify, abstain. The tool exposes all counts and the last 32 completed examples. A higher-timeframe summary is not the minute dataset. Return one JSON object with action, reason, counter, invalidIf and claim plus any specified fields.`;
const opening=guide+`
An earlier hypothesis and its revision are both permanently retired for this replay. The only carried item is the negative research lesson you wrote. Do not revive or tune either definition. Decide independently if that lesson has a separately falsifiable implication for your general decision process. Design ONE new measurement of your choosing on the paired price and taker data, with a scope and a hypothesis that could be falsified on the next non-overlapping development window. Choose your own variables, criteria, horizon, directions and thresholds. Test a claim about decision quality, not a requirement to enter. No positive conclusion is required.
Use program once: English falsifiable question, code (literal "paired/1 " followed by a JSON object as in the tool documentation), saveAs={name,version,applies,inputs}. Use ASCII identifiers and the exact methodInputs for inputs, English applicability, distinct name. Lookbacks must fit the first 60 bars, horizon from 1 to 59. No Python or other source.
Then action="test" or "decline". For test give these additional concise English fields: hypothesis, instruction (a portable amendment for future investment decisions, actionable without tool names, private state, sample values or dates), applies, test (state explicit measurable criteria for acceptance, insufficiency and rejection on the next 240-minute window; choose now). This schedules separate same-cutoff observation decisions, review of your diagnostic at this close, and validation at the next window close. No subsequent changes or replacements. Declining ends research.`;
const decision=guide+`
Run the listed skill with its name, version and an English question. No refs or other source. Using the evidence at this cutoff choose action="monitor" (watch the next qualifying closed-minute signal of this method until window end), "observe" (only reassess at window end) or "pass" (abandon this idea). You may use any of these when supported. No additional fields. Do not infer an obligation to act from a tool or from the presence of an instruction.`;
const assessment=guide+`
This is the scheduled review of your frozen research question. Invoke the named skill once with an English question on this complete window, no refs or other source. Compare the evidence against your original test, accounting for both errors and absence of observations. Give action="continue" at the first review to keep the fixed test until its scheduled validation, or "retire" to end now. At final review return "retain" only if your preset criteria are met and you endorse the unchanged decision amendment as a candidate for a separate blind test, otherwise "retire". Keep the two abandoned hypotheses retired. Never claim profitability. No additional fields.`;
const base={reason:z.string(),counter:z.string(),invalidIf:z.string(),claim:z.string().regex(/[\u3400-\u9fff]/)};
const idea=z.strictObject({...base,action:z.literal("test"),hypothesis:z.string(),instruction:z.string(),applies:z.string(),test:z.string()});
const schemas={open:z.union([idea,z.strictObject({...base,action:z.literal("decline")})]),
  decide:z.strictObject({...base,action:z.enum(["monitor","observe","pass"])}),
  review:z.strictObject({...base,action:z.enum(["continue","retire"])}),
  validate:z.strictObject({...base,action:z.enum(["retain","retire"])})};
type Stage=keyof typeof schemas;
const init={lesson:instruction,methodInputs:fields};
const files=["transfer.ts","research-retirement.json","research_retire.ts","research_protocol.ts","research_tools.ts",
  "site.ts","frame.py","research_data.py","receipt.ts","transfer_check.py","research_check.py","research-1.json",
  "../../../server/agency/paired-research.ts","../../../server/agency/program-evidence.ts","../../../server/agency/packet.ts",
  "../../../server/agency/reasoning.ts","../../../server/agency/research-jobs.ts","../../../server/agency/research-scope.ts"];
const plan={name,row:"P3.6-09",route:first.site.route,lock:lock(first),policyVersion:first.frame.version,
  windows:read(join(root,"calendar.json")).development.slice(4),cutoff:first.frame.market.asOf,
  sources:["market_klines_1m","market_flow_1m"],tools:tools.map(t=>t.name),budget,
  method:"Original negative lesson, no prior bars. Both earlier methods remain withdrawn. One optional, distinct decision-process test proposed by the same lead. No subsequent change to definition, criteria or instructions.",
  timing:"Development 5 minute 60 then minute 240. Development 6 same times. Two independent observation decisions at warmup use identical skill access and input, only difference is the frozen instruction. Check first subsequent match at close for monitors. No intrawindow position or order.",
  handling:"One tool per judgment, one same-cutoff correction per batch. No payment or return imputation. Reject scope drift. Stop on error recurrence, refusal, uncertain result, exhaustion or lead retirement. No replacement, no holdout access. Test evidence is checked independently.",
  initial:hash(prepare(first,{guide:opening,packet:init,tools:create,output:budget.output}).body),
  files:Object.fromEntries(files.map(f=>[f,sha(join(root,f))]))};
const spent={calls:0,tokens:0},attempts:Awaited<ReturnType<typeof invoke>>["summary"][]=[];
const trace:object[]=[],records:object[]=[],fixes:object[]=[],checks:object[]=[],comparisons:object[]=[];
let last=plan.cutoff,status="incomplete",method:string|undefined;
async function ask(s:Setup,d:Data,stage:Stage,tag:string,packet:Record<string,unknown>){
  ensure(s.frame.market.asOf>=last && lock(s)===plan.lock,"Cutoff drift");
  last=s.frame.market.asOf;
  const guide=stage==="open"?opening:stage==="decide"?decision:assessment;
  const tools=stage==="open"?create:ordinary;
  let previous:Turn[]|undefined,out:ReturnType<typeof pairedProgram>|undefined;
  function repair(error:string,receipt:string){
    fixes.push({receipt,stage,reason:hash(error)});
    ensure(fixes.length===1,"Repeated error");
    return {error:error.slice(0,350),instruction:"Fix this invalid response at the same cutoff. Do not change any accepted result."};
  }
  for(;;){
    const r=prepare(s,{guide,packet,previous,tools,output:budget.output});
    const {reply,summary}=await invoke(name,tag+"-"+spent.calls,s,r,budget,spent);
    attempts.push(summary);
    ensure(!reply.error && reply.requestId && reply.usage && reply.actualModel===s.site.selected.model,"Unverified reply");
    if(!reply.toolCalls?.length){
      ensure(reply.finishReason==="stop" && reply.text.trim(),"Unfinished response");
      let a:z.infer<(typeof schemas)[Stage]>;
      try{
        ensure(out,"Use the registered tool before judging");
        a=schemas[stage].parse(JSON.parse(reply.text.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g,"")));
        ensure(Object.entries(a).every(([k,v])=>k==="claim" || (/[a-z]/i.test(v)&&!/[\u3400-\u9fff]/.test(v))),"English fields required");
      }catch(e){
        const issue=repair(e instanceof Error?e.message:"Bad answer",summary.receipt);
        previous=[...r.messages,{role:"assistant",content:reply.text},{role:"user",content:JSON.stringify({delta:true,issue})}];
        continue;
      }
      const finding={tag,stage,n:s.n,window:s.index+1,asOf:last,input:hash(s.frame.market),action:a.action,
        receipt:summary.receipt,answer:hash(a),output:out.result_hash};
      trace.push(finding);
      console.log(tag,a.action,out.result.events,spent);
      return {a,result:out.result,receipt:summary.receipt};
    }
    ensure(reply.toolCalls.length===1 && tools[0].name===reply.toolCalls[0].name,"Unexpected tool");
    const call=reply.toolCalls[0],ref=hash([summary.receipt,call]),args=JSON.parse(call.arguments);
    ensure(call.id && !args.fromMethod && !args.source && !args.refs?.length && !args.sourceMode &&
        (!args.product || args.product===s.site.saved.tradeList?.[0]),"Foreign evidence");
    previous=[...r.messages,{role:"assistant",content:reply.text,tool_calls:[{id:call.id,type:"function",
      function:{name:call.name,arguments:call.arguments}}]}];
    let content;
    try{
      ensure(!out,"Already executed; answer from the returned evidence");
      if(stage==="open"){
        const def=pairedDefinition(args.code);
        ensure(!lib.entries.some(row=>same(pairedDefinition(row.skill.code!),def)),"Retired method");
      }else ensure(lib.menu(d).some(x=>x.name===args.name && x.version===args.version),"Not an available method");
      out=lib.run(d,call,ref,stage==="open");
    }catch(e){
      const reason=e instanceof Error?e.message:"Invalid tool input";
      if(/scope|drift|receipt|source|Unverified|retired|not executable/i.test(reason))throw e;
      content=repair(reason,summary.receipt);
      previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(content)});
      continue;
    }
    const skill=lib.entries.at(-1)!.skill;
    ensure(hash(skill.code)===out.code_hash && !refs.includes(skill.work),"Method drift");
    const evidence={ref,stage,tag,at:last,origin:skill.work,result:out.result_hash,receipt:hash(out),
      definition:out.code_hash,input:out.dataset_hash,reply:summary.receipt,tool:call.name,events:out.result.events};
    records.push(evidence);
    store(join(privateFolder(name),ref+".tool"),{call,result:out,evidence});
    content={ref,name:skill.name,version:skill.version,result:out.result};
    previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(content)});
  }
}
function watch(d:Data,action:string){
  if(action!=="monitor")return {action};
  const obs=d.observation,inst=obs.instruments[0],bars=inst.data.bars!,skill=lib.entries.at(-1)!.skill;
  for(let n=61;n<=240;n++){
    const at=bars[n-1].close_at;
    const view={...obs,as_of:at,fetched_at:at,id:hash([skill.work,at]),scope:{...obs.scope,lookback:n},
      instruments:[{...inst,requested:n,closed:n,data:{bars:bars.slice(0,n)}}]};
    const sig=pairedProgram(view,skill.code!,skill.question,skill.inputs,undefined,skill.signature).result.latest;
    if(sig.side==="short" || sig.side==="long")return {action,at,side:sig.side};
  }
  return {action,expired:true};
}

async function run(){
  checks.push(verifyWithdrawal(lib,initial,refs));
  if(process.argv[2]==="--register"){store(path,{registered:new Date().toISOString(),plan});console.log("Registered",plan.initial);return;}
  ensure(process.argv[2]==="--run" && same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Protocol drift");
  const start=await ask(first,initial,"open","open",init);
  const suspend=()=>{retireAll(lib,lib.entries.map(e=>e.skill.work));status="retired";};
  if(start.a.action!=="test"){suspend();return;}
  const {hypothesis,instruction,applies,test,invalidIf}=start.a;
  const frozen={hypothesis,instruction,applies,test,invalidIf};
  method=hash(frozen);
  let prior:object|undefined;
  for(const index of [4,5]){
    const s=index===4?first:setup(index,60),d=index===4?initial:closedData(s);
    const methods=lib.menu(d);
    ensure(methods.length===1 && methods[0].executable,"Directory drift");
    const capabilities={skills:methods.map(x=>({name:x.name,version:x.version,applies:x.applies,
      executable:x.executable,definition:lib.entries.at(-1)!.skill.code}))};
    const base=await ask(s,d,"decide","original-"+index,{capabilities});
    const applied=await ask(s,d,"decide","revised-"+index,{capabilities,amendment:{instruction,applies}});
    ensure(same(base.result,applied.result),"Different decision inputs");
    const x=setup(index,240),full=closedData(x);
    checks.push(verifyWithdrawal(lib,full,refs));
    const decisions=[watch(full,base.a.action),watch(full,applied.a.action)];
    comparisons.push({window:index+1,changed:base.a.action!==applied.a.action,decisions,
      original:base.receipt,revised:applied.receipt});
    const stage=index===4?"review":"validate";
    const assessment=await ask(x,full,stage,stage,{capabilities,frozen,decisions,prior});
    if(assessment.a.action==="retire"){suspend();return;}
    const r=assessment.result;
    prior={assessment:assessment.a,count:r.events,meanNetBps:r.meanNetBps,positive:r.positive};
    if(index===5)status="retained";
  }
}
function evidence(){
  const final=lib.entries.at(-1)!.skill;
  return {row:plan.row,registration:sha(path),attempts,spent,trace,fixes,tools:records,checks,comparisons,status,
    source:retired.instruction,method,definition:final.source,usage:final.usage,skill:final.status};
}
try{
  await run();
  if(process.argv[2]==="--run"){
    recheck(first);
    store(join(root,name+"-result.json"),evidence());
    console.log("Sealed",status,spent);
  }
}catch(e){
  if(attempts.length)store(join(root,name+"-failure.json"),evidence());
  throw e;
}
