// Read-only review of actual business requests. No provider, tool execution or current decisions.
import {isDeepStrictEqual as same} from "node:util";
import {resolve} from "node:path";
import {auditSource} from "../../../server/agency/audit-source.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {auditPrograms,programDataset,programResultMatches} from "../../../server/agency/program-evidence.ts";
import {ROLE_IDS} from "../../../server/agency/role-bindings.ts";
import type {Observation,Receipt,SkillInput,Study,Work} from "../../../shared/agency.ts";
import {requireProof as check} from "../p3/native.ts";
import {sha} from "../p3/register.ts";
import {horizon,iso,path,read} from "./partition.ts";

const cutoff=horizon*1000;
const originalCode="b31832244fb7ab34f8755322da8b231c12f38947dd54113c3d27d3f10c0ba90c";
type Input={model:string;tools?:{name:string}[]};
type Reply={text?:string;toolCalls?:{name:string;arguments:string}[]};
type Output=Record<string,unknown>&{code_hash:string;dataset_hash:string;result_hash:string;
  input:string;as_of:number;status:string;result:Record<string,unknown>};
type Request={action:string;strategy_name:string;params?:unknown;start_utc:string;end_utc:string;window_label:string};
type Report=Request&{trade_count:number;gross_pnl_usdt:number;commission_usdt:number;
  funding_usdt:number;estimated_slippage_usdt:number;net_pnl_usdt:number};
const distinct=(a:unknown[])=>new Set(a).size;
const tally=(a:string[])=>Object.fromEntries([...new Set(a)].map(key=>[key,a.filter(x=>x===key).length]));

function history(){
  const file=process.env.OMB_L4_AUDIT_DB;
  check(file&&process.env.GBRAIN_INTERNAL_READ_ONLY==="true","read-only mandate required");
  const {mandate:m,original:load}=auditSource(file);
  const views=m.views.filter(v=>v.at<cutoff&&!v.withdrawn&&!v.scenario);
  const excluded=new Set(m.views.filter(v=>v.at<cutoff&&(v.withdrawn||v.scenario||
    m.knowledge.some(k=>k.view===v.id&&(k.withdrawn||k.reviewRequired)))).map(v=>v.work));
  for(const r of m.receipts)if(r.at<cutoff&&r.recallSuppressed)excluded.add(r.work);
  for(const w of m.work)if(w.at<cutoff&&w.scenario)excluded.add(w.id);
  const works=m.work.filter(w=>w.at<cutoff&&!excluded.has(w.id)&&(!w.parent||!excluded.has(w.parent)));
  const byId=new Map(works.map(w=>[w.id,w]));
  const rows=m.receipts.filter(r=>r.at<cutoff&&r.at+(r.elapsedMs??0)<cutoff&&byId.has(r.work)&&!r.recallSuppressed);
  const models=rows.filter(r=>r.kind==="model"&&r.source==="api"&&r.trigger!=="intake"&&r.input);
  const view=(w:Work)=>views.find(v=>v.work===w.parent);
  const version=(w:Work)=>view(w)?m.views.indexOf(view(w)!)+1:null;
  const stance=(w:Work)=>view(w)?.uses.find(u=>u.ref===w.id&&u.reason.trim())?.use;
  const trigger=(w:Work)=>{const p=byId.get(w.parent!);return p?.trigger??p?.wake?.kind??"unclassified";};
  const tools=(w:Work)=>rows.filter(r=>r.kind==="tool"&&r.work===w.id&&r.status==="returned");
  const replies=(w:Work)=>models.filter(r=>r.work===w.parent&&r.result&&r.status==="received"&&r.at<=w.at)
    .flatMap(r=>(load<Reply>(r.result!).toolCalls??[]).filter(c=>c.name===w.inputs?.kind)
      .map(c=>({r,args:JSON.parse(c.arguments)})));
  const received=(w:Work)=>models.some(r=>r.work===w.parent&&r.at>=w.finished!&&
    JSON.stringify(load(r.input!)).includes(w.id));
  const declared=(r:Receipt)=>load<Input>(r.input!).tools??[];
  const programs=works.filter(w=>w.stage==="program");
  const final=programs.filter(w=>w.state==="done"&&w.finished!<cutoff);
  return {m,load,views,works,rows,models,programs,final,view,version,trigger,tools,stance,replies,received,declared};
}

export function leadSample(){
  // Private numeric projection for an independent Python calculation. Never run retained user/model code.
  const {load,final,version,replies,tools,stance,received}=history();
  const jobs=final.filter(w=>version(w)===362);
  check(jobs.length===1,"ambiguous study");
  const w=jobs[0],out=load<Output>(w.artifact!),obs=load<Observation>(w.snapshot!);
  const calls=tools(w),args=load<{snapshot:string;code:string;inputs:SkillInput;product?:string}>(calls[0].input!);
  check(calls.length===1&&calls[0].result===w.artifact&&args.snapshot===w.snapshot&&
    args.code===w.inputs?.code&&sha(args.code)===originalCode&&out.code_hash===originalCode&&
    replies(w).some(x=>x.args.code===args.code)&&received(w)&&stance(w)==="adopt"&&
    programDataset(obs,args.inputs,args.product).digest===out.dataset_hash&&out.input===obs.id&&out.as_of===obs.as_of&&
    obs.as_of*1000<=w.at&&out.status==="COMPLETED","source not verified");
  const instrument=obs.instruments[0],raw=instrument.data.bars;
  check(obs.instruments.length===1&&obs.scope.interval===900&&instrument.product.venue==="binance"&&
    instrument.product.symbol==="BTCUSDT"&&instrument.product.kind==="PERPETUAL"&&raw?.length===120,"wrong sample");
  const bars=raw.map((b,i)=>{
    check(b.close_at===b.t+900&&(!i||b.t===raw[i-1].close_at)&&b.close_at<=obs.as_of&&
      b.available_at<=obs.as_of&&b.flow_available_at!=null&&b.flow_available_at<=obs.as_of&&
      b.c>0&&b.v>0&&b.taker_buy_ratio!=null&&b.taker_buy_volume!=null&&
      Math.abs(b.taker_buy_ratio-b.taker_buy_volume/b.v)<1e-6,"incomplete input");
    return [b.close_at,b.c,b.v,b.taker_buy_ratio];
  });
  return {bars,expected:out.result,expectedHash:out.result_hash};
}

export function leadResearch(){
  const {m,load,views,works,rows,models,programs,final,view,version,trigger,tools,stance,replies,received,declared}=history();
  const computed=final.map(w=>{
    const out=load<Output>(w.artifact!),obs=load<Observation>(w.snapshot!),calls=tools(w);
    const input=load<{code:string;snapshot:string}>(calls[0].input!);
    check(calls.length===1&&calls[0].result===w.artifact&&input.code===w.inputs?.code&&
      sha(input.code)===out.code_hash&&input.snapshot===w.snapshot&&out.status==="COMPLETED"&&
      proofHash(out)===w.artifact&&obs.as_of*1000<=w.at,"unbound program");
    const authored=replies(w).some(({args})=>args.code===input.code||
        (w.inputs?.fromMethod&&args.fromMethod===w.inputs.fromMethod));
    return {code:out.code_hash,independent:out.independent_validation===true,authored,
      trigger:trigger(w),
      link:!!view(w),stance:stance(w),prior:!!w.inputs?.fromMethod,
      bars:Math.max(...obs.instruments.map(i=>i.data.bars?.length??0)),
      cost:obs.scope.feeBps!=null&&obs.scope.slippageBps!=null};
  });
  const failures=programs.filter(w=>w.artifact&&w.state!=="done"&&tools(w).some(t=>t.result===w.artifact))
    .map(w=>load<Output>(w.artifact!));
  check(failures.every(out=>out.status==="FAILED")&&programs.length===final.length+failures.length+
    programs.filter(w=>!w.artifact).length,"unclassified jobs");
  const sample=final.find(j=>version(j)===362);
  const skills=(m.skills??[]).filter(s=>s.at<cutoff);
  check(sample&&skills.some(s=>s.work===sample.id&&s.source===originalCode),"missing skill record");
  const saved=load<Output>(sample.artifact!);
  const supplied=load<{inputs:SkillInput;product?:string}>(tools(sample)[0].input!);
  const freezes=rows.filter(r=>r.action==="冻结研究方法"&&r.result);
  const observed=auditPrograms(m,freezes,load);
  const studies=works.filter(w=>w.stage==="research"&&w.finished!<cutoff).map(w=>{
    const s=load<Study&{cost_roundtrip:number|null;independent_validation:boolean;out_of_time:boolean}>(w.artifact!);
    const {kind,...params}=w.inputs!;
    const r=tools(w);
    check(kind==="study"&&r.length===1&&s.work===w.id&&s.at<cutoff&&
      same(load(r[0].input!),{...w.inputs,snapshot:w.snapshot})&&
      replies(w).some(c=>same(c.args,params))&&received(w),"untraced study");
    const result=load<Record<string,unknown>>(r[0].result!);
    check(Object.keys(result).every(k=>same(result[k],s[k as keyof typeof s])),"study result diverged");
    return {version:version(w),trigger:trigger(w),method:s.method,train:s.training.n,test:s.holdout.n,
      overlapping:s.overlapping,costKnown:s.cost_roundtrip!=null,independent:s.independent_validation,
      outOfTime:s.out_of_time,unknowns:s.unknowns};
  });
  const sim=works.filter(w=>w.stage==="nautilus_sim"&&w.finished!<cutoff);
  const request=(w:Work)=>w.inputs!.request as Request;
  const prior:{start:number;end:number;research:boolean}[]=[];
  const backtests=sim.filter(w=>request(w).action==="backtest").sort((a,b)=>a.at-b.at).map(w=>{
    const args=request(w),out=load<{status:number;reply:Report}>(w.artifact!),a=out.reply;
    const r=tools(w),call=replies(w).filter(c=>same(c.args,args));
    check(r.length===1&&r[0].result===w.artifact&&same(load(r[0].input!),args)&&call.length===1&&
      out.status===200&&a.start_utc===args.start_utc&&a.end_utc===args.end_utc&&
      a.strategy_name===args.strategy_name&&a.strategy_name==="breakout_volume_stop","untraced backtest");
    const start=Date.parse(args.start_utc),end=Date.parse(args.end_utc);
    check(start<end&&end<=w.at&&Number.isSafeInteger(a.trade_count),"bad simulated interval");
    const covered=(research:boolean)=>{
      let n=0;
      for(let t=start;t<end;t+=60000)
        if(prior.some(p=>(p.research||!research)&&t>=p.start&&t<p.end))n++;
      return n;
    };
    const item={version:version(w),trigger:trigger(w),window:args.window_label,minutes:(end-start)/60000,
      priorOverlapMinutes:covered(false),priorResearchMinutes:covered(true),
      templateOffered:declared(call[0].r).some(t=>t.name==="nautilus_sim"&&JSON.stringify(t).includes(a.strategy_name)),
      customParameters:!!args.params,returnedToLead:received(w),use:stance(w),trades:a.trade_count,
      reportedNetSign:Math.sign(a.net_pnl_usdt),separateSlip:a.estimated_slippage_usdt>0,
      netMatchesGrossLessCommissionAndFunding:
        Math.abs(a.net_pnl_usdt-(a.gross_pnl_usdt-a.commission_usdt-a.funding_usdt))<1e-6};
    prior.push({start,end,research:args.window_label==="research_window"});
    return item;
  });
  const route=read(path("partition.json")).route;
  const actual=models.filter(r=>r.agent===ROLE_IDS.investChief&&r.model?.model===route.model&&
    sha(r.model!.instanceId)===route.instance&&(r.model!.effort??r.model!.variant)===route.effort);
  const offered=actual.map(r=>declared(r).map(t=>t.name));
  const completed=actual.filter(r=>r.status==="received");
  const actions=completed.flatMap(r=>{
    const result=load<Reply>(r.result!);
    if(result.toolCalls?.length)return result.toolCalls.map(c=>c.name);
    const a=JSON.parse(result.text!);
    return a.kind==="parallel"?a.jobs.map((j:{kind:string})=>j.kind):[a.kind];
  });
  const topics=(m.topicHistory??[]).filter(t=>t.updated<cutoff);
  return {throughExclusive:iso(horizon),views:views.length,scope:"Historical diagnosis only. No new inference, execution or promotion.",
    topics:{entries:topics.length,distinct:distinct(topics.map(t=>t.id)),
      withHypothesisAndCounter:topics.filter(t=>t.hypothesis&&t.counter).length},
    programs:{jobs:programs.length,completed:computed.length,failed:failures.length,
      errors:tally(failures.map(x=>String(x.error))),withoutResult:programs.filter(w=>!w.artifact).length,
      codes:distinct(computed.map(x=>x.code)),maxBars:Math.max(...computed.map(x=>x.bars)),
      parentTriggers:tally(computed.map(x=>x.trigger)),
      withSnapshotCosts:computed.filter(x=>x.cost).length,verifiedIndependent:computed.filter(x=>x.independent).length,
      invoked:computed.filter(x=>x.authored).length,linkedToReport:computed.filter(x=>x.link).length,
      invokedAndLinked:computed.filter(x=>x.authored&&x.link).length,adopted:computed.filter(x=>x.stance==="adopt").length,
      fromMethod:computed.filter(x=>x.prior).length},
    freezes:{...observed,criteria:[...new Set(freezes.map(r=>load<{criterion:string}>(r.result!).criterion))]},
    skills:{recorded:skills.length,runs:works.filter(w=>w.stage==="skill").length,
      sourceVersion:version(sample),code:originalCode,toolInputMatches:
        programDataset(load(sample.snapshot!),supplied.inputs,supplied.product).digest===saved.dataset_hash,
      legacyResultMatchesCurrentVerifier:programResultMatches(saved),
      laterReportReferences:views.filter(v=>v.at>view(sample)!.at&&v.uses.some(u=>u.ref===sample.id||u.ref===view(sample)!.id)).length},
    studies,simulation:tally(sim.map(w=>request(w).action+"/"+w.state)),backtests,
    route:{model:route.model,driver:route.driver,effort:route.effort,independentModelReports:actual.filter(r=>r.actualModel).length,
      requests:actual.length,jobs:distinct(actual.map(r=>r.work)),withProgramAndStudy:offered.filter(t=>t.includes("program")&&t.includes("study")).length,
      directSimulation:offered.filter(t=>t.includes("nautilus_sim")).length,
      programOrStudy:actions.filter(x=>["program","study","skill"].includes(x)).length,actions:tally(actions),
      received:completed.length,receivedWithCache:completed.filter(r=>(r.usage?.cachedInput??0)>0).length,
      failures:actual.length-completed.length,missingUsage:actual.filter(r=>!r.usage).length,
      usage:actual.reduce((s,r)=>s+(r.usage?.input??0)+(r.usage?.output??0),0),
      cachedPart:actual.reduce((s,r)=>s+(r.usage?.cachedInput??0),0)}};
}
if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename)
  console.log(JSON.stringify(leadResearch(),null,2));
