import {createHash} from "node:crypto";
import type {Knowledge, Mandate, MemoryEvidence, Observation, Report, Study} from "../../shared/agency.ts";
import {memoryStartMs} from "../memory-epoch.ts";
import {current,type Ledger} from "./ledger.ts";

export type Lesson={text:string; evidence:MemoryEvidence};
const hash=(input:unknown)=>createHash("sha256").update(JSON.stringify(input)).digest("hex");
const method=(s:Study)=>hash([s.product.id,s.interval,s.horizon_bars,s.method,s.method_version,s.experiment,
  s.fee_bps_per_side,s.slippage_bps_per_side,s.library]);
const adopted=(v:Report,ref:string)=>v.uses.some(u=>u.ref===ref && u.use==="adopt" && u.reason.trim());
const eligible=(m:Mandate,v:Report)=>v.at>=memoryStartMs && !v.scenario && !v.withdrawn &&
  !m.work.find(w=>w.id===v.work)?.revisit;
const distinct=(a:number[],b:number[])=>a.length===2 && b.length===2 && a[0]<a[1] && b[0]<b[1] && (a[1]<=b[0] || b[1]<=a[0]);

// A second split of the same series is never an independent test. Freeze the method before the new holdout.
export function independentStudy(s:Study,previous:Study[]) {
  const h=s.holdout;
  if(!s.sample_bounds || !s.holdout_ranges.length || s.at<memoryStartMs || !(Number(h.n)>=10) ||
    !(Number(h.after_fee_slippage)>0) || !(Number(h.psr)>=0.95) || s.unknowns.some(x=>x!=="FUNDING_SETTLEMENT_NOT_INCLUDED") ||
    !s.holdout_ranges.every(([start,end],i,ranges)=>start<end && (!i || ranges[i-1][1]<=start)))return;
  const from=s.holdout_ranges[0][0],to=s.holdout_ranges.at(-1)![1];
  if(!(Number(s.training.end)<=from && from<to && to<=s.sample_bounds[1]))return;
  const observed=previous.filter(p=>p.work!==s.work && p.at>=memoryStartMs && p.at<=s.at &&
    p.product.id===s.product.id && p.interval===s.interval);
  if(observed.some(p=>p.sample_bounds && !distinct([from,to],p.sample_bounds)))return;
  const prior=observed.filter(p=>p.at<s.at && method(s)===method(p));
  return prior.find(p=>p.parent!==s.parent && p.at<=from*1000 && p.sample_bounds && p.sample_bounds[1]<=from);
}

export function synthesize(k:Knowledge,all:Knowledge[]):Lesson|undefined {
  const e=k.evidence;
  if(k.state!=="committed" || k.withdrawn || k.reviewRequired || !k.remote)return;
  if(!e?.method || e.layer!=="LONG_TERM" || !e.window || !e.work || !e.boundary || !e.market || !e.interval)return;
  const sameScope=(a:Knowledge)=>a.state==="committed" && !a.withdrawn && !a.reviewRequired && !!a.remote && a.evidence?.domain===e.domain &&
    (e.domain==="shared" || a.entity===k.entity && a.evidence.product===e.product);
  const candidate=all.find(a=>sameScope(a) && a.id!==k.id && a.remote!==k.remote && a.evidence?.layer==="LONG_TERM" && a.evidence.method===e.method &&
    a.evidence.work && a.evidence.work!==e.work && a.evidence.window && distinct(a.evidence.window,e.window!) &&
    a.evidence.market===e.market && a.evidence.interval===e.interval && a.evidence.domain===e.domain);
  if(!candidate || all.some(a=>sameScope(a) && a.evidence?.layer==="DISTANT_TERM" && a.evidence.method===e.method &&
    a.evidence.interval===e.interval && a.evidence.market===e.market && a.evidence.domain===e.domain))return;
  return {text:"跨任务复验成立 · "+k.text+"。仅在原市场和周期内作为优先参考，证据失效即停用。",
    evidence:{...e,layer:"DISTANT_TERM",parents:[candidate.id,k.id],sources:[candidate.source,k.source]}};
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
      if(!view.snapshot || !eligible(other,view) || view.intent?.pool!==pool || !view.executions?.length)continue;
      const obs=ledger.read<Observation>(view.snapshot);
      if(obs.scope.pool!==pool || obs.as_of*1000<memoryStartMs)continue;
      const interval=obs.scope.interval,benchmark=obs.scope.slippageBps??0;
      const from=Math.floor(obs.as_of/interval)*interval;
      for(const notice of view.executions) {
        const ref="live-"+m.owner+"-"+notice.event;
        const parent=visible.find(k=>k.view===view.id && k.evidence?.domain==="account" && k.evidence.layer==="MEDIUM_TERM" &&
          k.evidence.sources.includes(ref));
        if(!parent || notice.event>event || notice.at<view.at)continue;
        for(const o of notice.result.orders){
          const fill=o.stopFill??o,side=o.stopFill?o.stopSide:o.side;
          const price=Number(o.stopFill?o.stop:o.reference);
          if((!o.stopFill && (!o.reduce || o.feePending)) || !fill.order || !fill.fees || !Object.keys(fill.fees).length ||
            !(Number(fill.quantity)>0 && Number(fill.average)>0 && price>0) || (side!=="BUY" && side!=="SELL"))continue;
          const products=obs.instruments.filter(i=>i.product.symbol===o.symbol && view.intent!.targets.some(t=>t.product===i.product.id));
          if(products.length!==1)continue;
          const {id:product,market}=products[0].product;
          const slip=(Number(fill.average)/price-1)*(side==="BUY"?10000:-10000);
          const kind=o.stopFill?"止损":"减仓";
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
    const boundary="仅用于同产品同方向的退出成本评估。流动性、下单方式或滑点基准变化时重新检验。";
    const costs={fees:holdout.map(r=>r.fees),adverseBps:holdout.map(r=>r.slip),benchmarkBps:last.benchmark};
    const validation={method:"exit-slippage/sign-v1",sample:5,probability:1/32};
    const text=last.product+" · "+last.interval+" 秒 · "+last.side+" "+last.kind+"。首次不利滑点后，随后五个独立窗口的滑点均超过 "+
      last.benchmark+" bp，均值 "+(costs.adverseBps.reduce((a,b)=>a+b,0)/5).toFixed(2)+" bp。手续费按成交原件另计。"+
      "截至 "+new Date(last.to*1000).toISOString()+"。"+boundary;
    results.push({text,evidence:{domain:"account",layer:"LONG_TERM",method:last.key,work:v.work,market:last.market,
      product:last.product,interval:last.interval,boundary,costs,validation,window:[holdout[0].from,last.to],
      sources:batch.map(r=>"live-"+m.owner+"-"+r.event),parents:batch.map(r=>r.parent.id)}});
  }
  return results;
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
    const boundary="成本变化、资金费率未覆盖或样本外优势消失时重新检验";
    result.push({text:market+" · "+s.product.symbol+" · "+s.interval+" 秒 · "+s.method+" "+s.method_version+
      "，持有 "+s.horizon_bars+" 根。独立留出 "+s.holdout.n+" 个样本，扣费与滑点后均值 "+s.holdout.after_fee_slippage+
      "，规则 "+JSON.stringify(s.experiment??s.method)+"。留出截止 "+new Date(s.holdout_ranges.at(-1)![1]*1000).toISOString()+"。"+boundary,
      evidence:{domain:"shared",layer:"LONG_TERM",work:v.work,method:method(s),market,interval:s.interval,boundary,
        sources:[prior.id,s.id,s.input],window:[s.holdout_ranges[0][0],s.holdout_ranges.at(-1)![1]]}});
  }
  for(const w of m.work.filter(w=>w.parent===v.work && w.state==="done" && w.artifact && adopted(v,w.id))){
    if(w.stage==="intelligence"){
      const info=ledger.read<import("../../shared/agency.ts").Intelligence>(w.artifact!);
      const corrected=info.items.find(i=>i.correction || i.correction_of);
      if(corrected)result.push({text:"宏观情报 · "+corrected.source_domain+" 已更正「"+corrected.title+
        "」。按首次可见时间复核原结论，不能把更正后的内容前移到原判断。",
        evidence:{domain:"shared",layer:"MEDIUM_TERM",sources:[corrected.source_url,corrected.id,w.artifact!],work:v.work}});
    }
    if(w.stage!=="skill")continue;
    const source=m.receipts.find(r=>r.work===w.id && r.status==="reused" && r.result===w.artifact)?.ref;
    const skill=source && tasks.flatMap(a=>a.skills??[]).find(s=>s.work===source && s.status==="available");
    if(!skill || skill.usage<2 || !skill.inputs || skill.at<memoryStartMs)continue;
    const sample=ledger.read<{dataset_hash:string}>(w.artifact!);
    const prior=tasks.flatMap(a=>a.work.filter(p=>p.stage==="skill" && p.state==="done" && p.artifact && p.parent!==v.work &&
      a.receipts.some(r=>r.work===p.id && r.status==="reused" && r.ref===source) &&
      a.views.some(x=>x.work===p.parent && eligible(a,x) && adopted(x,p.id)) &&
      ledger.read<{dataset_hash:string}>(p.artifact!).dataset_hash!==sample.dataset_hash));
    if(!prior.length)continue;
    const inputs=w.snapshot?ledger.read<Observation>(w.snapshot):obs;
    const rows=inputs.instruments.filter(i=>!w.context?.products.length || w.context.products.includes(i.product.id));
    const bars=rows.flatMap(i=>i.data.bars??[]);
    if(!bars.length)continue;
    const market=[...new Set(rows.map(i=>i.product.market))].sort().join("/");
    const boundary="输入字段、单位、代码版本或运行环境变化即重新验证";
    result.push({text:market+" · "+inputs.scope.interval+" 秒 · 技能版本 "+skill.source.slice(0,12)+
      " 在不同数据集完成计算并获采纳，依赖 "+skill.inputs.requiredFields.join("、")+
      "。样本截止 "+new Date(Math.max(...bars.map(b=>b.close_at))*1000).toISOString()+"。仅验证计算可用性，不代表盈利。"+boundary,
      evidence:{domain:"shared",layer:"LONG_TERM",method:hash([skill.source,skill.runtime,skill.signature]),work:v.work,
        market,interval:inputs.scope.interval,boundary,sources:[skill.work,prior[0].id,w.id],
        window:[Math.min(...bars.map(b=>b.t)),Math.max(...bars.map(b=>b.close_at))]}});
  }
  const repeats=m.receipts.filter(r=>r.work===v.work && r.kind==="tool" && r.status==="reused" &&
    r.result && m.work.some(w=>w.parent===v.work && w.id===r.ref && w.state==="done" && w.artifact===r.result));
  if(repeats.length && m.receipts.some(r=>r.work===v.work && r.kind==="model" && r.action.startsWith("负责人自纠"))) {
    result.push({text:"研究复盘 · "+interval+" 秒窗口内，重复请求了已有回执的研究并触发自纠。先核对原件，输入或问题变化时再补查。",
      evidence:{domain:"account",layer:"MEDIUM_TERM",work:v.work,interval,sources:[v.id,...repeats.map(r=>r.id)]}});
  }
  const previous=m.views.find(x=>x.id===v.previous);
  if(previous && (previous.outcome?.status==="MARKET_ONLY" || previous.signalReview?.status==="observed") && eligible(m,previous) &&
    v.assessments?.some(a=>a.result==="refuted" && (a.ref===previous.id || m.questions.find(q=>q.id===a.ref)?.view===previous.id)) &&
    v.uses.some(u=>u.ref===previous.id && u.use==="reject" && u.reason.trim())){
    result.push({text:"原假设被证伪 · "+previous.claim+"。反证 · "+v.uses.find(u=>u.ref===previous.id)!.reason,
      evidence:{domain:"account",layer:"MEDIUM_TERM",work:v.work,interval,sources:[previous.id,v.id],
        signals:previous.signalReview?.rows.map(r=>r.trigger)}});
  }
  return result;
}
