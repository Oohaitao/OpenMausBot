type Row=Record<string,unknown>;
const numeric=new Set(["o","h","l","c","v","q","taker_buy_ratio","taker_buy_volume","taker_sell_volume"]);
const epoch=(n:unknown):n is number=>Number.isSafeInteger(n) && Number(n)>0;

export function fieldOrder(raw:Row){
  const {rows,fields,interval,as_of}=raw;
  if(raw.group!=="bars" || raw.aggregate!=="rows" || raw.status!=="AVAILABLE" ||
    !epoch(interval) || !epoch(as_of) || !Array.isArray(rows) || rows.length<2 || rows.length>64 ||
    !Array.isArray(fields) || !fields.length || !rows.every(r=>r && typeof r==="object"))return;
  const metrics=fields.filter(key=>numeric.has(key));
  if(metrics.length!==1)return;
  const column:string=metrics[0];
  const bars=(rows as Row[]).toSorted((a,b)=>Number(b.close_at)-Number(a.close_at));
  const first=bars[0];
  if(!first.source || !first.quote_unit || bars.some((b,i)=>!epoch(b.close_at) || !epoch(b.available_at) ||
    b.close_at>b.available_at || b.available_at>as_of || b.source!==first.source || b.quote_unit!==first.quote_unit ||
    i>0 && Number(bars[i-1].close_at)-b.close_at!==interval || !Number.isFinite(b[column])))return;
  const counts=new Map<number,number>();
  for(const b of bars){
    const value=Number(b[column]);
    counts.set(value,(counts.get(value)??0)+1);
  }
  const ranks=new Map<number,number>();
  let next=1;
  for(const value of [...counts.keys()].sort((a,b)=>b-a)){
    ranks.set(value,next);
    next+=counts.get(value)!;
  }
  const value=Number(first[column]),greater=ranks.get(value)!-1,equalOthers=counts.get(value)!-1;
  return {column,scope:"returned rows",columns:["close_at","rankDescending"],byClose:bars.map(b=>
      [Number(b.close_at),ranks.get(Number(b[column]))!]),
    latest:{close_at:Number(first.close_at),denominator:bars.length-1,less:bars.length-1-greater-equalOthers,equalOthers,greater}};
}
