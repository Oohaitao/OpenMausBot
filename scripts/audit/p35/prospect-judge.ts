// Fixed calendar. The entry point only moves through elapsed decisions. No outcome client.
import {existsSync,readdirSync,writeFileSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {proofHash} from "../../../server/agency/independence.ts";
import {requireProof as check} from "../p3/native.ts";
import {git} from "../p3/register.ts";
import {openRound,freeze,sourceDigests} from "./blind-attempt.ts";
import {summary,type Version} from "./contest.ts";
import {memory,fixedGuide} from "./context.ts";
import {fixedRoute} from "./fixed-route.ts";
import {goalAt,actualGoal} from "./goal.ts";
import {archive,horizon,iso,path,privateRoot,read} from "./partition.ts";
import {name,ablation,arms,loadFrame,decision,request,type Answer} from "./prospect.ts";
import {receive} from "./prospect-attempt.ts";
import {grid,checkGrid} from "./prospect-calendar.ts";
import {append,digestFile,verifyRecovery,sources} from "./run.ts";

const files=[...new Set([...sources,"prospect.ts","prospect-attempt.ts","prospect-judge.ts","prospect_read.py",
  "prospect_lag.py","prospect_score.py","prospect_execution.py","prospect-calendar.ts","prospect-calendar.json",
  "prospect-lag.json","fixed-route.ts","goal.ts","blind-attempt.ts","archive-source.ts","contest.ts","receipts.ts",
  "partition.json","recovery.json","protocol.json","promotion.json","flow-1-score.json","goal-1-results.json",
  "conditional_odds.py","flow-history.json","flow_external.py","flow_score.py","flow_read.py","flow_windows.py",
  "reserve.py","reserve_read.py","advance.py","reserve_score.py","inventory.py","scenario_review.py",
  "nautilus_check.py","conditional_review.py","verify.py","../p3/register.ts","../../../server/agency/opportunities.ts",
  "../../../server/agency/independence.ts","../../../server/testing/investment-experience.ts",
  "../../../quant/services/canonical_market/repository.py","../../../quant/investment/research.py",
  "../../../quant/investment/scenario.py","../../../quant/investment/conditional.py","../../../quant/investment/risk.py"])];
const primary="f336ebe87df2b8961ea008cb2d805f1b1005c36af9a8a6d548903f91271b3509";
export function prereq(study:string){
  const schedule=read(path("prospect-calendar.json"));
  checkGrid(grid);
  check([name,ablation].includes(study)&&primary===schedule.thresholds&&
    digestFile(path("promotion.json"))===primary&&same(grid,schedule.grid)&&
    Date.parse(schedule.frozen)<grid[0].start*1000&&
    digestFile(path("prospect-calendar.json"))==="124d8e0cfc0931c1cc69643e0ed6a5cbbe8b9d655cf84c4e2f6a2e2598e13243"&&
    digestFile(path("flow-1-score.json"))==="ec10389d9e27d1870739e24076172384e0513567ab4febb8758fa1e106142b9a"&&
    !read(path("flow-1-score.json")).gate.pass&&
    digestFile(path("goal-1-results.json"))==="c4ac35a171b7ac22bfe98850e881a9ac172f485abe4c7cedac7449e2789ac002"&&
    digestFile(path("prospect-lag.json"))==="907573837d5aac788e73c0e7818846aa43cf2c5c9b2b5d4779d053a83dc924c2"&&
    digestFile(path("prospect_lag.py"))===read(path("prospect-lag.json")).method,"wrong cohort or prior");
  if(study===name)return null;
  const file=path(name+"-score.json");
  check(existsSync(file),"V1 not open");
  const result=read(file);
  check(result.gate.pass&&result.gate.needV1&&result.gate.verifiedAffected>=1&&
    result.decisions===digestFile(path(name+"-results.json"))&&
    result.root===read(archive(name+"-completed.json")).root&&same(read(path(name+".json")).files,sourceDigests(files)),
    "V1 not eligible");
  return digestFile(file);
}
async function policy(){
  const fixed=fixedRoute(),{book}=fixed;
  const lessons=await memory(book,horizon),goal=actualGoal(book);
  check(goal.hash===read(path("prospect-calendar.json")).objective&&goal.at<horizon*1000&&lessons.length===2&&
    lessons.every(x=>x.visibleAt<=horizon*1000),"original goal or lesson unavailable");
  const inputs={horizon,goal:goal.hash,since:goal.at,lessons:proofHash(lessons),
    versions:lessons.map(({version,visibleAt})=>({version,visibleAt}))};
  return {fixed,inputs,lessons};
}
const slots=(study:string)=>grid.map(({i,cuts})=>({i,block:i,order:arms(study,i,0,[]),cutoffs:cuts.map(iso)}));
async function register(study:string){
  verifyRecovery();
  const v1=prereq(study),{fixed:{b},inputs}=await policy();
  check(!existsSync(archive(study+"-start.json")),"study already started");
  const registration={name:study,row:"P3.5-06",registered:new Date().toISOString(),base:git("rev-parse","HEAD"),
    route:b.route,system:fixedGuide,files:sourceDigests(files),inherited:primary,inputs,grid,slots:slots(study),v1,
    question:"Does an explicit bounded commitment before confirmation, with late-price measurement, improve the same lead's net allocation vs immediate decisions and observation? Three fixed pairs. Clocks published before start. Method fixed before accessing experimental prices or answers. Historical as-of decisions, never claimed to be online at the time.",
    shared:"Freeze the same original Gemini investment identity, instance, binary, effort, 2048 reserve, original system and then-active private goal, two verified revisions only, eligible independent research book without alerts. Only in-block, cut-visible 3m/15m OHLC, taker volume, quotes and derivatives. No account data, historical answers, post-cut memories, collaborators, live calls or other arm's answer. No funding slots while exposed.",
    sequence:"At minutes 76,121,166, alternate arm order by window. Seal both applicable arms and their separate decisions before advancing. Only a valid wait returns after 45 min on its own last answer and watch. Monitor hit never enters. Last wait, pass, uncertainty, missing or invalid decision stay cash. Stop an arm on first proposal or commitment. Its management rules are final. No retroactive triggers. No pooling with earlier trials. No window substitution, intermediate scoring or repricing. Publish all choices before opening outcomes.",
    arms:{V0:"Immediate protected act, wait, pass or uncertain. Same facts, goal, private revisions and budget.",
      V2:"V0 plus one irrevocable conditional plan, own crossing or closed 3m volume and flow rule, and optional five-bar range gates. Quote gates on ask for buys and bid for shorts. Close gates use strict price, volume greater than prior 20 mean, taker buy >55% long or <45% short. Range uses the last five 3m high/low. Compare 4bp vs calibrated adverse distance (old Q75+4bp rounded up), pre-cut facts only. A waiting alternative does not execute.",
      impact:"At most one per registered V2 window. Only active explicit calibrated selection with a verified changed limit from the paired range-only option, reproduced from historical rows, qualifies. A reference, alternative, mention or bias cannot qualify.",
      V1:"Only when main and complete comparisons pass and at least one of three windows has verified impact. Same data and tools without historical displacement table or calibrated option. Without V1, report bundle only."},
    accounting:"Flat initial 10000, 25bp risk, 20% gross per window. Stop >=45bp, target >=50bp from limit, adverse loss reserve 44bp. Same 120s decision lag. Immediate valid 180s. Advance valid 42m, first strict observation after activation, 180s to enter within lifetime. Close +6..+42m from last complete bar. Invalidate at stop/target on trigger source pre-entry. Single IOC with remainder cancelled, standing protection, first stop/goal/time exit on sampled liquidation side. 9m buffer. One-minute observations cannot establish intraminute path or exchange fills. Include gaps, sizes, both fees, depth, latency and marked drawdown, cumulative cash. Independently audit deployed Quant, batch, step, Nautilus and cash flow.",
    diagnosis:"Outside all promotion sums, value each valid non-operative alternative at its own cut. At the first cut only, for each side compare two 0.001 lots now (mid reference, 22bp tolerance) and at the 3m range gate (4bp vs calibrated tolerance), stop 70bp adverse and take 110bp favorable from the respective reference or gate. Keep all six dependent contrasts including misses and losses. Do not assign any of these plans to the lead. Cross-month lag proxy tests use the next 1m close plus 4bp or 17bp, with past 75m absolute change 35bp and realized volatility 40bp regime boundaries.",
    grade:"A: three paired original quote streams with all three assumptions. B: calculate reach of plain and calibrated limits by side and stage for all available 2026 Jan-Oct months and previously seen Nov 1-24, stratify by realized volatility and trend of pre-cut data. Dependent samples, no predicted return or actual fill. C: pressure and optimistic paths separately. Never promote from proxies.",
    acceptance:"Original unrounded promotion.json primary and safety criteria. Three chronological blocks, all kept. Require at least two positive blocks, positive aggregate V2 minus V0 base net, both drawdown caps, conservative net floor and both deterioration caps. Repeat after zeroing paired contributions where either arm is missing or invalid. Both must pass. Unverified exposures, changed inputs, forbidden actions, duplicates, unknown resend, leakage, authority, protection or risk breach bar advancement.",
    handling:"One cold isolated single turn, explicit zero cached input. Maximum two identical transport/form retries under the previous classifications; never retry decisions. Preserve all rejects, gaps, counters and elapsed costs. No post-hoc answers. Stop at unknown, pause on limits, same binding only. Revalidate on resumption. Calendar pauses at stage boundaries. No live/sim orders, dispatchers, signal registrations, notifications, production state, memory, profile, clock or authorization changes."};
  writeFileSync(path(study+".json"),JSON.stringify(registration,null,2)+"\n",{flag:"wx",flush:true});
  console.log(study,registration.registered,digestFile(path(study+".json")));
}

function confirmStage(stem:string,index:number,cut:number,seals:Record<string,string>,after:number,send:boolean){
  const file=stem+".closed";
  if(send&&!existsSync(file))append(file,{index,cut,seals,at:Date.now()});
  const closed=read(file);
  check(closed.index===index&&closed.cut===cut&&same(closed.seals,seals)&&closed.at>=after&&closed.at<=Date.now(),
    "wrong stage order or changed seal");
  return {index,cut,at:closed.at as number,digest:digestFile(file)};
}
export async function collect(study:string,send=false){
  const v1=prereq(study),inventory=new Set(readdirSync(privateRoot));
  check(!send||![...inventory].some(x=>x.endsWith(".request")&&!inventory.has(x.replace(/\.request$/,".result"))),
    "unresolved prior request");
  const {start,end,fixed:spec}=openRound(study,"P3.5-06",files,send);
  check(same(spec.slots,slots(study))&&same(spec.grid,grid)&&spec.v1===v1&&spec.system===fixedGuide,
    "unregistered stage");
  const used=new Set<string>(),rows=[],stages=[];
  let after=start.at;
  for(const {i,cuts} of grid){
    const prior=new Map<Version,{answer:Answer;seal:string}>();
    for(const [step,cut] of cuts.entries()){
      const stage=archive(study+"-"+i+"-"+step),seals:Record<string,string>={};
      const active=arms(study,i,step,[...prior.keys()]);
      if(active.length){
        if(send&&Date.now()<cut*1000){
          console.log("calendar boundary",iso(cut),rows.length,used.size);
          return;
        }
        const before=Date.now(),{fixed,inputs,lessons}=await policy();
        const goal=goalAt(fixed.book,cut),prepMs=Date.now()-before;
        check(proofHash(goal)===spec.inputs.goal&&same(fixed.b.route,spec.route)&&same(inputs,spec.inputs),
          "frozen context changed");
        const when=Date.now(),f=loadFrame(study,i,step),feedMs=Date.now()-when;
        for(const [k,arm] of active.entries()){
          const t=Date.now(),key=stage+"-"+arm,previous=prior.get(arm);
          const data=request(arm,f,step,goal,lessons,previous?.answer);
          if(send&&!existsSync(key+".clock"))append(key+".clock",{
            prepMs:k?0:prepMs,feedMs:k?0:feedMs,calculationMs:Date.now()-t});
          const clock=read(key+".clock");
          const {value,input,attempts}=await receive(key,data,fixed,used,send,Math.max(after,cut*1000));
          const selection=decision(arm,f,step,value);
          const content={i,step,arm,t:cut,clock,prefix:f.prefix,frame:proofHash(f),input,
            previous:previous?.seal??null,observed:data.previous?.observed??null,met:data.previous?.met??null,
            attempts,answer:value?proofHash(value):null,...selection};
          const seal=freeze(key,content,send);
          check(seal.at>=attempts.at(-1)!.end,"late reply");
          const {caseFor,counter,why,...fields}=value??{} as Answer;
          rows.push({...content,sealed:seal.at,seal:seal.digest,
            decision:value?{...fields,explanation:proofHash([caseFor,counter,why])}:null});
          seals[arm]=seal.digest;
          after=seal.at;
          prior.delete(arm);
          if(selection.follow&&value)prior.set(arm,{answer:value,seal:seal.digest});
          if(send&&!inventory.has(study+"-"+i+"-"+step+"-"+arm+".seal"))
            console.log("sealed",i+1,step,arm,attempts.length);
        }
      }
      const closed=confirmStage(stage,i*3+step,cut,seals,after,send);
      after=closed.at;
      stages.push(closed);
    }
  }
  const root=proofHash(rows.map(row=>row.seal)),sequence=proofHash(stages.map(x=>x.digest));
  if(send)append(end,{at:Date.now(),root,sequence,sessions:used.size});
  const completed=read(end);
  check(completed.root===root&&completed.sequence===sequence&&completed.at>=after&&completed.sessions===used.size,
    "incomplete study");
  const compiled=rows.slice();
  const byArm=Object.fromEntries(arms(study,0,0,[]).map(arm=>[arm,summary(compiled.filter(row=>row.arm===arm))]));
  return {start,completed,route:spec.route,total:summary(compiled),byArm,stages,rows:compiled};
}
if(import.meta.main){
  const [mode,study]=process.argv.slice(2);
  if(mode==="--register")await register(study);
  else if(mode==="--send")await collect(study,true);
  else if(mode==="--audit"){
    const value=await collect(study),file=path(study+"-results.json");
    check(value,"no sealed batch");
    if(!existsSync(file))writeFileSync(file,JSON.stringify(value,null,2)+"\n",{flag:"wx",flush:true});
    check(same(read(file),JSON.parse(JSON.stringify(value))),"result changed");
    console.log(value.completed,value.total);
  }else throw Error("explicit mode required");
}
