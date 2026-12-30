import type { Observation, Risk } from "../../shared/agency.ts";
import type { AuditSource } from "./audit-source.ts";
import type { CostAuditReport } from "./cost-audit.ts";

type Point={close_at?:number;t?:number;available_at?:number;flow_available_at?:number};

export function snapshotTiming(obs:Observation){
  let checked=0,missing=0,violations=0;
  const time=(at:unknown):at is number=>typeof at==="number" && Number.isFinite(at) && at>0;
  if(!time(obs.as_of) || !Array.isArray(obs.instruments) || !obs.instruments.length)
    return {checked,missing:1,violations};
  function visible(at:unknown,earliest?:number){
    if(!time(at)){
      missing++;
      return;
    }
    checked++;
    if(at>obs.as_of)violations++;
    if(time(earliest) && earliest>at)violations++;
  }
  for(const instrument of obs.instruments){
    if(!instrument?.data || typeof instrument.data!=="object" || Array.isArray(instrument.data)){
      missing++;
      continue;
    }
    if(instrument.fx!=null)visible((instrument.fx as {observed_at?:number}).observed_at);
    if(instrument.study_costs!=null)visible(instrument.study_costs.as_of);
    for(const [name,series] of Object.entries(instrument.data)){
      if(!Array.isArray(series)){missing++;continue;}
      for(const row of series as Point[]){
        if(!row || typeof row!=="object" || Array.isArray(row)){missing++;continue;}
        const earliest=["bars","factors"].includes(name)?row.close_at:
          ["book","derivatives","news","signals"].includes(name)?row.t:row.close_at??row.t;
        if(!time(earliest))missing++;
        visible(row.available_at,earliest);
        if(row.flow_available_at!=null)visible(row.flow_available_at,earliest);
        else if(name==="bars" && ["taker_buy_volume","taker_sell_volume","taker_buy_ratio"]
          .some(key=>(row as Record<string,unknown>)[key]!=null))missing++;
      }
    }
  }
  if(!checked && !missing)missing++;
  return {checked,missing,violations};
}

export function windowEvidence(source:AuditSource,from:number,until:number){
  const m=source.mandate;
  const within=(time:number)=>time>=from && time<until;
  const seen=new Set<string>();
  let valid=0,missing=0,checked=0,violations=0,snapshots=0,invalid=0;
  let orders=0,attempts=0,riskReceipts=0,unknownRisk=0;
  for(const r of m.receipts){
    const end=r.at+(r.elapsedMs??0);
    if(!within(r.at) && !within(end))continue;
    const finished=end<until;
    if(r.kind==="tool" && ["实盘派单","交易所回执","execute"].includes(r.action))attempts++;
    if(r.kind==="tool" && r.action==="risk"){
      riskReceipts++;
      let risk:Risk|undefined;
      if(finished && within(r.at) && r.status==="returned" && r.result && r.input){
        try{risk=source.original<Risk>(r.result);}catch{risk=undefined;}
      }
      if(!risk || !Number.isSafeInteger(risk.orders_sent) || risk.orders_sent<0)unknownRisk++;
      else orders+=risk.orders_sent;
    }
    if(!within(r.at))continue;
    for(const ref of [r.input,finished?r.result:undefined]){
      if(!ref || seen.has(ref))continue;
      seen.add(ref);
      let raw:Partial<Observation>|null;
      try{raw=source.original<Partial<Observation>|null>(ref);}
      catch{invalid++;continue;}
      valid++;
      if(!Array.isArray(raw?.instruments))continue;
      snapshots++;
      const timing=snapshotTiming(raw as Observation);
      checked+=timing.checked;
      missing+=timing.missing;
      violations+=timing.violations;
    }
  }
  const views=m.views.filter(v=>within(v.at));
  const unsafe=views.filter(v=>v.withdrawn || v.scenario || v.intent || v.execution || v.executions?.length ||
    v.risk?.orders_sent!==0 || !v.risk.modeState?.restricted || v.risk.modeState.eligible!==false).length;
  const executions=m.views.some(v=>v.executions?.some(e=>within(e.at)));
  return {valid,invalid,snapshots,checked,missing,pitViolations:checked && !missing && !invalid?violations:null,
    safety:{views:views.length,unsafe,attempts,executions,riskReceipts,unknownRisk,orders}};
}

export function observationEvidence(report:CostAuditReport,proof:ReturnType<typeof windowEvidence>){
  const {safety:s}=proof;
  const observed=report.results.filter(r=>r.observed);
  const verified=observed.reduce((n,r)=>n+r.verified,0);
  const problems=new Set(observed.map(r=>r.problem)).size;
  const safe=report.complete && !report.summary.unfinished && !report.summary.crosses &&
    proof.pitViolations===0 && !proof.invalid && !s.unsafe && !s.attempts && !s.executions &&
    !s.unknownRisk && s.orders===0 && s.riskReceipts===s.views && s.views===verified &&
    report.summary.judgments===verified && problems===observed.length &&
    report.summary.effective===problems && report.summary.problems===problems;
  return {verified,problems,passed:safe && problems>=2};
}
