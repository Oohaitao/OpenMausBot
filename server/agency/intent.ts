import { z } from "zod";
import { positionIntents, type Holding, type Observation, type Risk } from "../../shared/agency.ts";
import { AnswerIssue } from "./correction.ts";

export const INTENT_PROTOCOL="position_v2";
const fixed=/^-?(?:0|[1-9][0-9]{0,11})(?:[.][0-9]{1,12})?$/;
const size=z.string().regex(fixed);
export const positionTarget=z.strictObject({
  product:z.string().min(1),intent:z.enum(positionIntents),
  stages:z.tuple([z.literal("close"),z.literal("open")]).optional(),
  quantity:size.optional(),weight:size.optional(),
  stop:z.number().positive().nullish().default(null),take_profit:z.number().positive().nullish(),
  exit:z.string(),
}).superRefine((t,ctx)=>{
  const reject=(field:string,message:string)=>ctx.addIssue({code:"custom",path:[field],message});
  if((t.intent==="reverse")!==!!t.stages)reject("stages","Only reverse requires stages [close, open].");
  if(t.intent==="close"){
    if(t.weight!==undefined || t.quantity!==undefined && !/^-?0(?:\.0+)?$/.test(t.quantity))
      reject("quantity","Close derives zero. Never supply a weight or nonzero size.");
  }else if(t.intent==="protect"){
    if(t.weight!==undefined || (t.stop==null && t.take_profit==null))
      reject("intent","Protection requires an explicit exit change and unchanged quantity.");
  }else if((t.quantity===undefined)===(t.weight===undefined) || /^-?0(?:\.0+)?$/.test(t.quantity??t.weight??"")){
    reject("quantity","Specify exactly one nonzero signed final quantity or weight as a decimal string.");
  }
});

// Older signed intents may contain this field. Preserve it for exact receipt
// comparisons without offering another loss budget to the model.
const recordedTarget=positionTarget.safeExtend({max_risk:z.number().min(0).max(1).nullish()});

// Evidence may use exponents. Convert a bounded decimal to integer units without
// rounding. 36 places cover native lots, prices and FX. Inputs remain capped at 12.
const SCALE=10n**36n;
const abs=(x:bigint)=>x<0n?-x:x;
function units(raw:unknown) {
  const text=typeof raw==="string"?raw:typeof raw==="number" && Number.isFinite(raw) &&
    (!Number.isInteger(raw) || Number.isSafeInteger(raw))?String(raw):"";
  const match=text.length<=96 && /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[Ee]([+-]?[0-9]{1,3}))?$/.exec(text);
  if(!match)throw Error("Invalid decimal evidence");
  const shift=36+Number(match[4]??0)-(match[3]?.length??0);
  if(shift<0 || shift>72)throw Error("Decimal evidence outside supported precision");
  return BigInt(match[1]+match[2]+(match[3]??"")) * 10n**BigInt(shift);
}
function plain(value:bigint){
  const n=abs(value);
  const fraction=String(n%SCALE).padStart(36,"0").replace(/0+$/,"");
  return (value<0n?"-":"")+String(n/SCALE)+(fraction?"."+fraction:"");
}
export function decimalEqual(a:unknown,b:unknown){
  try{return units(a)===units(b);}catch{return false;}
}
export function validDecimal(value:unknown){
  try{units(value);return true;}catch{return false;}
}
export function decimalLess(a:unknown,b:unknown){
  try{return units(a)<units(b);}catch{return false;}
}
export function positionEffect(before:string,target:string){
  const a=units(before), b=units(target);
  if(a===b)return a?"protect":"noop";
  if(!b)return "close";
  if(!a)return "open";
  if((a<0n)!==(b<0n))return "reverse";
  return abs(b)<abs(a)?"reduce":"increase";
}

type Instrument=Observation["instruments"][number];
type Row=Record<string,unknown>;
function requireFact(ok:unknown,reason:string):asserts ok {
  if(!ok)throw Error(reason);
}
function records(value:unknown):Row[]{
  requireFact(Array.isArray(value) && value.every(x=>x && typeof x==="object" &&
    typeof x.venue_symbol==="string" && x.venue_symbol),"Position or order coverage unavailable");
  return value;
}

export function heldPosition(obs:Observation,product:string) {
  const capital=obs.portfolio;
  const matches=obs.instruments.filter(i=>i.product.id===product);
  requireFact(matches.length===1 && obs.scope.products.includes(product),"Select one exact product from this observation");
  const item=matches[0], {venue,symbol}=item.product;
  const account=capital.execution_account_id;
  requireFact(venue && symbol && obs.scope.pool && capital.status==="AVAILABLE" && capital.pool===obs.scope.pool &&
    capital.venue===venue && (obs.accountGrant?.account_id??null)===(account??null) &&
    (account!=null?capital.accounts.filter(a=>a.id===account).length===1:capital.accounts.length===1),
    "Account, pool or venue unavailable or inconsistent");
  const positions=records(capital.positions).filter(p=>p.venue_symbol===symbol);
  const orders=records(capital.orders).filter(o=>o.venue_symbol===symbol);
  requireFact(positions.length<=1 && [...positions,...orders].every(row=>
    (row.venue==null || row.venue===venue) && (row.position_side==null || row.position_side==="BOTH")),
    "Reconcile ambiguous positions or orders before proposing a target");
  if(positions.length)requireFact(typeof positions[0].quantity==="string","Native position requires an exact signed quantity");
  return {item,orders,actual:positions.length?plain(units(positions[0].quantity)):"0"};
}

function priceAt(obs:Observation,item:Instrument) {
  const bar=item.data.bars?.at(-1), {product,quote}=item;
  requireFact(bar && bar.close_at>0 && bar.close_at<=bar.available_at && bar.available_at<=obs.as_of,
    "No closed price visible at the cutoff");
  if(!bar.source || bar.source===product.venue)return units(bar.c);
  const ticker=quote?.ticker;
  requireFact(quote?.venue===product.venue && quote.product===product.id && quote.currency===product.currency &&
    ticker && ticker.t>0 && ticker.t<=ticker.available_at && ticker.available_at<=obs.as_of,
    "Use this product's own venue quote at the original cutoff");
  return units(ticker.last_price);
}

function weightedSize(obs:Observation,item:Instrument,weight:string){
  const fx=item.fx as {quote_to_usd?:unknown;observed_at?:number}|null;
  requireFact(fx?.observed_at && fx.observed_at>0 && fx.observed_at<=obs.as_of,"FX unavailable at the cutoff");
  const equity=units(obs.portfolio.venue_reported_equity), price=priceAt(obs,item);
  const rate=units(fx.quote_to_usd), multiplier=units(item.product.multiplier);
  requireFact(price>0n && multiplier>0n && rate>0n && equity>0n && item.trading_terms?.step_size,
    "Weight requires verified equity, price, multiplier, FX and lot size");
  const numerator=units(weight)*equity*SCALE*SCALE, denominator=price*rate*multiplier;
  requireFact(numerator%denominator===0n,"Weight cannot be converted exactly. Reconsider with exact lots.");
  return numerator/denominator;
}

function protection(target:z.infer<typeof positionTarget>,held:bigint,final:bigint,orders:Row[]){
  if(!held || !final || (held<0n)!==(final<0n))return;
  const exits=orders.filter(o=>o.side===(held>0n?"SELL":"BUY") && (o.close_position===true || o.reduce_only===true));
  const stops=exits.filter(o=>o.order_type==="STOP_MARKET" || o.order_type==="STOP");
  const takes=exits.filter(o=>o.order_type==="TAKE_PROFIT" || o.order_type==="TAKE_PROFIT_MARKET");
  if(target.stop!=null)for(const stop of stops){
    requireFact((units(target.stop)-units(stop.trigger_price))*held>=0n,"Do not widen an existing stop");
  }
  if(target.intent!=="protect")return;
  const covers=(list:Row[],price?:number|null)=>list.some(o=>o.close_position===true &&
    (price==null || decimalEqual(o.trigger_price,price))) ||
    list.filter(o=>price==null || decimalEqual(o.trigger_price,price))
      .reduce((sum,o)=>sum+abs(units(o.quantity)),0n)>=abs(held);
  requireFact(target.stop!=null || covers(stops),"Stop coverage is not established");
  requireFact(target.stop!=null && !covers(stops,target.stop) || target.take_profit!=null && !covers(takes,target.take_profit),
    "Specify a real protection change without changing size");
}

export function canonicalTargets(obs:Observation,raw:readonly Holding[]){
  const symbols=new Set<string>();
  return raw.map((input,index)=>{
    try {
      const t=recordedTarget.parse(input);
      const {item,actual,orders}=heldPosition(obs,t.product);
      const symbol=item.product.symbol;
      requireFact(!symbols.has(symbol),"Duplicate target symbol");
      symbols.add(symbol);
      const held=units(actual);
      const value=t.intent==="close"?0n:t.weight!==undefined?weightedSize(obs,item,t.weight):
        t.intent==="protect" && t.quantity===undefined?held:units(t.quantity);
      const final=plain(value);
      requireFact(fixed.test(final),"Target exceeds supported decimal precision");
      const effect=positionEffect(actual,final);
      requireFact(effect===t.intent,"Intent conflicts with actual effect "+effect+". Reconsider the original objective.");
      const terms=item.trading_terms;
      if(terms?.step_size!=null){
        const step=units(terms.step_size);
        requireFact(step>0n && value%step===0n && held%step===0n,"Use exact venue lots without rounding");
      }
      if(value && terms?.tick_size!=null){
        const tick=units(terms.tick_size);
        requireFact(tick>0n && [t.stop,t.take_profit].every(p=>p==null || units(p)%tick===0n),
          "Use exact price ticks");
      }
      protection(t,held,value,orders);
      const target=t.weight===undefined?{...t,quantity:final}:t;
      return {actual,final,target};
    } catch(error) {
      const reason=error instanceof z.ZodError?"Explicit position intent and size required":(error as Error).message;
      throw new AnswerIssue("plan",reason,[],"plan","targets["+index+"]");
    }
  });
}

/** Compare both sides' calculations before the dispatch boundary, including the frozen price basis. */
export function assessAgreement(obs:Observation,expected:ReturnType<typeof canonicalTargets>,risk:Risk) {
  if(risk.intent_protocol!==INTENT_PROTOCOL || risk.version!=="portfolio/7" || risk.orders_sent!==0 ||
    !obs.id || risk.snapshot_id!==obs.id || !Array.isArray(risk.adjustments) || !expected.length ||
    risk.adjustments.length!==expected.length)return false;
  try {
    return expected.every(({actual,final,target:t},index)=>{
      const row=risk.adjustments[index], item=obs.instruments.find(i=>i.product.id===t.product)!;
      return row.product===t.product && row.intent===t.intent && row.effect===t.intent &&
        JSON.stringify(row.stages??null)===JSON.stringify(t.stages??null) &&
        decimalEqual(row.actual_quantity,actual) && decimalEqual(row.target_quantity,final) &&
        decimalEqual(row.estimate_quantity,final) && units(row.price)===priceAt(obs,item) && units(row.price)>0n &&
        (t.weight===undefined?row.weight==null:decimalEqual(t.weight,row.weight) &&
          decimalEqual(row.weight_equity_usd,obs.portfolio.venue_reported_equity)) &&
        (row.stop_price??null)===t.stop && (row.take_profit??null)===(t.take_profit??null) &&
        (row.max_risk_fraction??null)===(t.max_risk??null);
    });
  }catch{return false;}
}
