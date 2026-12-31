import {z} from "zod";
import type {Bar,Mandate,Observation,Work} from "../../shared/agency.ts";
import type {Baseline,Opportunity,Payoff,CloseEvidence} from "../../shared/investment-opportunity.ts";
import {isDeepStrictEqual as equal} from "node:util";
import {visibleBars,volumeEvidence} from "./bar-evidence.ts";
import {proofHash} from "./independence.ts";
import {ROLE_IDS} from "./role-bindings.ts";
import {recallRestrictions} from "./recall-visibility.ts";

const token=z.string().trim().min(1).max(240);
const note=z.string().trim().min(1).max(1200);
const price=z.number().positive();
const fraction=z.number().min(0).max(1);
export const baselineSchema=z.strictObject({
  side:z.enum(["long","short"]),entry:price,stop:price,target:price,weight:fraction.positive(),
  until:z.int().positive(),holdBars:z.int().positive(),
  condition:z.strictObject({direction:z.enum(["above","below"]),price,
    volumeOver:z.number().min(0).optional(),buyerAbove:fraction.optional(),buyerBelow:fraction.optional()}),
});
export const ideaSchema=z.strictObject({id:token,version:z.int().nonnegative(),product:token,
  decision:z.enum(["wait","commit","act","update","abandon","invalidate"]),reason:note,learn:note,invalidIf:note,
  repricing:note.optional(),baseline:baselineSchema.optional()});
export type IdeaInput=z.infer<typeof ideaSchema>;
export const opportunityBrief=[
  "An observation is not an order. Research only. No live authority comes from this field.",
  "In a final report set opportunities:[] when no idea exists. If you see a directional opportunity, compare acting now, planning before a move, waiting for more information and passing. No trade quota.",
  "Return one item per open id in pending, even after the original test hits. Keep its id, product and version. A new idea uses id='new', version=0. One per product.",
  "Fields: id, version, product, decision (wait, commit, act, update, abandon, invalidate), reason, learn (what further evidence is worth waiting for versus lost price), invalidIf. Use commit for an advance research plan, act for your immediate investment choice at the stated acceptable entry, wait if extra information is worth the missed price. Only a separate proposal can request live review.",
  "New wait, act or commit requires a frozen alternative baseline:{side:long|short,entry,stop,target,weight:positive equity fraction,until:UTC seconds,holdBars,condition:{direction:above|below,price,volumeOver?,buyerAbove?,buyerBelow?}}. Trigger is a subsequent strict completed close with optional prior-20 volume ratio and buyer fraction gates. For act the gate is the alternative to acting now. Compare entry vs last close: net reward in bp = signed distance to target minus cost, loss = stop distance plus cost, break-even probability = loss / (net reward + loss). State the new evidence, downside and what would make this unattractive. Freeze price, size, exit and time before a result. Use an existing working plan unchanged. No new entry on unknown status.",
  "On wait or commit retain an existing baseline without resending it. Update only with a replacement baseline and repricing naming new facts. Explicitly abandon or invalidate with evidence. Never infer position or profit. Costs are estimates. Avoid deferring only because access is restricted."
].join(" ");

export function readIdeas(text:string):unknown{
  // Only read this extension from the same signed and validated final report.
  // Invalid entries stay local and do not force an entire turn to repeat.
  try{
    const raw=JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*/i,"").replace(/\s*\x60{3}$/,""));
    return raw?.kind==="report"?raw.opportunities:undefined;
  }catch{return undefined;}
}
export function quote(b:Baseline,at:number,cost:number):Payoff{
  const sign=b.side==="long"?1:-1;
  const netRewardBps=sign*(b.target-at)/at*10000-cost;
  const lossBps=sign*(at-b.stop)/at*10000+cost;
  const possible=lossBps>cost&&netRewardBps>0;
  return {price:at,costBps:cost,netRewardBps,lossBps,ratio:possible?netRewardBps/lossBps:null,
    riskOnEquityBps:Math.max(0,lossBps)*b.weight,
    breakEvenProbability:possible?lossBps/(lossBps+netRewardBps):null};
}
export function makeCase(product:string,bars:Bar[],asOf:number,interval:number,cost:number,stress:number,
  costBasis="research scenario, excludes funding",working:"clear"|"pending"|"unknown"="clear"){
  const rows=visibleBars(bars,asOf).filter(b=>b.t+interval===b.close_at&&Number.isFinite(b.c)&&b.c>0)
    .sort((a,b)=>a.close_at-b.close_at);
  const at=(t:number):CloseEvidence|undefined=>{
    const matches=rows.filter(row=>row.close_at===t);
    if(matches.length!==1)return;
    const b=matches[0];
    const volume=volumeEvidence(rows,interval,t,asOf)?.meanRatio??null;
    const buyer=b.taker_buy_ratio;
    return {close:b.c,closeAt:t,volume,buyer:buyer!=null&&buyer>=0&&buyer<=1?buyer:null,
      visibleAt:b.available_at};
  };
  const last=rows.at(-1);
  const latest=last && asOf-last.close_at<interval?at(last.close_at):undefined;
  return {product,asOf,interval,cost,stress,costBasis,working,close:latest?.close??null,
    closeAt:latest?.closeAt??null,volume:latest?.volume??null,buyer:latest?.buyer??null,rows,at};
}
type Market=ReturnType<typeof makeCase>;
export type ReviewContext={namespace:string;markets:Market[];pending:Opportunity[]};
function match(b:Baseline,p:CloseEvidence,m:Market):CloseEvidence|undefined|null{
  const {volumeOver,buyerBelow,buyerAbove,direction,price}=b.condition;
  if(!(direction==="above"?p.close>price:p.close<price))return null;
  const flow=buyerAbove!=null||buyerBelow!=null;
  if((volumeOver!=null&&p.volume==null)||(flow&&p.buyer==null))return;
  const visibleAt=Math.max(p.visibleAt,...m.rows.filter(row=>row.close_at<=p.closeAt&&
    row.close_at>=p.closeAt-(volumeOver!=null?20:0)*m.interval).map(row=>
      Math.max(row.available_at,flow&&row.close_at===p.closeAt?row.flow_available_at??Infinity:0)));
  if(visibleAt>b.until)return;
  return (volumeOver==null||p.volume!>volumeOver)&&(buyerAbove==null||p.buyer!>buyerAbove)&&
    (buyerBelow==null||p.buyer!<buyerBelow)?{...p,visibleAt}:null;
}
function inspect(old:Opportunity,m:Market):{gate:Opportunity["gate"];firstHit?:CloseEvidence}{
  const b=old.terms;
  if(!b)return {gate:"missing"};
  const from=old.frozenAt??old.asOf;
  const expired=m.asOf>=b.until;
  let firstHit=old.firstHit,missing=false;
  const start=Math.floor(from/m.interval)*m.interval+m.interval;
  // Only use complete bars subsequent to this frozen version, including gaps between scans.
  const end=Math.min(m.asOf,b.until);
  if(!firstHit&&m.interval>0){
    const oldest=m.rows.at(0)?.close_at??Infinity;
    missing=start<oldest&&start<=end;
    for(let t=Math.max(start,oldest);t<=end;t+=m.interval){
      const p=m.at(t),hit=p&&match(b,p,m);
      if(hit===undefined)missing=true;
      if(hit){firstHit=hit;break;}
    }
  }
  return {gate:expired?"expired":firstHit?"met":missing||m.close==null?"missing":
    m.closeAt!<=old.asOf?"unchanged":"missed",firstHit};
}
export const gateAt=(old:Opportunity,m:Market)=>inspect(old,m).gate;
function prices(m:Market,b?:Baseline){
  if(!b||m.close===null)return;
  const atEntry=quote(b,b.entry,m.cost),atClose=quote(b,m.close,m.cost),stress=quote(b,b.entry,m.stress);
  return {atClose,atEntry,stress,delayCostBps:atEntry.netRewardBps-atClose.netRewardBps,costBasis:m.costBasis};
}
function feasible(b:Baseline,m:Market){
  const sign=b.side==="long"?1:-1;
  const c=b.condition;
  return (b.entry-b.stop)*sign>0&&(b.target-b.entry)*sign>0&&b.until>m.asOf&&
    (c.buyerAbove??0)<(c.buyerBelow??1)&&
    [quote(b,b.entry,m.stress),quote(b,m.close??b.entry,m.cost),quote(b,b.entry,m.cost)]
      .every(q=>Object.values(q).every(x=>x===null||Number.isFinite(x)));
}
export function reviewIdeas(context:ReviewContext,raw:unknown){
  const {namespace,pending,markets}=context;
  const rows:Opportunity[]=[],errors:string[]=[];
  const items=Array.isArray(raw)?raw:[];
  if(!Array.isArray(raw))errors.push(raw===undefined?"missing_list":"invalid_list");
  const candidates=items.map(x=>ideaSchema.safeParse(x));
  const remaining=new Set(items.map((_,i)=>i));
  for(const market of markets){
    const {product,asOf}=market;
    const old=pending.find(v=>v.namespace===namespace&&v.product===product&&v.state!=="closed"&&v.asOf<=asOf);
    const indices=items.flatMap((r,i)=>r?.product===product?[i]:[]);
    if(!old&&!indices.length)continue;
    for(const n of indices)remaining.delete(n);
    const id=old?.id??proofHash([namespace,product,asOf]).slice(0,24);
    const {gate,firstHit}=old?inspect(old,market):{gate:"new" as const,firstHit:undefined};
    const issue=(why:string)=>{
      errors.push(why);
      rows.push({...old,id,product,namespace,asOf,version:old?.version??0,decision:"unresolved",
        state:old?.state??"evaluating",gate,firstHit,issue:why,pricing:prices(market,old?.terms),
        reason:old?.reason??"Incomplete idea",learn:old?.learn??"Request missing terms",invalidIf:old?.invalidIf??"Unknown"});
    };
    if(old&&gate==="expired"){
      rows.push({...old,asOf,gate,firstHit,decision:"invalidate",state:"closed",reason:"Frozen deadline elapsed.",
        pricing:prices(market,old.terms),issue:undefined});
      continue;
    }
    if(indices.length!==1){issue(indices.length?"duplicate_product":"missing_disposition");continue;}
    const result=candidates[indices[0]];
    if(!result.success){issue("malformed_idea");continue;}
    const v=result.data;
    if(v.id!==(old?.id??"new")||v.version!==(old?.version??0)){issue("stale_reference");continue;}
    const closing=v.decision==="abandon"||v.decision==="invalidate";
    const update=v.decision==="update";
    const baseline=v.baseline??old?.terms;
    if(!closing&&market.working!=="clear"&&(update||!old?.terms||v.decision==="act")){
      issue(market.working==="pending"?"reuse_working_plan":"working_status_unknown");continue;
    }
    if(update&&old&&(market.closeAt==null||market.closeAt<=old.asOf)){issue("fresh_close_required");continue;}
    if(update&&(!old||!v.repricing||!v.baseline||equal(v.baseline,old.terms))){issue("repricing_required");continue;}
    if(old?.terms&&v.baseline&&!update&&!equal(v.baseline,old.terms)){issue("implicit_replacement");continue;}
    if(old?.terms&&update&&old.terms.side!==baseline?.side){issue("close_before_reversal");continue;}
    if(!closing&&(!baseline||!feasible(baseline,market)||market.close===null)){issue("missing_or_invalid_baseline");continue;}
    if(v.baseline&&!feasible(v.baseline,market)){issue("invalid_terms");continue;}
    const version=old?old.version+(update||!old.terms&&!closing?1:0):1;
    rows.push({id,version,previousVersion:old?.version,product,namespace,asOf,decision:v.decision,
      state:closing?"closed":v.decision==="commit"||v.decision==="act"?"committed":"waiting",
      firstHit:update?undefined:firstHit,previousHit:update?firstHit:undefined,
      frozenAt:update||!old?.terms?asOf:old.frozenAt??old.asOf,
      previousPricing:update?prices(market,old?.terms):undefined,
      gate,reason:v.reason,learn:v.learn,invalidIf:v.invalidIf,repricing:v.repricing,
      terms:baseline,pricing:prices(market,baseline)});
  }
  for(const _ of remaining)errors.push("unrecognized_product");
  return {rows,errors};
}
export function atDecision(row:Opportunity,decisionMs:number):Opportunity{
  if(!row.terms||row.state==="closed")return row;
  const at=Math.floor(decisionMs/1000);
  const frozenAt=row.decision==="unresolved"||row.version===row.previousVersion
    ?row.frozenAt:Math.max(row.asOf,at);
  if(row.terms.until<=at)return {...row,frozenAt,decision:"invalidate",gate:"expired",state:"closed",
    reason:"Deadline elapsed by the time of the decision."};
  return {...row,frozenAt};
}
export function sourceScope(m:Mandate,w:Work,obs:Observation){
  const rev=m.revisions.find(x=>x.version===w.revision);
  if(!rev||rev.profile.agent!==ROLE_IDS.investChief||m.domain!=="investment"||w.once||w.revisit||
    w.scenario||w.stage||w.parent||w.trigger==="paper"||w.trigger==="ask"||w.riskReview||
    !obs.scope.pool||!obs.portfolio.accounts.length)return;
  const selected=obs.portfolio.execution_account_id??obs.accountGrant?.account_id??null;
  if(selected!==null&&(!obs.portfolio.accounts.some(a=>a.id===selected)||
    obs.accountGrant?.account_id!=null&&selected!==obs.accountGrant.account_id))return;
  return proofHash([m.id,m.owner,rev.profile.agent,w.revision,obs.scope.pool,obs.scope.interval,selected,
    obs.portfolio.accounts.map(x=>x.id).sort((a,b)=>a-b)]);
}
export function opportunityContext(m:Mandate,w:Work,o:Observation):ReviewContext|undefined{
  const namespace=sourceScope(m,w,o);
  if(!namespace)return;
  const markets=[...new Set(o.scope.products)].map(product=>{
    const x=o.instruments.find(i=>i.product.id===product);
    if(!x)return makeCase(product,[],o.as_of,o.scope.interval,18,44,undefined,"unknown");
    const existing=o.portfolio.orders?.some(item=>{
      if(!item||typeof item!=="object")return true;
      const order=item as Record<string,unknown>;
      return (!order.venue_symbol||order.venue_symbol===x.product.symbol)&&
        order.reduce_only!==true&&order.close_position!==true;
    });
    const working=existing?"pending":o.portfolio.status==="AVAILABLE"&&o.portfolio.orders?"clear":"unknown";
    const c=x.study_costs;
    const cost=c&&c.as_of<=o.as_of?2*(c.feeBps+c.slippageBps):
      o.scope.feeBps!=null&&o.scope.slippageBps!=null?2*(o.scope.feeBps+o.scope.slippageBps):null;
    const usable=cost!==null&&Number.isFinite(cost)&&cost>=0;
    return makeCase(x.product.id,x.data.bars??[],o.as_of,o.scope.interval,usable?cost:18,
      Math.max(44,usable?cost:18),usable?"study estimate, excludes funding":"research 18/44 bps, excludes funding",working);
  });
  if(!markets.length)return;
  const found=new Map<string,Opportunity>();
  const frozen=new Map<string,number>();
  const revoked=m.views.some(v=>v.opportunities?.length)?recallRestrictions(m,[m]).hidden:new Set<string>();
  const hide=new Set<string>();
  for(const v of m.views){
    if(v.revision!==w.revision||v.at>o.as_of*1000)continue;
    for(const row of v.opportunities??[]){
      if(row.namespace!==namespace||row.asOf>o.as_of)continue;
      if(v.withdrawn||revoked.has(v.work)||v.corrections?.some(c=>c.effect!=="same"))hide.add(row.id);
      // A close during inference belongs to neither a new test nor a newly priced version.
      // Subsequent dispositions keep the first signed time of this version.
      const key=row.id+"/"+row.version;
      const frozenAt=frozen.get(key)??Math.max(row.asOf,Math.floor(v.at/1000));
      frozen.set(key,frozenAt);
      found.set(row.product,{...row,frozenAt});
    }
  }
  const pending=[...found.values()].filter(row=>row.state!=="closed"&&!hide.has(row.id)&&
    markets.some(x=>x.product===row.product));
  return {namespace,markets,pending};
}
export function promptForIdeas(ctx:ReviewContext){
  return {instructions:opportunityBrief,markets:ctx.markets.map(({rows:_,at:__,...m})=>m),
    pending:ctx.pending.map(row=>{
      const {namespace:_,...old}=row;
      const market=ctx.markets.find(x=>x.product===old.product)!;
      return {...old,...inspect(row,market),pricing:prices(market,old.terms)};
    })};
}
