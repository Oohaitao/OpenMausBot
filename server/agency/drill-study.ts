import type {ManualDrill, Observation, Study} from "../../shared/agency.ts";
import {timedBars,visibleBars} from "./bar-evidence.ts";
import {proofHash} from "./independence.ts";
import type {Host} from "./host.ts";
import type {Job} from "./reasoning.ts";

export function drillBars<T extends {t?:number;close_at:number;available_at:number;flow_available_at?:number}>(rows:readonly T[]){
  return timedBars(rows).map(({t,closedUTC,close_at,available_at,flow_available_at,...row})=>({
    closedUTC,close_at,availableUTC:new Date(available_at*1000).toISOString(),available_at,
    flow_available_at,flowAvailableUTC:flow_available_at && flow_available_at!==available_at?
      new Date(flow_available_at*1000).toISOString():undefined,opened_at:t,...row,
  }));
}

export function studyInput(obs:Observation,id:string,cutoff:number,effect:ManualDrill["effect"]){
  const item=obs.instruments.find(i=>i.product.id===id);
  const {interval,products,include,feeBps,slippageBps}=obs.scope;
  if(!item || !include.includes("bars") || !products.includes(id) || !Number.isSafeInteger(cutoff) ||
      cutoff>obs.as_of || item.error)return;
  const {market,venue,symbol,kind,currency,base}=item.product;
  const bars=visibleBars(item.data.bars??[],cutoff);
  if(!bars.length || bars.some((b,i)=>b.t+interval!==b.close_at || i>0 && b.t<bars[i-1].close_at ||
    b.source!==bars[0].source || b.quote_unit!==bars[0].quote_unit || !Number.isFinite(b.c) || b.c<=0))return;
  const derivatives=effect==="hide_one_source" || !include.includes("derivatives")?[]:
    (item.data.derivatives??[]).flatMap(d=>{
      const {t,available_at,source,open_interest,funding_rate}=d as {t:number;available_at:number;source:string;open_interest?:number;funding_rate?:number};
      return Number.isSafeInteger(t) && Number.isSafeInteger(available_at) && t<=available_at && available_at<=cutoff?
        [{t,available_at,source,open_interest,funding_rate}]:[];
    });
  const costs=item.study_costs;
  const study_costs=costs && costs.as_of>0 && costs.as_of<=cutoff && effect!=="hide_one_source" ? {
    feeBps:costs.feeBps,slippageBps:costs.slippageBps,as_of:costs.as_of,realized:false,
    fee_source:costs.fee_source,slippage_source:costs.slippage_source}:undefined;
  const requested=item.requested;
  const gaps=bars.reduce((n,b,i)=>n+Number(i>0 && b.t!==bars[i-1].close_at),Math.max(0,requested-bars.length));
  const input={as_of:cutoff,scope:{interval,feeBps,slippageBps,products:[id]},instruments:[{
    product:{id,market,venue,symbol,kind,currency,base},data:{bars,derivatives},study_costs,requested,gaps}]};
  return {...input,id:proofHash(input)};
}

type Result=Study & {design:{split_at:number;as_of:number;split:string};realized_profit:null;independent_validation:boolean};
type Operation=Extract<Job,{kind:"study"}>;

export async function runStudy(run:ManualDrill,obs:Observation,job:Operation,host:Pick<Host,"tool">){
  if(job.source || job.sourceMode==="later" || run.volumeClose!=null || job.horizon>2000 ||
    (job.method==="experiment")!==!!job.experiment || (job.experiment?.and?.length??0)>4)
    return {status:"INVALID_STUDY_SCOPE"};
  const snapshot=studyInput(obs,job.product,run.cutoff,run.effect);
  if(!snapshot)return {status:"NO_VISIBLE_ROWS"};
  const bars=snapshot.instruments[0].data.bars;
  const boundary=bars[Math.floor(bars.length*7/10)].t;
  const raw=await host.tool<Result>(run.operator,"study",{...job,question:"Frozen diagnostic",snapshot});
  const {product,input,method,method_version,horizon_bars,interval,library,training,holdout,holdout_ranges,
    design,unknowns,sample_bounds,fee_bps_per_side,slippage_bps_per_side}=raw;
  const missingCost=fee_bps_per_side==null || slippage_bps_per_side==null;
  const {scope,instruments:[item]}=snapshot;
  const fee=scope.feeBps??item.study_costs?.feeBps??null;
  const slip=scope.slippageBps??item.study_costs?.slippageBps??null;
  if(fee_bps_per_side!==fee || slippage_bps_per_side!==slip ||
    missingCost && (!unknowns.includes("FEE_OR_SLIPPAGE_UNKNOWN") ||
      training.after_fee_slippage!=null || holdout.after_fee_slippage!=null) ||
    item.product.kind==="PERPETUAL" && !unknowns.includes("FUNDING_SETTLEMENT_NOT_INCLUDED") ||
    !Number.isSafeInteger(training.n) || !Number.isSafeInteger(holdout.n) ||
    !method_version || Number(holdout.n)<10 && !unknowns.includes("SHORT_HOLDOUT") ||
    product.id!==job.product || input!==snapshot.id || interval!==obs.scope.interval || method!==job.method ||
    horizon_bars!==job.horizon || design.as_of!==run.cutoff || design.split!=="chronological_70_30" ||
    design.split_at!==boundary || sample_bounds?.[0]!==bars[0].t || sample_bounds[1]!==bars.at(-1)!.close_at ||
    raw.realized_profit!==null || raw.independent_validation!==false ||
    (Number(training.n)>0 && !(Number(training.end)<=boundary)) || holdout_ranges.length!==holdout.n ||
    holdout_ranges.some(([start,end],i)=>!(start>boundary && end>start && end<=run.cutoff) ||
      i>0 && holdout_ranges[i-1][1]>start))return {status:"INVALID_STUDY_RESULT"};
  return {status:"AVAILABLE",as_of:run.cutoff,product:{id:product.id},input,method,method_version,horizon_bars,interval,
    library,training,holdout,holdout_ranges,design,unknowns,sample_bounds,fee_bps_per_side,slippage_bps_per_side,
    diagnosticOnly:true,independent_validation:false,realized_profit:null};
}
