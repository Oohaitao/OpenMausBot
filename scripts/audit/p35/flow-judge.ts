// P3.5-06 continuation on NEW independent historical sessions only. No requests at import.
import {existsSync,readdirSync,writeFileSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {proofHash} from "../../../server/agency/independence.ts";
import {requireProof as check} from "../p3/native.ts";
import {git} from "../p3/register.ts";
import {cold,freeze,openRound,sourceDigests} from "./blind-attempt.ts";
import {original,fixedGuide} from "./context.ts";
import {rank,summary,type Version} from "./contest.ts";
import {round,third,order,positions,sheet,starts,loadFrame,decide,prompt,type Response} from "./flow.ts";
import {archive,path,privateRoot,read,iso} from "./partition.ts";
import {append,digestFile,verifyRecovery} from "./run.ts";

const files=["flow-judge.ts","flow.ts","flow_read.py","flow_windows.py","flow_score.py","flow_external.py",
  "flow-clocks.json","conditional_odds.py","flow-history.json","promotion.json","partition.json","protocol.json",
  "recovery.json","reserve-1-score.json","contest.ts","reserve.py","reserve_read.py","advance.py","reserve_score.py",
  "blind-attempt.ts","context.ts","feed.py","run.ts","archive-source.ts","inventory.py","scenario_review.py",
  "nautilus_check.py","conditional_review.py","verify.py","../p3/native.ts","../../../server/agency/opportunities.ts",
  "../../../quant/investment/scenario.py","../../../quant/investment/conditional.py","../../../quant/investment/risk.py"];
const primary="f336ebe87df2b8961ea008cb2d805f1b1005c36af9a8a6d548903f91271b3509";
function prerequisites(name:string){
  const roster=read(path("flow-clocks.json")),prior=read(path("flow-history.json"));
  check((name===round||name===third)&&starts.length===6&&roster.prior===primary&&
    digestFile(path("promotion.json"))===primary&&roster.previous===digestFile(path("reserve-1-score.json"))&&
    !read(path("reserve-1-score.json")).gate.pass&&digestFile(path("conditional_odds.py"))===prior.method&&
    digestFile(path("flow-clocks.json"))==="fe45ab62f4894b93589d0af8f449d97aaea1d34bf782979bc48b63873f195c07"&&
    starts.every((t,i)=>t%14400===0&&(!i||t>=starts[i-1]+14400)&&rank(starts.length,i)===roster.blocks[i])&&
    prior.proofs.length===34&&prior.proofs.every((p:{modified:string;checksumModified:string})=>
      Math.max(Date.parse(p.modified),Date.parse(p.checksumModified))<starts[0]*1000),"unpublished or overlapping data");
  if(name!==third)return null;
  const file=path(round+"-score.json"),s=read(file);
  check(s.gate.pass&&s.gate.needV1&&s.gate.verifiedAffected>=2&&s.decisions===digestFile(path(round+"-results.json"))&&
        s.root===read(archive(round+"-completed.json")).root,"V1 gate");
  return digestFile(file);
}
function plan(name:string){
  return starts.map((s,i)=>({i,start:iso(s),order:order(name,i),block:rank(starts.length,i),
    cutoffs:[iso(s+5430),iso(s+7230)],active:[iso(s+5550),iso(s+7350)],exit:iso(s+13800),end:iso(s+14340)}));
}
function register(name:string){
  verifyRecovery();
  const v1=prerequisites(name);
  const {b,book}=original();
  check(!book.index.some(x=>x.confirmedAt&&x.confirmedAt<=(starts.at(-1)!+7230)*1000&&!x.withdrawn),
        "unexpected older private material");
  const spec={name,row:"P3.5-06",registered:new Date().toISOString(),base:git("rev-parse","HEAD"),
    route:b.route,system:fixedGuide,files:sourceDigests(files),inherited:primary,starts,slots:plan(name),v1,
    goal:"Can the same lead distinguish actionable price plans from waiting or closing the question with observed aggressor flow and conditional evidence? New historical trial. No pooling, replacement, selection by outcome, frequency objective or change to promotion.json.",
    common:"Six disjoint UTC sessions, pair order alternates. Same original identity, static guide, Gemini driver and settings, eligible hypothetical flat book and no alerts. Same prefix includes a rolling 90 minutes of then-visible aggregated trades, sixteen one-minute book observations and up to six derivative readings. Observed VWAP is not an official close. No external lookup, production answers, private lessons, later research or peer choices. Independent processes, no shared conversation.",
    sequence:"Initial cut at 90m + 30s. Seal both first choices before any review, then only a valid wait returns for one 120m + 30s review on its own sealed answer and threshold. Trigger comparison is informational only. A final wait remains cash. Act, commit, pass, uncertainty, missing and malformed choices are terminal. One master, no resizing or repricing. Freeze and publish every decision before reading remaining outcomes. No outcome feeds back into later judgement.",
    arms:{V0:"Original immediate protected proposal or wait, pass, uncertainty. Own terms. No binding conditional order.",
      V2:"V0 plus price-contingent commitments, arithmetic comparisons, optional measured wait and historical conditional evidence. 80 nearest nonoverlapping sessions from each of two earlier published cohorts. Apply the same levels as offsets, first crossing, later acceptable quote within deadline and same time exit using close proxies. 4/17bp per side plus 10bp round trip fees. No assumed actual fill. Healthy skepticism, rejections, and own terms permitted.",
      credit:"At most one verified effect per window, only a valid signed conditional tail ticket changing the corresponding current-only pull gate using the 75th percentile adverse excursion of 80 prior 2024-25 samples. Independently reproduce. No credit for citing, losing alternatives, waits, custom or unsupported attribution.",
      V1:"Same tools, prices, clocks and review rules without historical studies or tail tickets. Run only if primary, safety, completeness and 20% verified impact gates pass. No V1 means only bundle-level attribution."},
    accounting:"10000 initial, same fixed 25bp risk per registered session and 20% gross notional ceiling, no compounding of ticket size. No authority or actual money. At either cut, 120s uniform decision lag and explicit prices/lots. One immediate or conditional attempt, latest entry min(plan life,trigger+180s), no retroactive trigger, limit, invalidation, independent admission, stop and time exit at minute 230; final evidence at minute 239. Funding-free interval, actual sampled book, three calibrated price/depth and latency estimates. All marks, cumulative cash, gaps and fees. Require independent cash-flow and deployed Quant, batch, streaming and Nautilus checks.",
    acceptance:"All clauses in promotion.json. Two windows per chronological block. Preserve failures as cash, no fabricated waits, no credit for unresolved exposure. Require improvement to survive blanking both contributions of any pair with a missing/invalid decision without changing denominator. Stop on contaminated input, inconsistent identity, unverified isolation, missing material evidence, unknown resend, duplicate action, invalid opening, risk breach or side effect. No selection of winning trials.",
    robustness:"A: six paired paths, same orders under base, conservative and optimistic assumptions. B: separately check the conditional estimates on Nov 1-24 Binance monthly archive after sealing, all four-hour sessions and both cuts grouped as dependent. Do not use November for prediction or as actionable fills. Also examine separate cross-month cohorts. C: calibrated pressure only. Report evidence limitations. No extrapolation to live or permanent profitability.",
    handling:"One cold turn and explicitly zero cached input. Same fixed transport as blind-attempt.ts. Two identical retries at most on eligible technical errors, no retry of content. Preserve all costs, rejected receipts, timeouts, missing usage, operator checks and session hashes. Optional metadata pauses at episode boundaries, no intermediate outcome. A quota pause resumes on same route with original seals. No other model. No real trade, notice, monitor, clock, ledger, authorization, GBrain or service change."};
  writeFileSync(path(name+".json"),JSON.stringify(spec,null,2)+"\n",{flag:"wx",flush:true});
}

export async function collect(name:string,send:boolean,limit=starts.length){
  const v1=prerequisites(name);
  const all=new Set(readdirSync(privateRoot));
  check(!send||![...all].some(x=>x.endsWith(".request")&&!all.has(x.replace(/\.request$/,".result"))),"in flight");
  const {start,end,fixed}=openRound(name,"P3.5-06",files,send);
  check(same(fixed.starts,starts)&&same(fixed.slots,plan(name))&&fixed.system===fixedGuide&&fixed.v1===v1,
        "registration mismatch");
  const sessions=new Set<string>(),rows=[];
  let after=start.at;
  for(let i=0;i<starts.length;i++){
    if(send&&i===limit){console.log("quota checkpoint");return;}
    const follow=new Map<Version,{value:Response;seal:string}>();
    for(const step of [0,1] as const){
      const arms=positions(name,i,step,new Set(follow.keys()));
      if(!arms.length)continue;
      const begin=Date.now(),{b,system}=original(),prepMs=Date.now()-begin;
      check(same(fixed.route,b.route),"route drift");
      const when=Date.now(),f=loadFrame(name,i,step),feedMs=Date.now()-when;
      for(const [position,arm] of arms.entries()){
        const key=archive(name+"-"+String(i).padStart(2,"0")+"-"+step+"-"+arm);
        const before=Date.now(),last=step?follow.get(arm):undefined;
        check(!step||last,"missing first decision");
        const data=prompt(arm,f,last?.value);
        if(send&&!existsSync(key+".clock"))append(key+".clock",{feedMs:position?0:feedMs,prepMs:position?0:prepMs,
          calculationMs:Date.now()-before});
        const clock=read(key+".clock"),reply=await cold(key,data,sheet,system,b,sessions,send,after);
        const {attempts,value}=reply,a=attempts.at(-1)!;
        check(!value||a.turns===1&&a.usage?.cachedInput===0,"non-cold answer");
        const selection=decide(arm,f,value,step);
        const content={i,arm,step,t:f.facts.cutoff,clock,prefix:f.prefix,frame:proofHash(f),input:reply.input,
          previous:last?.seal??null,observed:data.previous?.observed??null,met:data.previous?.met??null,attempts,
          answer:value?proofHash(value):null,...selection};
        const seal=freeze(key,content,send);
        check(seal.at>=a.end,"late result");
        rows.push({...content,sealed:seal.at,seal:seal.digest,decision:value?{
          outlook:value.outlook,side:value.side,select:value.select,observe:value.observe,operator:value.operator,
          threshold:value.threshold,explanation:proofHash([value.caseFor,value.counter,value.why])}:null});
        after=seal.at;
        if(selection.follow&&value)follow.set(arm,{value,seal:seal.digest});
        if(send)console.log("sealed",i+1,step,arm,attempts.length);
      }
    }
  }
  const root=proofHash(rows.map(r=>r.seal));
  if(send)append(end,{root,at:Date.now(),sessions:sessions.size});
  const completed=read(end);
  check(completed.root===root&&completed.at>=after&&completed.sessions===sessions.size,"batch digest");
  const compiled=rows.slice();
  const byArm=Object.fromEntries(order(name,0).map(arm=>[arm,summary(compiled.filter(x=>x.arm===arm))]));
  return {start,completed,route:fixed.route,total:summary(compiled),byArm,rows:compiled};
}

if(import.meta.main){
  const [mode,name,limit]=process.argv.slice(2);
  if(mode==="--register")register(name);
  else if(mode==="--send"){
    check(!limit||/^[1-6]$/.test(limit),"unregistered boundary");
    await collect(name,true,limit?Number(limit):starts.length);
  }else if(mode==="--audit"){
    const value=await collect(name,false),file=path(name+"-results.json");
    check(value,"no sealed choices");
    if(!existsSync(file))writeFileSync(file,JSON.stringify(value,null,2)+"\n",{flag:"wx",flush:true});
    check(same(read(file),JSON.parse(JSON.stringify(value))),"result changed");
    console.log(value.completed,value.total);
  }else throw Error("explicit mode required");
}
