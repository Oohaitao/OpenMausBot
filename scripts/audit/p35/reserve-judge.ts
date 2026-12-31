// No study reader or model is invoked at import. The original lead, driver, schema,
// proposal terms, tests and evaluation are bound before a request can be made.
import {execFileSync} from "node:child_process";
import {existsSync,readdirSync,writeFileSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {proofHash} from "../../../server/agency/independence.ts";
import {requireProof as check} from "../p3/native.ts";
import {git} from "../p3/register.ts";
import {cold,freeze,openRound,sourceDigests} from "./blind-attempt.ts";
import {verifyArchive} from "./archive-source.ts";
import {original,fixedGuide} from "./context.ts";
import {form,loadPrefix,normalize,rank,roster,summary,task,turns} from "./contest.ts";
import {archive,path,privateRoot,read,iso} from "./partition.ts";
import {append,digestFile,verifyRecovery} from "./run.ts";

const round="reserve-1",third=round+"-v1";
const files=["reserve-judge.ts","contest.ts","reserve_read.py","advance.py","reserve_score.py",
  "reserve.py","reserve-clocks.json","past-market.json","promotion.json","partition.json","protocol.json",
  "recovery.json","blind-attempt.ts","archive-source.ts","inventory.py","scenario_review.py","nautilus_check.py",
  "conditional_review.py","verify.py","../../../server/agency/opportunities.ts",
  "../../../quant/investment/scenario.py","../../../quant/investment/conditional.py","../../../quant/investment/risk.py"];
const primary="f336ebe87df2b8961ea008cb2d805f1b1005c36af9a8a6d548903f91271b3509";
// Only the predecessor lookup failed. Keep the original registration, receipts and code,
// and require a second published digest set for this narrowly scoped continuation.
function continuation(){
  verifyRecovery();
  const fixed=read(path(round+".json")),start=read(archive(round+"-start.json"));
  const patch=read(path("reserve-ordering.json")),end=archive(round+"-completed.json");
  check(start.digest===patch.original&&start.commit===patch.commit&&start.digest===digestFile(path(round+".json"))&&
    start.at>Date.parse(fixed.registered)&&fixed.name===round&&fixed.row==="P3.5-06"&&
    same(Object.keys(patch.changes).sort(),["reserve-judge.ts","reserve_read.py","reserve_score.py"])&&
    same({...fixed.files,...patch.changes},sourceDigests(files)),"ordering supplement changed");
  verifyArchive(start.commit,{...fixed.files,[round+".json"]:start.digest});
  for(const [label,hash] of Object.entries(patch.boundary)){
    check(/^(?:reserve-1-00-V[02]\.(?:0\.(?:request|result)|clock|seal)|reserve-1-index-failure\.log)$/.test(label)&&
      digestFile(archive(label))===hash,"first pair changed");
  }
  return {fixed,start,end};
}
function resume(){
  const state=continuation(),head=git("rev-parse","HEAD"),key=archive("reserve-ordering-start.json");
  check(!existsSync(state.end)&&!git("status","--porcelain")&&
    git("ls-remote","origin","refs/heads/main").split(/\s/)[0]===head&&
    git("show",head+":docs/NORTH_STAR_EXECUTION_PLAN_V3.md").split("\n").find(v=>v.startsWith("| ☐ |"))?.startsWith("| ☐ | P3.5-06 |"),
    "unpublished, frozen or wrong row");
  const digest=digestFile(path("reserve-ordering.json"));
  if(!existsSync(key))append(key,{at:Date.now(),commit:head,digest});
  const mark=read(key);
  check(mark.digest===digest&&mark.at>Date.parse(read(path("reserve-ordering.json")).registered),"invalid supplement receipt");
  verifyArchive(mark.commit,{"reserve-ordering.json":digest,...read(path("reserve-ordering.json")).changes});
  return state;
}
function prerequisites(name:string){
  check(name===round||name===third,"unknown protocol");
  const clocks=read(path("reserve-clocks.json")),ledger=read(path("partition.json"));
  check(clocks.prior===primary&&digestFile(path("promotion.json"))===primary&&roster.length===12&&
    roster.every((t,i)=>t%28800===0&&(!i||t>roster[i-1]+430*60)&&rank(roster.length,i)===clocks.blocks[i]&&
      iso(t)>=ledger.historicalReserve[0]&&iso(t+430*60)<ledger.historicalReserve[1]),"dates or thresholds");
  if(name===third){
    continuation();
    const file=path(round+"-score.json"),score=read(file);
    check(score.decisions===digestFile(path(round+"-results.json"))&&
      score.gate.pass&&score.gate.needV1&&score.gate.verifiedAffected>=Math.ceil(.2*roster.length)&&
      read(archive(round+"-completed.json")).root===score.root,"experience or net gate");
    return digestFile(file);
  }
  return null;
}
function register(name:string){
  verifyRecovery();
  const v1=prerequisites(name);
  const {b,book}=original();
  check(!book.index.some(x=>x.confirmedAt&&x.confirmedAt<=(roster.at(-1)!+10800)*1000&&!x.withdrawn),
    "unexpected older private material");
  const data={name,row:"P3.5-06",registered:new Date().toISOString(),base:git("rev-parse","HEAD"),
    route:b.route,system:fixedGuide,files:sourceDigests(files),inherited:primary,starts:roster,
    slots:roster.map((t,i)=>({index:i,start:iso(t),cutoff:iso(t+10800),decision:iso(t+10920),
      timeExit:iso(t+25200),end:iso(t+25800),block:rank(roster.length,i),order:turns(name,i)})),
    purpose:"Fixed comparison of the historical investment lead with current deterministic pricing and optional prior market evidence. English offline form replaces live formatting. No prompts about trading frequency, sign of results or holdout outcomes.",
    sample:"All 12 independent complete quote sessions defined by reserve-clocks.json. No substitutions. Equal flat start, fixed 10000 initial equity notional unit, no compounding of ticket size, 20% gross entry ceiling and 25bp risk budget per window. Keep cumulative cash, all intra-trade marks, waits, passes, refusals, retries and unresolved outcomes. No official action or private user assistance.",
    chronology:"Single decision per 8h episode, interleaved arms in time order. First 180 one-minute mids from single Binance BTCUSDT perpetual quotes known at T, five-level depth and six contemporaneous derivative observations if available. No late candles, flow, news, production answers, later episodes or derived memories. No private experience then available. Same static original lead, model, input facts, eligibility and no position for all arms. No ongoing context across windows. Close all decisions before reading any future quote. The identical 120-second simulated preparation lag follows T, independent of audit wall time. Actual latency reported separately.",
    versions:{V0:"Original wait, pass, uncertainty or immediate protected proposal. Own price, quantity and terms. No contingent order.",
      V2:"Same actions, optional advance price plans, sizing and cost calculator plus pre-cutoff public experience. 2024-25 BTCUSDT archive only. No P3.5 development answer or post-cutoff lesson. Prior field credited once only for a chosen, accepted advance history ticket whose actual gate uses the pre-cutoff median adverse excursion and differs from the same-side volatility pullback. Independently recalculate. No credit for a comment, observation or rejected terms.",
      V1:"Same calculator and contingent tickets without the archive or history tickets. Only if the primary and safety gates pass and verified experience share reaches 20%. Never merge with the main pair. No V1 implies only a bundle result."},
    execution:"Direct and gated plans use explicit worst entry, signed lots of 0.001 BTC, 0.1 tick, one version, TTL 180s inside plan life, a fresh executable quote, independent Quant checks, stop and goal, no position across sessions. Actual samples, scenario costs, capacity and partial cancellations per P3.5-04. Time liquidation at T+240m with up to ten minutes to settle. Windows start after and end before adjacent 8h funding settlements. Require all held minutes, final flat exposure, matching deployed API, independent cash and streamed/batch Nautilus. No imputed fill or missing price. Estimate under sample assumptions only.",
    grading:"Fixed promotion.json including all 12, no rounding. A session evidence and three cost estimates. B cross-month robustness separately on 2026-01 through 2026-10 archive: six regimes, terminal quartiles and excursion coverage. These later revisions are only for retrospective validation, never input. C stresses within the same calibrated rules, never a replacement for A. No generalization beyond these data.",
    costs:"Keep all identities by digest, request/response fingerprints and times, input/output including rejected calls, reported cache, waits, setup, computation, retries, corrections, missing costs and provider identity caveat. No money estimate from token count. Track observed operator input or mutation. Verify time, supply and permissions every turn.",
    failures:"One cold process per request, no outside tools or persistent context. Require exactly one reported turn with explicitly zero cached tokens. Up to two identical retries for transport, non-cold or unreadable form per original blind-attempt. No retry of substantive choices. No answer is failed cash, never a wait. Also test paired informed contributions with failures held out of both sides as cash but N and budget unchanged. A positive conclusion must survive missing counterpart decisions. Stop on leakage, unauthorized action, unknown request, invalid seal, source or route drift, unaccounted risk or unreconciled exposure. Optional metadata check after three sessions. Quota pauses preserve all attempts and resume on the same route only. No parameter tuning, outcome-based early selection or sample replacement.",
    v1};
  writeFileSync(path(name+".json"),JSON.stringify(data,null,2)+"\n",{flag:"wx",flush:true});
}
function concurrent(){
  const names=readdirSync(privateRoot);
  return names.some(f=>f.endsWith(".request")&&!names.includes(f.replace(/\.request$/,".result")));
}
type Attempt=Awaited<ReturnType<typeof cold<typeof form>>>["attempts"][number];
function clean(a:Attempt){
  return {...a,session:a.session??null,receipt:a.receipt??null};
}
export async function collect(name:string,send:boolean,checkpoint=false){
  const v1=prerequisites(name);
  check(!send||!concurrent(),"unanswered ticket");
  const {start,end,fixed}=send&&name===round?resume():openRound(name,"P3.5-06",files,send);
  check(same(fixed.starts,roster)&&fixed.system===fixedGuide&&fixed.v1===v1,"roster or guide drift");
  const sessions=new Set<string>(),rows=[];
  let after=start.at;
  for(let i=0;i<roster.length;i++){
    if(send&&checkpoint&&i===3){console.log("scheduled quota check");return;}
    const begin=Date.now(),{b,system}=original(),prepMs=Date.now()-begin;
    check(same(b.route,fixed.route)&&same(turns(name,i),fixed.slots[i].order),"changed selection");
    const step=Date.now(),f=loadPrefix(i,name),feedMs=Date.now()-step;
    for(const [position,arm] of turns(name,i).entries()){
      const before=Date.now(),key=archive(name+"-"+String(i).padStart(2,"0")+"-"+arm),data=task(arm,f);
      if(send&&!existsSync(key+".clock"))append(key+".clock",{feedMs:position?0:feedMs,prepMs:position?0:prepMs,
        calculationMs:Date.now()-before});
      const clock=read(key+".clock"),reply=await cold(key,data,form,system,b,sessions,send,after);
      const attempts=reply.attempts.map(clean),a=attempts.at(-1)!;
      check(!reply.value||a.turns===1&&a.usage?.cachedInput===0,"unverified cache");
      const d=normalize(arm,f,reply.value);
      const content={i,arm,t:f.evidence.asOf,clock,prefix:f.prefix,frame:proofHash(f),input:reply.input,
        attempts,answer:reply.value?proofHash(reply.value):null,choice:d.choice,termHash:proofHash(d)};
      const seal=freeze(key,content,send);
      check(seal.at>=a.end,"late answer");
      rows.push({...content,sealed:seal.at,seal:seal.digest,decision:reply.value?{
        outlook:reply.value.outlook,side:reply.value.side,select:reply.value.select,
        explanation:proofHash([reply.value.caseFor,reply.value.counter,reply.value.why])}:null,...d});
      after=seal.at;
      if(send)console.log("sealed",i+1,arm,attempts.length);
    }
  }
  const root=proofHash(rows.map(r=>r.seal));
  if(send)append(end,{root,at:Date.now(),sessions:sessions.size});
  const completed=read(end);
  check(completed.root===root&&completed.at>=after&&completed.sessions===sessions.size,"changed end");
  const compiled=rows.slice();
  const byArm=Object.fromEntries(turns(name,0).map(arm=>[arm,summary(compiled.filter(r=>r.arm===arm))]));
  return {start,completed,route:fixed.route,total:summary(compiled),byArm,rows:compiled};
}
if(import.meta.main){
  const [mode,name]=process.argv.slice(2);
  if(mode==="--register")register(name);
  else if(mode==="--send")await collect(name,true);
  else if(mode==="--first-three")await collect(name,true,true);
  else if(mode==="--audit"){
    const rebuilt=await collect(name,false),file=path(name+"-results.json");
    check(rebuilt,"incomplete");
    if(existsSync(file))check(same(read(file),JSON.parse(JSON.stringify(rebuilt))),"changed result");
    else writeFileSync(file,JSON.stringify(rebuilt,null,2)+"\n",{flag:"wx",flush:true});
    console.log(rebuilt.completed,rebuilt.total);
  }else if(mode==="--clock-proof"){
    const command=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",path("reserve.py"),"--clocks"],
      {encoding:"utf8",env:{PATH:"/usr/local/bin:/usr/bin:/bin",PYTHONPATH:process.cwd()+"/quant"}});
    const {utc:_,...r}=JSON.parse(command),{utc:__,...fixed}=read(path("reserve-clocks.json"));
    check(same(r,fixed),"changed clock selection");
    console.log("timings verified",roster.length);
  }else throw Error("explicit mode required");
}
