/** Execute one of the two explicitly added development windows. No holdout entry point. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,local,privateFolder,read,root,sha,store,config} from "./site.ts";
import {files} from "./learning_run.ts";
import {lock} from "./receipt.ts";
import {parseVerdict,disposition} from "./paired_review.ts";
import {calibrate,committed,drainPair,manifest,once,registration} from "./prospective.ts";
import {arm,comparison,guides} from "./extension_arms.ts";
import {dialogue,host} from "./extension_host.ts";
import {amendmentAt,preflight} from "./extension_preflight.ts";

const name="extension-pair",path=(key:string)=>join(root,key+".json");
export function requirePrevious(index:number){
  ensure(Number.isInteger(index) && (index===0 || index===1),"Development only");
  if(index===0)return;
  for(const suffix of ["paths","check","result","verdict"])committed("extension-1-"+suffix+".json");
  const previous=read(path("extension-1-verdict"));
  ensure(previous.index===0 && previous.disposition==="insufficient" && !previous.holdoutAuthorized &&
    previous.verdict.decision==="insufficient" && !previous.verdict.counterexample && !previous.verdict.supported &&
    previous.check===sha(path("extension-1-check")) && previous.result===sha(path("extension-1-result")) &&
    previous.registration===sha(path(name)),"No further development");
}

async function main(){
  const mode=process.argv[2],index=Number(process.argv[3])-1;
  ensure(["--register","--run","--judge"].includes(mode),"Invalid operation");
  requirePrevious(index);
  const calendar=read(path("extension-calendar"));
  committed("extension-calendar.json");
  ensure(calendar.development.length===2 && !calendar.holdoutAuthorized && calendar.N===12 && calendar.M===17,
    "Scope drift");
  const key="extension-"+(index+1);
  const source=amendmentAt(Date.parse(calendar.development[index])/1000);
  const check=read(path("extension-preflight"));
  ensure(check.policyVersion===calendar.policyVersion && source.lock===check.lock &&
    source.policyVersion===calendar.policyVersion && source.version===check.source &&
    check.scope===sha(path("extension-calendar")) && !check.holdoutAuthorized && !check.newCalls,"Input drift");
  if(mode==="--register"){
    ensure(index===0 && same(check,await preflight()),"Invalid preflight");
  }
  const extra=["extension_pair.ts","extension-calendar.json","extension-preflight.json","extension_calendar.py",
    "extension_context.py","extension-context.json","extension-proposal.json","extension-proposal-result.json",
    "extension-proposal-check.json","extension_proposal.py","extension_paths.py","extension_verify.py",
    "extension_receipts.py","paired_path.py","paired_receipts.py","paired_verify.py","learning_pair_verify.py",
    "paired_review.ts","paired_decision.ts","learning_pair_protocol.ts","prospective.ts","formation.ts",
    "trade_memory.ts","trade_memory.py","memory_audit.py","formation_verify.py","learning_attribution.py",
    "settlement.py","settlement_types.py","settlement_ref.py","learning-controls.json","score.py","score_reference.py",
    "guard.py","admission.py","quality-rejected.json","admission-rule.json","calendar.json","verify_plans.py"];
  const cost=calibrate();
  const plan={row:"P3.6-10",name,version:source.version,sourceDecision:source.source,field:"trigger",
    windows:calendar.development,holdoutAuthorized:false,initial:check.initial,route:config().route,lock:source.lock,
    policyVersion:source.policyVersion,tools:["read_minutes"],cost,
    guides:{reference:hash(guides.reference),final:hash(guides.final),review:hash(guides.review)},
    stages:["development_reference","development_trade","development_validation_review"],
    method:"Two independent arms with equal budgets and tools. At each own cutoff seal a private reference before the final decision. Only V2 final receives the source lesson. Only final actions advance a path. Keep prior executable facts and per-path completed trades, no old reasoning. No trade quotas or application quotas. Close and reconcile both arms before joint review.",
    attribution:"Check all applications, rejections and actual outcomes. Require an explicit application changing a valid same-cutoff short rebound submission or replacement from a rising close trigger to the exact conjunction in the lead's rule. Same instrument, level, size, bound, protection, expiration, exit and review conditions. Confirm observable context; do not impose fitted thresholds. No credit for a correction, unmatched setup, declaration, wording or random arm difference.",
    comparison:"For each linked change remove later instructions on both choices. Check triggering minute, following open, risk, nonfills, missed continuations, costs and outcomes. Track all contrary evidence. Require a supported retention consistent with the registered counterexample test and verified material change. Do not infer benefit from overall return.",
    handling:"Separate caps for each arm's reference and final stage. One rejected final correction per arm, same reference and cutoff. One format-only correction in the shared review. Abort on repeated rejection, unknown, drift or budget. Drain calls already sent and never retry an unknown. Only committed, verified inconclusive first window without counterexample permits the second. No replacements.",
    files:{...files(),...check.files,...manifest(extra)}};
  registration(name,plan,mode==="--register");
  if(mode==="--register"){console.log("Registered",calendar.development,cost);return;}
  if(mode==="--run"){
    await once(key,["v0","v2","v0-ref","v2-ref"].map(k=>key+"-"+k),async()=>{
      const [v0,v2]=await drainPair((id,signal)=>arm(key,index,id,cost.trade,plan.lock,signal,
        id==="v2"?source.lesson:undefined));
      store(join(privateFolder(key+"-session"),"paths.json"),{original:v0.record,revised:v2.record});
      store(path(key+"-paths"),{registration:sha(path(name)),index,version:source.version,
        v0:v0.evidence,v2:v2.evidence,holdoutAuthorized:false});
      console.log("Sealed both decision paths");
    });
    return;
  }
  const verified=read(path(key+"-check")),sealed=read(path(key+"-paths"));
  const session=join(local,key+"-session");
  const records=read(join(session,"paths.json"));
  ensure(verified.paths===sha(path(key+"-paths")) && !verified.holdoutAuthorized &&
    sealed.registration===sha(path(name)) && sealed.version===source.version && sealed.index===index &&
    hash(records.original)===sealed.v0.trading.reviewDigest && hash(records.revised)===sealed.v2.trading.reviewDigest &&
    sha(join(session,"analysis.json"))===verified.analysis,"Unverified paths");
  const analysis=read(join(session,"analysis.json"));
  const judgeName=key+"-judge";
  await once(judgeName,[judgeName],async()=>{
    const h=host(index);
    try{
      const end=await h.point(await closedChain(index,key,h,sealed.v0.trading.trace),"review");
      ensure(end.s && lock(end.s)===plan.lock && same(end.p,records.original),"No closed development review");
      const s=end.s;
      const d=dialogue(h,judgeName,s,cost.review,new AbortController().signal);
      let correction:object|undefined;
      for(;;){
        const q=comparison(s,{kind:"comparison",amendment:source.lesson,original:records.original,
          revised:records.revised,analysis,correction});
        ensure(q.guide===guides.review,"Review template drift");
        const {text,summary}=await d.ask(s,q);
        let verdict;
        try{verdict=parseVerdict(text);}
        catch{
          ensure(!correction,"Repeated review error");
          correction={rejected:text,instruction:"Correct format or language only. No substantive change."};
          continue;
        }
        const status=disposition(verdict,verified.firstLinked);
        store(path(key+"-result"),{registration:sha(path(name)),index,version:source.version,check:sha(path(key+"-check")),
          review:d.evidence(),receipt:summary.receipt,verdict,disposition:status,holdoutAuthorized:false});
        console.log("Review sealed",status,verdict);break;
      }
    }finally{await h.finish();}
  });
}
import type {Step} from "./trade_memory.ts";
import {readdirSync} from "node:fs";
async function closedChain(index:number,key:string,h:ReturnType<typeof host>,
  trace:{receipt:string;proof:string;n:number}[]){
  const folder=join(local,key+"-v0");
  const replies=new Map(readdirSync(folder).filter(x=>x.endsWith(".response")).map(x=>{
    const reply=read(join(folder,x)).reply;
    return [hash(reply),reply.text] as const;
  }));
  const chain:Step[]=[];
  let state=await h.point(chain);
  for(const row of trace){
    const text=replies.get(row.receipt);
    ensure(text && state.s && state.s.index===index && state.p.id && state.p.n===row.n,"Incomplete path");
    chain.push({id:state.p.id,at:state.p.summary.at,receipt:row.receipt,text});
    state=await h.point(chain);
    ensure(state.s && state.p.summary.proof===row.proof,"State drift");
  }
  ensure(state.s && !state.p.id && !state.p.summary.active,"Premature review");
  return chain;
}
if(import.meta.main)await main();
