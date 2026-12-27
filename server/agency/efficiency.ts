import type { InferenceSpend, Efficiency, EfficiencyWindow, Mandate, Receipt, Report, Work } from "../../shared/agency.ts";

import { accounting, requestKey } from "./accounting.ts";

export function triggerOf(w:Work) {
  if(w.trigger)return w.trigger;
  if(w.stage)return w.stage;
  if(w.wake)return w.wake.kind;
  const source=w.event.split(":")[0];
  return ["due","risk","reserve","reserve-expired","scan","telegram","intake"].includes(source)?source:"owner";
}

export const lightTools=new Set(["evidence","fields","memory_search","memory_read","intelligence"]);
export function routineWork(m:Mandate,w:Work){
  return !w.once && !w.revisit && !w.scenario && ["scan","condition","bar","price"].includes(triggerOf(w)) &&
    !w.researchQuestion && !m.work.some(c=>c.parent===w.id && c.stage==="memory_search" && c.inputs?.complex===true) &&
    !m.questions.some(q=>q.event==="plan:"+w.id && !q.disposition) &&
    !m.topics?.some(t=>t.work===w.id && t.status==="active") &&
    !m.work.some(c=>c.parent===w.id && c.stage && !lightTools.has(c.stage));
}

type Outcome="solved"|"progress"|"wait"|"unchanged"|"unresolved"|"other";
type Sample={outcome?:Outcome;m:Mandate;w:Work;v?:Report;calls:Receipt[];results:number;tokens:number|null};
function windowOf(rows:Sample[]):EfficiencyWindow{
  const results=rows.reduce((n,row)=>n+row.results,0);
  const measured=rows.every(row=>row.tokens!=null);
  const judgments=rows.filter(row=>row.v).length;
  const count=(kind:Outcome)=>rows.filter(row=>row.outcome===kind).length;
  const calls=rows.flatMap(s=>s.calls);
  const stages=rows.flatMap(({w,m})=>m.work.filter(t=>t.parent===w.id));
  const durations=rows.flatMap(({calls,v})=>v && v.at>=calls[0].at?[v.at-calls[0].at]:[]).sort((a,b)=>a-b);
  const middle=Math.floor(durations.length/2);
  const elapsedMedianMs=durations.length?(durations[middle]+durations[Math.ceil(durations.length/2)-1])/2:null;
  return {requests:calls.length,unknownUsage:calls.filter(r=>r.usage?.cachedInput==null ||
      r.usageStatus==="partial" || r.usageStatus==="unavailable").length,
    manualResumes:rows.reduce((n,s)=>n+s.m.receipts.filter(r=>r.work===s.w.id && r.action==="本人要求续做").length,0),
    scripts:stages.filter(t=>t.stage==="program").length,fields:stages.filter(t=>t.stage==="fields").length,
    elapsedMedianMs,judgments,perJudgment:measured && judgments?Math.round(rows.reduce((n,r)=>n+(r.tokens??0),0)/judgments):null,
    waits:count("wait"),progress:count("progress"),unchanged:count("unchanged"),inconclusive:count("unresolved"),
    works:rows.length,results,perResult:measured && results?Math.round(
      rows.reduce((sum,row)=>sum+(row.tokens??0),0)/results):null,
    failures:rows.filter(row=>row.w.state==="blocked" || row.w.state==="unknown").length,
    withEvidence:rows.filter(row=>row.v?.uses.length).length,
    counterexamples:rows.filter(row=>row.v?.counter?.trim()).length,
    risks:rows.filter(row=>row.v?.risk?.orders_sent===0).length,
    reviewed:rows.filter(row=>row.v?.outcome?.status==="MARKET_ONLY" || row.v?.signalReview?.status==="observed").length,
    since:rows[0].calls[0].at,until:rows.at(-1)!.calls[0].at};
}

// 自查与页面使用同一分组口径。模型实例相同，也不能混用不同模型和推理强度。
export function comparisonKey(m:Mandate,w:Work,calls:Pick<Receipt,"source"|"model"|"actualModel">[]){
  const scope=w.context!;
  const profile=m.revisions.find(v=>v.version===w.revision)?.profile;
  const models=new Set(calls.map(r=>JSON.stringify([r.source,r.model?.instanceId,r.model?.model,
    r.actualModel && r.actualModel!==r.model?.model?r.actualModel:undefined,r.model?.effort,r.model?.variant])));
  return JSON.stringify([m.owner,profile?.agent,profile?.style,profile?.executionPolicy,w.assessmentScope??profile?.assessmentScope,
    scope.pool,triggerOf(w),!!w.once,!!w.observationOnly,w.researchMode,scope.interval,scope.lookback,scope.feeBps,scope.slippageBps,
    scope.products.toSorted(),scope.include.toSorted(),scope.required.toSorted(),[...models].sort()]);
}

// Match like work only. Count unsuccessful work as cost, and show quality
// separately. No new inference, replay or extrapolation to fill a window.
function compare(samples:Sample[],only?:string):Efficiency["comparisons"]{
  const groups=new Map<string,Sample[]>();
  for(const s of samples){
    const {w,calls}=s,scope=w.context;
    if(!scope || w.revisit || w.scenario || !calls.length || s.m.views.some(v=>v.work===w.id && v.withdrawn))continue;
    const key=comparisonKey(s.m,w,calls);
    if(only && key!==only)continue;
    const group=groups.get(key)??[];
    group.push(s);groups.set(key,group);
  }
  return [...groups.values()].map(group=>{
    group.sort((a,b)=>a.calls[0].at-b.calls[0].at);
    const {m,w,v,calls}=group.at(-1)!;
    const size=Math.min(10,Math.max(1,Math.floor(group.length/2)));
    return {pool:w.context!.pool,trigger:triggerOf(w),mode:w.researchMode??"unknown",
      model:[...new Set(calls.map(r=>[r.model?.model??"未知",r.model?.effort??r.model?.variant,
        r.actualModel && r.actualModel!==r.model?.model?"→ "+r.actualModel:undefined].filter(Boolean).join(" ")))].join(" / "),
      products:w.context!.products.length,interval:w.context!.interval,example:{work:w.id,mandate:m.id,view:v?.id},
      prior:group.length>=2?windowOf(group.slice(-2*size,-size)):undefined,current:windowOf(group.slice(-size))};
  }).sort((a,b)=>b.current.until-a.current.until);
}

// Count receipt references once. Missing usage is observable, never an estimate of zero.
const quarterHour=900_000;
function spend(rows:Receipt[]):InferenceSpend{
  const out:InferenceSpend={requests:rows.length,unknown:0,input:0,output:0,cacheReports:0,cachedInput:0,calls:{}};
  for(const row of rows){
    const key=[row.source??"unknown",row.trigger??"unknown",row.actualModel??row.model?.model??"unknown"].join("/");
    out.calls[key]=(out.calls[key]??0)+1;
    const u=row.usage;
    if(!u || row.usageStatus==="unavailable" || row.usageStatus==="partial")out.unknown++;
    if(!u || row.usageStatus==="unavailable")continue;
    out.input+=u.input;out.output+=u.output;
    if(u.cachedInput!=null){out.cacheReports++;out.cachedInput=(out.cachedInput??0)+Math.min(u.input,Math.max(0,u.cachedInput));}
  }
  if(out.unknown || out.cacheReports!==rows.length)out.cachedInput=null;
  return out;
}

export function efficiency(list:Mandate[],only?:string):Efficiency & {accounting?:ReturnType<typeof accounting>} {
  const groups=new Map<string,Efficiency["groups"][number]>();
  const seen=new Set<string>(), solved=new Set<string>();
  const samples:Sample[]=[];
  // Bucket by completion, not by the time the monitor was armed. A work can span several windows.
  const end=Math.floor(Date.now()/quarterHour)*quarterHour;
  const recentWindows=Array.from({length:96},(_,i)=>({start:end-i*quarterHour,rows:[] as Receipt[],works:new Set<string>(),judgments:0}));
  const slot=(at:number)=>recentWindows[(end-Math.floor(at/quarterHour)*quarterHour)/quarterHour];
  let replays=0,resumeCalls=0,judgments=0,progress=0,waits=0,unchanged=0,inconclusive=0,unresolved=0,failedWork=0;
  let requests=0,reported=0,cacheReports=0,input=0,output=0,reused=0,retries=0,failures=0;
  let cached:number|null=0;
  for(const m of list){
    const work=new Map(m.work.map(w=>[w.id,w]));
    const byWork=new Map<string,number>(), partial=new Set<string>();
    const resultCounts=new Map<string,number>();
    const calls=new Map<string,Receipt[]>();
    const resume=new Set<string>();
    const outcomes=new Map<string,Outcome>();
    const lastWait=new Map<string,string>();
    failedWork+=m.work.filter(w=>!w.stage && ["unknown","blocked"].includes(w.state)).length;
    unresolved+=m.questions.filter(q=>!q.disposition && !q.mergedInto).length;
    for(const v of m.views){
      const w=work.get(v.work);
      if(v.withdrawn || v.scenario || w?.revisit)continue;
      judgments++;
      const bucket=slot(v.at);if(bucket)bucket.judgments++;
      let outcome:Outcome="other";
      const before=solved.size;
      if(v.uses.length && v.action!=="unresolved"){
        for(const q of m.questions){
          if(q.answer!==v.id || q.state!=="answered" || q.mergedInto)continue;
          // 整体继续等待时，只计算有独立依据、明确处置的其他问题。
          if(v.action==="wait" && (q.id===w?.question || !q.reason?.trim() || !q.refs?.length))continue;
          solved.add(m.id+"/"+q.id);
        }
      }
      const resolved=solved.size-before;
      if(resolved)resultCounts.set(v.work,(resultCounts.get(v.work)??0)+resolved);
      if(v.action==="wait" && v.uses.length && v.next.kind!=="none" && v.next.reason?.trim()){
        const key=JSON.stringify([m.id,v.revision,w?.topic,w?.context?.products.toSorted(),v.next.product]);
        const mark=JSON.stringify([v.claim?.trim(),v.counter?.trim(),v.invalidation?.trim(),v.next.kind,v.next.rule,v.next.and,v.next.price,v.next.direction]);
        if(lastWait.get(key)===mark){unchanged++;outcome="unchanged";}
        else {waits++;outcome="wait";}
        lastWait.set(key,mark);
      } else if(v.action==="unresolved"){
        // 更新课题不等于解决证据缺口。未决判断按次数计，未结问题仍按原问题计。
        inconclusive++;outcome="unresolved";
      } else if(resolved){
        outcome="solved";
      } else if(v.uses.length && (m.topicHistory?.some(t=>t.work===v.work) ||
          m.work.some(a=>a.parent===v.work && a.state==="done" && a.artifact && v.uses.some(u=>u.ref===a.id)))){
        progress++;outcome="progress";
      }
      outcomes.set(v.work,outcome);
    }
    for(const row of m.receipts){
      if(row.status==="reused")reused++;
      if(row.action==="本人要求续做"){retries++;resume.add(row.work);}
      if(row.kind==="event" && row.action==="保存判断" && resume.delete(row.work) &&
          calls.get(row.work)?.some(c=>c.work===row.work && c.status==="received" && c.result)){
        // Older ledgers did not carry a replay marker. The stored model answer
        // followed by a saved view without an intervening call is sufficient.
        replays++;
        if(!m.receipts.some(r=>r.work===row.work && r.action==="沿用原答复"))reused++;
      }
      if(row.kind!=="model")continue;
      const key=requestKey(m,row);
      if(seen.has(key))continue;
      seen.add(key);
      const w=work.get(row.work);
      const trigger=row.trigger??(w?triggerOf(w):"unknown");
      const source=row.source??"unknown", model=row.model?.model??"unknown", actualModel=row.actualModel;
      const instance=row.model?.instanceId,effort=row.model?.effort??row.model?.variant;
      const groupKey=JSON.stringify([source,instance,model,actualModel,effort,trigger]);
      const group=groups.get(groupKey)??{source,instance,model,actualModel,effort,trigger,failures:0,
        requests:0,reported:0,cacheReports:0,input:0,output:0,cached:0};
      groups.set(groupKey,group);
      group.requests++; requests++;
      if(!["received","requested","done"].includes(row.status)){failures++;group.failures++;}
      const root=w?.parent??row.work;
      const bucket=slot(row.at+(row.elapsedMs??0));
      if(bucket && row.status!=="requested"){bucket.rows.push(row);bucket.works.add(root);}
      if(resume.delete(row.work))resumeCalls++;
      const entries=calls.get(root)??[];entries.push(row);calls.set(root,entries);
      if(row.usage?.cachedInput==null || row.usageStatus==="unavailable" || row.usageStatus==="partial"){
        cached=null;group.cached=null;
      }else{cacheReports++;group.cacheReports++;}
      if(!row.usage || row.usageStatus==="unavailable"){partial.add(root);continue;}
      const u=row.usage;
      if(u.cachedInput==null)partial.add(root);
      if(row.usageStatus==="partial")partial.add(root);
      else {reported++;group.reported++;}
      const hit=Math.max(0,Math.min(u.input,u.cachedInput??0));
      input+=u.input;output+=u.output;if(cached!=null)cached+=hit;
      group.input+=u.input;group.output+=u.output;if(group.cached!=null)group.cached+=hit;
      byWork.set(root,(byWork.get(root)??0)+u.input-hit+u.output);
    }
    for(const [key,entries] of calls){
      const w=work.get(key);
      if(!w || !["done","blocked","unknown","cancelled"].includes(w.state))continue;
      samples.push({m,w,outcome:outcomes.get(key),v:m.views.find(v=>v.work===key && !v.withdrawn),calls:entries,results:resultCounts.get(key)??0,
        tokens:partial.has(key)?null:byWork.get(key)??null});
    }
  }
  const comparisons=compare(samples,only);
  // 只统计已经结束且每次调用均有缓存回执的工作。样本覆盖率与分位数同时展示。
  const complete=samples.flatMap(s=>s.tokens==null?[]:[s.tokens]).sort((a,b)=>a-b);
  const percentile=(p:number)=>complete[Math.ceil(complete.length*p)-1]??null;
  const mid=Math.floor(complete.length/2);
  const median=complete.length?(complete[mid]+complete[Math.ceil(complete.length/2)-1])/2:null;
  const opportunities:string[]=[];
  if(!comparisons.some(row=>row.prior))opportunities.push("尚无足够的同类工作作比较，优化效果待观察");
  if(requests>reported || cached==null)opportunities.push("部分调用缺少完整用量或缓存回执，暂不推算节省比例");
  if(failures)opportunities.push("核查失败调用的原件与重试原因");
  if(comparisons.some(row=>row.prior?.perResult && row.current.perResult &&
     row.current.perResult>row.prior.perResult*2 && row.prior.works>=2))
    opportunities.push("部分同类工作的每项成果用量超过前期两倍，请对照原件和研究质量检查变化");
  const net=requests && reported===requests && cached!=null?input-cached+output:null;
  if(unchanged)opportunities.push("出现相同证据结论下的重复等待，可核对反例、复审条件和遗漏机会");
  const recentWork=only?undefined:samples.filter(s=>s.v).sort((a,b)=>b.v!.at-a.v!.at).slice(0,48)
    .map(s=>({...spend(s.calls),work:s.w.id,trigger:triggerOf(s.w),finished:s.v!.at,interval:s.w.context?.interval}));
  return {accounting:only?undefined:accounting(list),recentWork,recentWindows:only?undefined:recentWindows.map(({start,rows,works,judgments})=>({
      ...spend(rows),start,works:works.size,judgments})),
    requests,reported,cacheReports,input,output,cached,failures,reused,retries,replays,resumeCalls,comparisons,completed:solved.size,
    net,judgments,progress,waits,unchanged,inconclusive,unresolved,failedWork,perJudgment:judgments && net!=null?Math.round(net/judgments):null,
    measuredWorks:complete.length,sampleWorks:samples.length,median,p95:percentile(.95),perResult:solved.size && net!=null?
      Math.round(net/solved.size):null,groups:[...groups.values()],opportunities};
}

// Attach a concrete anomaly to the next normal turn, never wake a model for bookkeeping.
export function efficiencyAdvice(m:Mandate,w:Work){
  if(!w.context || !w.override || w.once || w.scenario || w.revisit || m.views.length<4 ||
    m.receipts.some(r=>r.kind==="model" && r.work===w.id && r.trigger!=="intake"))return;
  const key=comparisonKey(m,w,[{source:"api",model:w.override}]);
  const [cohort]=efficiency([m],key).comparisons;
  if(!cohort?.prior || cohort.prior.works<2)return;
  const {current:recent,prior}=cohort;
  // 多个窗口都在等待只提示调查，不把措辞不同的判断算作重复或失败。
  const waiting=[prior,recent].every(p=>p.waits+p.unchanged+p.inconclusive===p.works) && prior.reviewed+recent.reviewed>0;
  const repeated=recent.unchanged>0 || recent.scripts>=recent.works && prior.scripts>=prior.works ||
    !!(prior.perResult && recent.perResult && recent.perResult>prior.perResult*2);
  if(!waiting && !repeated)return;
  const note=waiting?"Repeated waits. Compare evidence, constraints and counterexamples at the decision time.":
    "Check repeated work, scripts and cost per outcome. Preserve risk checks and necessary research.";
  return {current:recent,prior,work:cohort.example.work,note};
}

export function recordUsage(r:Receipt,usage:Receipt["usage"],start:number) {
  r.usage=usage;
  r.usageStatus=usage?"complete":"unavailable";
  r.elapsedMs=Date.now()-start;
}
