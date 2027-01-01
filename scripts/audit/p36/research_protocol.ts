import {z} from "zod";
import {ensure,hash,prepare,read,replayRules,root,sha,type Setup} from "./site.ts";
import {lock} from "./receipt.ts";
import {tools,type Data,type Library} from "./research_tools.ts";
import {pairedFields} from "../../../server/agency/paired-research.ts";
import {join} from "node:path";

export const name="research-1",path=join(root,name+".json");
export const budget={calls:42,tokens:780000,output:5000,timeoutMs:180000};
export const stages=["hypothesis","revision","baseline","candidate","comparison","conclusion"] as const;
export type Stage=typeof stages[number];
const common=replayRules+`
Research only. No order or target. Choose your own falsifiable question, direction if any, and method based only on facts at this cutoff and your own frozen research in this replay. No trade quota. Treat results as exploratory, not account P&L. A method is an immutable skill only in this replay. No external memory. Do not import results from another market or window as observations here.
Use the actual program or skill tool before your final answer. This exercise allows only paired/1 with the complete 1-minute series of closed prices and taker volumes from this window. The other summaries in market are aggregations. No Python. Each candidate signal checks all tests on a side. Empty side is off, conflict or insufficient data abstains. An event studies the next open through the open horizon bars later with no overlap. netBps is per unit notional after 5 bps fee and 4 bps adverse slippage per side. The last 32 completed examples and full counts are provided. A lack of examples is not a zero return. Never treat a signal as a fill.
When creating a method send one program call. Use question (a falsifiable English hypothesis), code (literal prefix "paired/1 " followed by a strict JSON stringified object as described by the tool), saveAs={name,version,applies,inputs}. Name and version are ASCII identifiers, applies describes scope in English. Copy packet.methodInputs. Horizon must fit in the 60-minute warmup (1 to 59); use only lookbacks available at 60. Each rule must have exactly feature,bars,lag,op,value. Values are JSON numbers. When reusing a method call skill with its exact name, version, question. No other source or refs. Keep every decision in the indicated scope. Include an English reason, counter (strongest contrary evidence), invalidIf and a Simplified Chinese claim in every final JSON.`;

export const task:Record<Stage,string>={
  hypothesis:"Use one program call to define your original method on the evidence now visible. Choose a question worth falsifying and a measurable prediction. You may reject your premise. Then give hypothesis, reason, counter, invalidIf, claim and action (review or retire). Review schedules your own check of the frozen method at this window's end.",
  revision:"The original observation has ended. First run the original skill on this full window. Identify an actual counterexample from its returned events. If warranted, make ONE program call for a different, specifically motivated revision with a distinct name and version, same horizon and product. No fitting by repeated retries. Compare both. Return action (validate or retire), counterAt (epoch seconds of the original counterexample signal), reason, counter, invalidIf, claim, method (a concise portable English instruction for your future decisions, no sample values or dates), applies (boundary), hypothesis (falsifiable change), test (your criterion for keeping or retiring it on two subsequent independent development windows). A retirement can omit counterAt and proposed-method fields when no comparison is possible. Validation schedules warmup decisions and end reviews in each subsequent development window.",
  baseline:"Run the listed skill. Decide what to do in this new window using only this version and the current evidence. Return action (monitor, observe or pass), reason, counter, invalidIf, claim. monitor registers this version's next qualifying completed-minute signal until this window ends, observe reviews at window end with no monitor, pass abandons this idea. Neither this decision nor a monitor is an order.",
  candidate:"Run the listed skill. Decide what to do in this new window using only this version and the current evidence. Return action (monitor, observe or pass), reason, counter, invalidIf, claim. monitor registers this version's next qualifying completed-minute signal until this window ends, observe reviews at window end with no monitor, pass abandons this idea. Neither this decision nor a monitor is an order.",
  comparison:"At the scheduled close use skill once per listed version. Compare all examples, gaps, signal changes and costs with the frozen test. No new program or revision. Return action (continue or retire), reason, counter, invalidIf, claim. Continue keeps the original validation protocol for the final development window. Retire ends research now and suspends the revision.",
  conclusion:"At the final scheduled close use skill once per listed version. Assess both later windows against your frozen test, including abstentions, failures and costs. Do not change the method or criteria. Return action (retain or retire), reason, counter, invalidIf, claim. Retain only a warranted research candidate, never a trading authorization. Suspend an unsupported revision.",
};
export const guide=(stage:Stage)=>common+"\n"+task[stage];
const text=z.string().trim().min(1).refine(v=>/[a-zA-Z]/.test(v) && !/[\u3400-\u9fff]/.test(v));
const base={reason:text,counter:text,invalidIf:text,claim:z.string().regex(/[\u3400-\u9fff]/)};
const intro=z.strictObject({...base,action:z.enum(["review","retire"]),hypothesis:text});
const revise=z.strictObject({...base,action:z.enum(["validate","retire"]),counterAt:z.number().int().optional(),
  method:text.optional(),applies:text.optional(),hypothesis:text.optional(),test:text.optional()});
const decision=z.strictObject({...base,action:z.enum(["monitor","observe","pass"])});
const comparison=z.strictObject({...base,action:z.enum(["continue","retire"])});
const conclusion=z.strictObject({...base,action:z.enum(["retain","retire"])});
const schemas={hypothesis:intro,revision:revise,baseline:decision,candidate:decision,comparison,conclusion};

export function parse(stage:Stage,raw:string){
  return schemas[stage].parse(JSON.parse(raw.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g,"")));
}
export type Finding=ReturnType<typeof parse>;
export function context(d:Data,lib:Library,stage:Stage,prior?:object){
  const items=lib.menu(d).filter((_,i)=>stage==="baseline"?i===0:stage==="candidate"?i===1:true);
  const capabilities={skills:items.map(s=>{
    const original=lib.entries.find(e=>e.skill.work===s.source)!.skill;
    return {name:s.name,version:s.version,applies:s.applies,executable:s.executable,definition:original.code};
  })};
  return {capabilities,methodInputs:{inputMode:"single",intervalMode:"fixed",minimumBars:60,requiredFields:pairedFields},
    research:{unit:"one minute",start:d.observation.instruments[0].data.bars![0].t,closed:d.observation.scope.lookback,
      feeBps:5,slippageBps:4},prior};
}

export function protocol(s:Setup,d:Data,lib:Library){
  ensure(s.index===3 && s.n===60,"Wrong research group");
  const files=["site.ts","frame.py","receipt.ts","replay.py","quality.json","research_data.py","research_run.ts",
    "research_tools.ts","research_protocol.ts","research-controls.json","research_check.py","research_control.ts",
    "../../../shared/agency.ts","../../../server/drivers/openai-professional.ts",
    ...["program-evidence","paired-research","research-scope","research-jobs","packet","evidence-domain","ledger",
      "judgment-request","records","reasoning"].map(k=>"../../../server/agency/"+k+".ts")];
  return {name,row:"P3.6-09",route:s.site.route,lock:lock(s),policyVersion:s.frame.version,
    windows:read(join(root,"calendar.json")).development.slice(3),cutoff:s.frame.market.asOf,
    sources:["market_klines_1m","market_flow_1m"],tools:tools.map(t=>t.name),budget,
    method:"One investment lead, frozen owner settings. Separate replay-local methods. Original and at most one revised paired/1 definition by the lead. No human strategy or production learning. Signal comparisons only. No order or account P&L.",
    timing:"Development window 4 minute 60 hypothesis and scheduled minute 240 counterexample. Windows 5 and 6 minute 60 separate blind assessments, then scheduled end-of-window comparison. One version per warmup. Both end studies use the same frozen inputs and cost convention. No prior bars transfer.",
    handling:"Max 2 calls to tools per reply. One same-point format correction for the batch. No modification of executed code. Unknown result, scope or model drift, refusal, repeated error, or budget exhaustion stops expansion. No replacement. Keep every withdrawal. A failed revision remains suspended.",
    initial:hash(prepare(s,{guide:guide("hypothesis"),tools,packet:context(d,lib,"hypothesis"),output:budget.output}).body),
    files:Object.fromEntries(files.map(f=>[f,sha(join(root,f))]))};
}
