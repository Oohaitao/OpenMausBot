import type { Efficiency, Mandate, Receipt, Work } from "../../shared/agency.ts";

export function triggerOf(w:Work) {
  if(w.trigger)return w.trigger;
  if(w.stage)return w.stage;
  if(w.wake)return w.wake.kind;
  const source=w.event.split(":")[0];
  return ["due","risk","reserve","reserve-expired","scan","telegram","intake"].includes(source)?source:"owner";
}

// Count receipt references once. Missing usage is observable, never an estimate of zero.
export function efficiency(list:Mandate[]):Efficiency {
  const groups=new Map<string,Efficiency["groups"][number]>();
  const byWork=new Map<string,number>(), partial=new Set<string>();
  const seen=new Set<string>(), solved=new Set<string>();
  let requests=0,reported=0,input=0,output=0,reused=0,retries=0,failures=0;
  let cached:number|null=0;
  for(const m of list){
    const work=new Map(m.work.map(w=>[w.id,w]));
    for(const v of m.views){
      const w=work.get(v.work);
      if(v.withdrawn || v.action==="unresolved" || v.scenario || w?.revisit || !v.uses.length)continue;
      const answered=m.questions.filter(q=>q.answer===v.id && q.state==="answered");
      for(const q of answered)solved.add(q.id);
      if(answered.length)continue;
      const q=m.questions.find(item=>item.id===w?.question);
      if(q && (q.state==="investigating" || q.state==="abandoned" || q.state==="merged"))continue;
      if(v.action==="wait" || q?.state==="waiting"){
        if(v.next.kind==="none" || !v.next.reason.trim())continue;
      } else if(q && !q.disposition)continue;
      const origin=w?.original && m.views.find(item=>item.id===w.original);
      const originalQuestion=origin && work.get(origin.work)?.question;
      solved.add(q?.id || originalQuestion || v.work);
    }
    for(const row of m.receipts){
      if(row.status==="reused")reused++;
      if(row.action==="本人要求续做")retries++;
      if(row.kind!=="model")continue;
      const key=row.request ? [row.source,row.model?.instanceId,row.request].join("/") : row.id;
      if(seen.has(key))continue;
      seen.add(key);
      const w=work.get(row.work);
      const trigger=row.trigger??(w?triggerOf(w):"unknown");
      const source=row.source??"api", model=row.actualModel??row.model?.model??"unknown";
      const groupKey=[source,model,trigger].join("/");
      const group=groups.get(groupKey)??{source,model,trigger,requests:0,reported:0,input:0,output:0,cached:0};
      groups.set(groupKey,group);
      group.requests++; requests++;
      if(!["received","requested","done"].includes(row.status))failures++;
      const root=w?.parent??row.work;
      if(row.usage?.cachedInput==null){cached=null;group.cached=null;}
      if(!row.usage || row.usageStatus==="unavailable"){partial.add(root);continue;}
      const u=row.usage;
      if(row.usageStatus==="partial")partial.add(root);
      else {reported++;group.reported++;}
      input+=u.input;output+=u.output;if(cached!=null)cached+=u.cachedInput??0;
      group.input+=u.input;group.output+=u.output;if(group.cached!=null)group.cached+=u.cachedInput??0;
      byWork.set(root,(byWork.get(root)??0)+u.input+u.output);
    }
  }
  const complete=[...byWork].filter(([key])=>!partial.has(key)).map(([,sum])=>sum).sort((a,b)=>a-b);
  const percentile=(p:number)=>complete[Math.ceil(complete.length*p)-1]??null;
  const opportunities:string[]=[];
  if(complete.length<2)opportunities.push("尚无足够的同类工作作比较，优化效果待观察");
  if(requests>reported)opportunities.push("部分调用缺少完整用量，暂不推算节省比例");
  if(failures)opportunities.push("核查失败调用的原件与重试原因");
  if(complete.length>1 && percentile(.95)!>3*percentile(.5)!)opportunities.push("高用量工作与中位数差距较大，按任务类型检查重复输入");
  return {requests,reported,input,output,cached,failures,reused,retries,completed:solved.size,
    median:percentile(.5),p95:percentile(.95),perResult:solved.size && reported===requests && requests?
      Math.round((input+output)/solved.size):null,groups:[...groups.values()],opportunities};
}

export function recordUsage(r:Receipt,usage:Receipt["usage"],start:number) {
  r.usage=usage;
  r.usageStatus=usage?"complete":"unavailable";
  r.elapsedMs=Date.now()-start;
}
