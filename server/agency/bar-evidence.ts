import type {Bar} from "../../shared/agency.ts";

export function timedBars<T extends {close_at:number}>(rows:readonly T[]){
  return rows.map(b=>({...b,closedUTC:new Date(b.close_at*1000).toISOString()}));
}

export function visibleBars(bars:readonly Bar[],cutoff:number) {
  return bars.filter(b=>Number.isSafeInteger(b.close_at) && Number.isSafeInteger(b.available_at) &&
    b.t<b.close_at && b.close_at<=b.available_at && b.available_at<=cutoff).map(b=>{
    if(b.flow_available_at!=null && b.close_at<=b.flow_available_at && b.flow_available_at<=cutoff)return {...b};
    const row={...b};
    delete row.taker_buy_ratio;
    delete row.taker_buy_volume;
    delete row.taker_sell_volume;
    delete row.flow_available_at;
    return row;
  });
}

export function volumeEvidence(bars:readonly Bar[],interval:number,closeAt:number,cutoff:number){
  if(!Number.isSafeInteger(interval) || interval<=0 || !Number.isSafeInteger(closeAt) ||
    !Number.isSafeInteger(cutoff) || closeAt>cutoff)return;
  const byClose=new Map<number,Bar|null>();
  for(const b of visibleBars(bars,cutoff)){
    if(b.close_at<closeAt-20*interval || b.close_at>closeAt)continue;
    byClose.set(b.close_at,byClose.has(b.close_at)?null:b);
  }
  const last=byClose.get(closeAt);
  if(!last?.source || !last.quote_unit || last.t+interval!==closeAt || !Number.isFinite(last.v) || last.v<0)return;
  const prior:Bar[]=[];
  for(let n=1;n<=20;n++){
    const row=byClose.get(closeAt-n*interval);
    if(!row || row.t+interval!==row.close_at || row.source!==last.source || row.quote_unit!==last.quote_unit ||
      !Number.isFinite(row.v) || row.v<0)break;
    prior.push(row);
  }
  if(!prior.length || prior[0].v<=0 || !Number.isFinite(last.v/prior[0].v))return;
  const mean=prior.length===20?prior.reduce((n,b)=>n+b.v,0)/20:undefined;
  const meanRatio=mean && Number.isFinite(mean) && Number.isFinite(last.v/mean)?last.v/mean:undefined;
  return {closeAt,interval,volume:last.v,previous:prior[0].v,ratio:last.v/prior[0].v,
    mean,meanRatio,availableAt:Math.max(last.available_at,prior[0].available_at)};
}
