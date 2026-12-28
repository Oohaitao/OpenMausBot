import {createHash} from "node:crypto";
import type {Knowledge, Mandate, MemoryEvidence, Observation, Report, Study, Work} from "../../shared/agency.ts";
import {memoryStartMs} from "../memory-epoch.ts";
import {current,type Ledger} from "./ledger.ts";
import { studyMethod as method } from "./method-proof.ts";

export type Lesson={text:string; evidence:MemoryEvidence; samples?:[string,string]};
const hash=(input:unknown)=>createHash("sha256").update(JSON.stringify(input)).digest("hex");
const adopted=(v:Report,ref:string)=>v.uses.some(u=>u.ref===ref && u.use==="adopt" && u.reason.trim());
const eligible=(m:Mandate,v:Report)=>v.at>=memoryStartMs && !v.scenario && !v.withdrawn &&
  !m.work.find(w=>w.id===v.work)?.revisit;
const distinct=(a:number[],b:number[])=>a.length===2 && b.length===2 && a[0]<a[1] && b[0]<b[1] && (a[1]<=b[0] || b[1]<=a[0]);

// A second split of the same series is never an independent test. Freeze the method before the new holdout.
export function independentStudy(s:Study,previous:Study[]) {
  const h=s.holdout;
  if(!s.sample_bounds || !s.holdout_ranges.length || s.at<memoryStartMs || !(Number(h.n)>=10) ||
    ![h.n,h.after_fee_slippage,h.psr].every(n=>Number.isFinite(Number(n))) || Number(h.psr)>1 ||
    !Number.isInteger(Number(h.n)) || s.cost_evidence && (s.cost_evidence.as_of*1000>s.at || s.cost_evidence.realized!==false) ||
    !(Number(h.after_fee_slippage)>0) || !(Number(h.psr)>=0.95) || s.unknowns.some(x=>x!=="FUNDING_SETTLEMENT_NOT_INCLUDED") ||
    !s.holdout_ranges.every(([start,end],i,ranges)=>start<end && (!i || ranges[i-1][1]<=start)))return;
  const from=s.holdout_ranges[0][0],to=s.holdout_ranges.at(-1)![1];
  if(!(s.sample_bounds[0]<=Number(s.training.end) && Number(s.training.end)<=from && from<to &&
    to<=s.sample_bounds[1] && to*1000<=s.at))return;
  const observed=previous.filter(p=>p.work!==s.work && p.at>=memoryStartMs && p.at<=s.at &&
    p.product.id===s.product.id && p.interval===s.interval);
  if(observed.some(p=>p.sample_bounds && !distinct([from,to],p.sample_bounds)))return;
  const prior=observed.filter(p=>p.at<s.at && method(s)===method(p));
  return prior.find(p=>p.parent!==s.parent && (!s.questionId || p.questionId!==s.questionId) &&
    (!s.input || !!p.input && p.input!==s.input) && p.at<=from*1000 && p.sample_bounds && p.sample_bounds[1]<=from);
}

export function synthesize(k:Knowledge,all:Knowledge[]):Lesson|undefined {
  const e=k.evidence;
  if(k.state!=="committed" || k.withdrawn || k.reviewRequired || !k.remote)return;
  if(!e?.method || e.layer!=="LONG_TERM" || !e.window || !e.work || !e.boundary || !e.market || !e.interval)return;
  const sameScope=(a:Knowledge)=>a.state==="committed" && !a.withdrawn && !a.reviewRequired && !!a.remote && a.evidence?.domain===e.domain &&
    (e.domain==="shared" || a.entity===k.entity && a.evidence.product===e.product);
  // The fixed method can be shared. The observations supporting the two validations cannot.
  const inputs=new Set(e.validationSources??e.sources);
  if(!inputs.size)return;
  const replication=e.replication;
  const independent=(a:Knowledge)=>{
    const prior=a.evidence?.replication;
    if(!replication && !prior)return true;
    if(!prior || !replication || a.at>=k.at || !a.evidence?.window || a.evidence.window[1]>e.window![0])return false;
    return [prior,replication].every(p=>p.first!==p.second && new Set(p.roots).size===2 && new Set(p.basis).size===2) &&
      !prior.roots.some(root=>replication.roots.includes(root)) && !prior.basis.some(ref=>replication.basis.includes(ref));
  };
  const candidate=all.find(a=>sameScope(a) && independent(a) && a.id!==k.id && a.remote!==k.remote && a.evidence?.layer==="LONG_TERM" && a.evidence.method===e.method &&
    a.evidence.work && a.evidence.work!==e.work && a.evidence.window && distinct(a.evidence.window,e.window!) &&
    a.evidence.sources.length && !(a.evidence.validationSources??a.evidence.sources).some(ref=>inputs.has(ref)) &&
    a.evidence.market===e.market && a.evidence.interval===e.interval && a.evidence.domain===e.domain);
  if(!candidate || all.some(a=>sameScope(a) && a.evidence?.layer==="DISTANT_TERM" && a.evidence.method===e.method &&
    a.evidence.interval===e.interval && a.evidence.market===e.market && a.evidence.domain===e.domain))return;
  return {text:"Replicated across independent tasks. "+k.text+" Apply only to the original market and interval while evidence remains valid.",
    evidence:{...e,replication:undefined,layer:"DISTANT_TERM",parents:[candidate.id,k.id],sources:[candidate.source,k.source],
      validationSources:[...(candidate.evidence!.validationSources??candidate.evidence!.sources),...inputs]}};
}

type Sample={from:number;to:number;work:string;event:number;order:string;slip:number;fees:Record<string,string>;
  benchmark:number;product:string;market:string;interval:number;kind:string;side:string;key:string;parent:Knowledge};

// Predetermine the sign test and non-overlapping groups. The first receipt
// raises the question; all five later independent exits must confirm it.
export function executionLessons(ledger:Ledger,m:Mandate,v:Report,event:number,visible:Knowledge[]):Lesson[] {
  const groups=new Map<string,Sample[]>();
  const pool=current(m).profile.market?.pool;
  if(!pool || !eligible(m,v))return [];
  for(const other of ledger.all()){
    if(other.domain!=="investment" || other.owner!==m.owner)continue;
    for(const view of other.views) {
      if(!view.snapshot || !eligible(other,view) || view.intent?.pool!==pool || !view.executions?.length ||
         view.risk?.accountGrant?.account_id!==v.risk?.accountGrant?.account_id)continue;
      const obs=ledger.read<Observation>(view.snapshot);
      if(obs.scope.pool!==pool || obs.as_of*1000<memoryStartMs)continue;
      const interval=obs.scope.interval,benchmark=obs.scope.slippageBps;
      if(benchmark==null)continue;
      const from=Math.floor(obs.as_of/interval)*interval;
      for(const notice of view.executions) {
        const ref="live-"+m.owner+"-"+notice.event;
        const parent=visible.find(k=>k.view===view.id && k.evidence?.domain==="account" && k.evidence.layer==="MEDIUM_TERM" &&
          k.evidence.sources.includes(ref));
        if(!parent || notice.event>event || notice.at<view.at)continue;
        for(const o of notice.result.orders){
          const exit=o.stopFill??o.takeFill,fill=exit??o,side=exit?o.stopSide:o.side;
          const price=Number(o.stopFill?o.stop:o.takeFill?o.takeProfit:o.reference);
          if((!exit && (!o.reduce || o.feePending)) || !fill.order || !fill.fees || !Object.keys(fill.fees).length ||
            !(Number(fill.quantity)>0 && Number(fill.average)>0 && price>0) || (side!=="BUY" && side!=="SELL"))continue;
          const products=obs.instruments.filter(i=>i.product.symbol===o.symbol && view.intent!.targets.some(t=>t.product===i.product.id));
          if(products.length!==1)continue;
          const {id:product,market}=products[0].product;
          const slip=(Number(fill.average)/price-1)*(side==="BUY"?10000:-10000);
          const kind=o.stopFill?"止损":o.takeFill?"止盈":"减仓";
          const key=hash(["exit-slippage/sign-v1",product,interval,kind,side,benchmark]);
          const rows=groups.get(key)??[];
          rows.push({key,from,to:Math.max(from+1,Math.ceil(notice.at/1000)),event:notice.event,work:view.work,
            product,market,interval,kind,side,benchmark,order:fill.order,slip,fees:fill.fees,parent});
          groups.set(key,rows);
        }
      }
    }
  }
  const results:Lesson[]=[];
  for(const rows of groups.values()) {
    const independent:Sample[]=[];
    for(const row of rows.sort((a,b)=>a.event-b.event)) {
      if(independent.some(r=>r.order===row.order || r.work===row.work || r.to>row.from))continue;
      independent.push(row);
    }
    const last=independent.at(-1);
    if(!last || last.event!==event || last.work!==v.work || independent.length%6)continue;
    const batch=independent.slice(-6),holdout=batch.slice(1);
    if(!batch.every(r=>Number.isFinite(r.slip) && r.slip>r.benchmark))continue;
    const boundary="Recheck exit costs if liquidity, execution or the slippage baseline changes. Same instrument and direction only.";
    const costs={fees:holdout.map(r=>r.fees),adverseBps:holdout.map(r=>r.slip),benchmarkBps:last.benchmark};
    const validation={method:"exit-slippage/sign-v1",sample:5,probability:1/32};
    const text=last.product+" · "+last.interval+"s · "+last.side+" "+(last.kind==="止损"?"stop":last.kind==="止盈"?"take profit":"reduction")+
      ". After adverse slippage the next five independent windows exceeded "+last.benchmark+" bp. Mean "+
      (costs.adverseBps.reduce((a,b)=>a+b,0)/5).toFixed(2)+" bp. Fees recorded separately. Through "+
      new Date(last.to*1000).toISOString()+". "+boundary;
    results.push({text,evidence:{domain:"account",layer:"LONG_TERM",method:last.key,work:v.work,market:last.market,
      product:last.product,interval:last.interval,boundary,costs,validation,window:[holdout[0].from,last.to],
      sources:batch.map(r=>"live-"+m.owner+"-"+r.event),parents:batch.map(r=>r.parent.id)}});
  }
  return results;
}

function skillSample(ledger:Ledger,w:Work) {
  if(!w.artifact || !w.snapshot)return;
  const sample=ledger.read<{dataset_hash:string}>(w.artifact);
  const snapshot=ledger.read<Observation>(w.snapshot);
  const rows=snapshot.instruments.filter(i=>!w.context?.products.length || w.context.products.includes(i.product.id));
  const bars=rows.flatMap(i=>i.data.bars??[]);
  if(!bars.length || !sample.dataset_hash)return;
  const from=Math.min(...bars.map(b=>b.t)),to=Math.max(...bars.map(b=>b.close_at));
  if(!(from<to && to<=snapshot.as_of))return;
  return {work:w.id,hash:sample.dataset_hash,from,to,interval:snapshot.scope.interval,
    market:[...new Set(rows.map(i=>i.product.market))].sort().join("/")};
}

export function learned(ledger:Ledger,m:Mandate,v:Report,obs:Observation):Lesson[] {
  if(!eligible(m,v))return [];
  const result:Lesson[]=[];
  const tasks=ledger.all().filter(a=>a.owner===m.owner && a.domain==="investment");
  const studies=tasks.flatMap(a=>a.studies);
  const interval=obs.scope.interval;
  for(const s of m.studies.filter(s=>s.parent===v.work && adopted(v,s.work))){
    const prior=independentStudy(s,studies);
    if(!prior)continue;
    const market=s.product.market;
    const boundary=(s.cost_evidence?.slippage_source==="entry_deviation_stress_per_side"?"Adverse entry-tolerance stress on each side, not realized slippage. ":"")+"Revalidate if costs change, funding is missing or the holdout edge disappears.";
    result.push({samples:[prior.work,s.work],text:market+" · "+s.product.symbol+" · "+s.interval+"s · "+s.method+" "+s.method_version+
      ". Horizon "+s.horizon_bars+" bars. Independent holdout n="+s.holdout.n+", mean net of fees and slippage "+s.holdout.after_fee_slippage+
      ". Rule "+JSON.stringify(s.experiment??s.method)+". Through "+new Date(s.holdout_ranges.at(-1)![1]*1000).toISOString()+". "+boundary,
      evidence:{domain:"shared",layer:"LONG_TERM",work:v.work,method:method(s),market,interval:s.interval,boundary,
        sources:[prior.id,s.id,s.input],validationSources:[s.id,s.input],window:[s.holdout_ranges[0][0],s.holdout_ranges.at(-1)![1]]}});
  }
  for(const w of m.work.filter(w=>w.parent===v.work && w.state==="done" && w.artifact && adopted(v,w.id))){
    if(w.stage==="intelligence"){
      const info=ledger.read<import("../../shared/agency.ts").Intelligence>(w.artifact!);
      const corrected=info.items.find(i=>i.correction || i.correction_of);
      if(corrected)result.push({text:"Source correction at "+corrected.source_domain+" ("+corrected.id+
        "). Reassess the original conclusion using first-visible timestamps. Never backdate the correction.",
        evidence:{domain:"shared",layer:"MEDIUM_TERM",sources:[corrected.source_url,corrected.id,w.artifact!],work:v.work}});
    }
    if(w.stage!=="skill")continue;
    const source=m.receipts.find(r=>r.work===w.id && r.status==="reused" && r.result===w.artifact)?.ref;
    const skill=source && tasks.flatMap(a=>a.skills??[]).find(s=>s.work===source && s.status==="available");
    if(!skill || skill.usage<2 || !skill.inputs || skill.at<memoryStartMs)continue;
    const sample=skillSample(ledger,w);
    if(!sample)continue;
    const {market,interval:period}=sample;
    const prior=tasks.flatMap(a=>a.work.filter(p=>p.stage==="skill" && p.state==="done" && p.artifact && p.parent!==v.work &&
      a.receipts.some(r=>r.work===p.id && r.status==="reused" && r.ref===source && r.result===p.artifact) &&
      a.views.some(x=>x.work===p.parent && x.at<v.at && eligible(a,x) && adopted(x,p.id))))
      .map(p=>skillSample(ledger,p)).filter(p=>!!p && p.hash!==sample.hash && p.to<=sample.from &&
        p.market===market && p.interval===period).sort((a,b)=>b!.to-a!.to)[0];
    if(!prior)continue;
    const boundary="Revalidate on field, unit, code or environment changes.";
    result.push({samples:[prior.work,w.id],text:market+" · "+period+"s · skill version "+skill.source.slice(0,12)+
      " ran on distinct datasets and was adopted. Required fields "+skill.inputs.requiredFields.join(", ")+
      ". Data through "+new Date(sample.to*1000).toISOString()+". Computational evidence only. Profitability unknown. "+boundary,
      evidence:{domain:"shared",layer:"LONG_TERM",method:hash([skill.source,skill.runtime,skill.signature]),work:v.work,
        market,interval:period,boundary,sources:[skill.work,prior.work,w.id],
        validationSources:[prior.hash,sample.hash],window:[prior.from,sample.to]}});
  }
  const repeats=m.receipts.filter(r=>r.work===v.work && r.kind==="tool" && r.status==="reused" &&
    r.result && m.work.some(w=>w.parent===v.work && w.id===r.ref && w.state==="done" && w.artifact===r.result));
  if(repeats.length && m.receipts.some(r=>r.work===v.work && r.kind==="model" && r.action.startsWith("负责人自纠"))) {
    result.push({text:"Repeated an already completed request in a "+interval+"s research window and had to self-correct. Check receipts before repeating research with unchanged inputs.",
      evidence:{domain:"account",layer:"MEDIUM_TERM",work:v.work,interval,sources:[v.id,...repeats.map(r=>r.id)]}});
  }
  return result;
}
