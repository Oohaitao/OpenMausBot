import type { Efficiency, EfficiencyWindow, Mandate, Receipt, Report, Work } from "../../shared/agency.ts";

export function triggerOf(w:Work) {
  if(w.trigger)return w.trigger;
  if(w.stage)return w.stage;
  if(w.wake)return w.wake.kind;
  const source=w.event.split(":")[0];
  return ["due","risk","reserve","reserve-expired","scan","telegram","intake"].includes(source)?source:"owner";
}

type Sample={m:Mandate;w:Work;v?:Report;calls:Receipt[];results:number;tokens:number|null};
function windowOf(rows:Sample[]):EfficiencyWindow{
  const results=rows.reduce((n,row)=>n+row.results,0);
  const measured=rows.every(row=>row.tokens!=null);
  return {works:rows.length,results,perResult:measured && results?Math.round(
      rows.reduce((sum,row)=>sum+(row.tokens??0),0)/results):null,
    failures:rows.filter(row=>row.w.state==="blocked" || row.w.state==="unknown").length,
    withEvidence:rows.filter(row=>row.v?.uses.length).length,
    counterexamples:rows.filter(row=>row.v?.counter.trim()).length,
    risks:rows.filter(row=>row.v?.risk?.orders_sent===0).length,
    reviewed:rows.filter(row=>row.v?.outcome?.status==="MARKET_ONLY").length,
    since:rows[0].w.at,until:rows.at(-1)!.w.at};
}

// Match like work only. Count unsuccessful work as cost, and show quality
// separately. No new inference, replay or extrapolation to fill a window.
function compare(samples:Sample[]):Efficiency["comparisons"]{
  const groups=new Map<string,Sample[]>();
  for(const s of samples){
    const {w,calls}=s,scope=w.context;
    if(!scope || w.revisit || w.scenario || !calls.length)continue;
    const models=new Set(calls.map(r=>JSON.stringify([r.source,r.model?.instanceId,r.actualModel??r.model?.model,
      r.model?.effort??r.model?.variant])));
    const key=JSON.stringify([scope.pool,triggerOf(w),w.once,w.researchMode,scope.interval,scope.lookback,
      scope.products.length,scope.include.toSorted(),scope.required.toSorted(),[...models].sort()]);
    const group=groups.get(key)??[];
    group.push(s);groups.set(key,group);
  }
  return [...groups.values()].map(group=>{
    group.sort((a,b)=>a.w.at-b.w.at);
    const {m,w,v,calls}=group.at(-1)!;
    const size=Math.min(10,Math.max(1,Math.floor(group.length/2)));
    return {pool:w.context!.pool,trigger:triggerOf(w),mode:w.researchMode??"unknown",
      model:[...new Set(calls.map(r=>r.actualModel??r.model?.model??"未知"))].join(" / "),
      products:w.context!.products.length,interval:w.context!.interval,example:{work:w.id,mandate:m.id,view:v?.id},
      prior:group.length>=2?windowOf(group.slice(-2*size,-size)):undefined,current:windowOf(group.slice(-size))};
  }).sort((a,b)=>b.current.until-a.current.until);
}

// Count receipt references once. Missing usage is observable, never an estimate of zero.
export function efficiency(list:Mandate[]):Efficiency {
  const groups=new Map<string,Efficiency["groups"][number]>();
  const byWork=new Map<string,number>(), partial=new Set<string>();
  const seen=new Set<string>(), solved=new Set<string>();
  const samples:Sample[]=[];
  let replays=0,resumeCalls=0;
  let requests=0,reported=0,input=0,output=0,reused=0,retries=0,failures=0;
  let cached:number|null=0;
  for(const m of list){
    const work=new Map(m.work.map(w=>[w.id,w]));
    const resultCounts=new Map<string,number>();
    const calls=new Map<string,Receipt[]>();
    const resume=new Set<string>();
    for(const v of m.views){
      const w=work.get(v.work);
      if(v.withdrawn || v.action==="unresolved" || v.scenario || w?.revisit || !v.uses.length)continue;
      const count=solved.size;
      const answered=m.questions.filter(q=>q.answer===v.id && q.state==="answered");
      for(const q of answered)solved.add(q.id);
      if(answered.length){resultCounts.set(v.work,solved.size-count);continue;}
      const q=m.questions.find(item=>item.id===w?.question);
      if(q && (q.state==="investigating" || q.state==="abandoned" || q.state==="merged"))continue;
      if(v.action==="wait" || q?.state==="waiting"){
        if(v.next.kind==="none" || !v.next.reason.trim())continue;
      } else if(q && !q.disposition)continue;
      const origin=w?.original && m.views.find(item=>item.id===w.original);
      const originalQuestion=origin && work.get(origin.work)?.question;
      solved.add(q?.id || originalQuestion || v.work);
      resultCounts.set(v.work,solved.size-count);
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
      const key=row.request ? [row.source,row.model?.instanceId,row.request].join("/") : row.id;
      if(seen.has(key))continue;
      seen.add(key);
      const w=work.get(row.work);
      const trigger=row.trigger??(w?triggerOf(w):"unknown");
      const source=row.source??"api", model=row.actualModel??row.model?.model??"unknown";
      const instance=row.model?.instanceId;
      const groupKey=[source,instance,model,trigger].join("/");
      const group=groups.get(groupKey)??{source,instance,model,trigger,requests:0,reported:0,input:0,output:0,cached:0};
      groups.set(groupKey,group);
      group.requests++; requests++;
      if(!["received","requested","done"].includes(row.status))failures++;
      const root=w?.parent??row.work;
      if(resume.delete(row.work))resumeCalls++;
      const entries=calls.get(root)??[];entries.push(row);calls.set(root,entries);
      if(row.usage?.cachedInput==null){cached=null;group.cached=null;}
      if(!row.usage || row.usageStatus==="unavailable"){partial.add(root);continue;}
      const u=row.usage;
      if(row.usageStatus==="partial")partial.add(root);
      else {reported++;group.reported++;}
      input+=u.input;output+=u.output;if(cached!=null)cached+=u.cachedInput??0;
      group.input+=u.input;group.output+=u.output;if(group.cached!=null)group.cached+=u.cachedInput??0;
      byWork.set(root,(byWork.get(root)??0)+u.input+u.output);
    }
    for(const [key,entries] of calls){
      const w=work.get(key);
      if(!w || !["done","blocked","unknown","cancelled"].includes(w.state))continue;
      samples.push({m,w,v:m.views.find(v=>v.work===key && !v.withdrawn),calls:entries,results:resultCounts.get(key)??0,
        tokens:partial.has(key)?null:byWork.get(key)??null});
    }
  }
  const comparisons=compare(samples);
  const complete=[...byWork].filter(([key])=>!partial.has(key)).map(([,sum])=>sum).sort((a,b)=>a-b);
  const percentile=(p:number)=>complete[Math.ceil(complete.length*p)-1]??null;
  const opportunities:string[]=[];
  if(!comparisons.some(row=>row.prior))opportunities.push("尚无足够的同类工作作比较，优化效果待观察");
  if(requests>reported)opportunities.push("部分调用缺少完整用量，暂不推算节省比例");
  if(failures)opportunities.push("核查失败调用的原件与重试原因");
  if(comparisons.some(row=>row.prior?.perResult && row.current.perResult &&
     row.current.perResult>row.prior.perResult*2 && row.prior.works>=2))
    opportunities.push("部分同类工作的每项成果用量超过前期两倍，请对照原件和研究质量检查变化");
  return {requests,reported,input,output,cached,failures,reused,retries,replays,resumeCalls,comparisons,completed:solved.size,
    median:percentile(.5),p95:percentile(.95),perResult:solved.size && reported===requests && requests?
      Math.round((input+output)/solved.size):null,groups:[...groups.values()],opportunities};
}

// Attach a concrete anomaly to the next normal turn, never wake a model for bookkeeping.
export function efficiencyAdvice(m:Mandate,w:Work){
  if(!w.context || w.once || w.scenario || w.revisit || m.views.length<4 ||
    m.receipts.some(r=>r.kind==="model" && r.work===w.id && r.trigger!=="intake"))return;
  const cohort=efficiency([m]).comparisons.find(row=>row.trigger===triggerOf(w) &&
    row.mode===w.researchMode && row.interval===w.context!.interval && row.products===w.context!.products.length &&
    row.prior?.perResult && row.current.perResult && row.prior.works>=2 && row.current.perResult>row.prior.perResult*2);
  if(!cohort)return;
  return {current:cohort.current,prior:cohort.prior,work:cohort.example.work,
    note:"同类工作每项成果用量上升，请检查重复取材和可复用成果。保留必要证据、反例与风控，不降低推理强度。"};
}

export function recordUsage(r:Receipt,usage:Receipt["usage"],start:number) {
  r.usage=usage;
  r.usageStatus=usage?"complete":"unavailable";
  r.elapsedMs=Date.now()-start;
}
