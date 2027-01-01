import { isDeepStrictEqual as equal } from "node:util";
import { assetKey } from "../../shared/investment-scope.ts";
import type { Condition, Mandate, MarketHit, Observation, Work } from "../../shared/agency.ts";
import type { Host } from "./host.ts";
import {current, receipt, type Ledger} from "./ledger.ts";
import { authorizationDomain, currentMarketWatch, monitorKey } from "./monitor-policy.ts";

export const CLOSE_RETRY_MS=30_000;

type Result = {changed:boolean; hit?:MarketHit & {inputs?:unknown[]}; through?:number;
  revision?:string; gaps?:string[]; unchanged?:boolean};

const available=(m:Mandate,w:Work)=>m.status==="active" && w.revision===current(m).version && !w.stage &&
  w.state==="waiting" && !w.dependency && !w.dependencies?.length && !!w.wake && currentMarketWatch(m.topics,w);

export function validMarketHit(w:Work,context:Observation["scope"],hit:MarketHit,now:number){
  const width=context.interval;
  return (!w.wake?.interval || w.wake.interval===width) && (!w.wake?.product || w.wake.product===hit.product) &&
    context.products.includes(hit.product) && Number.isSafeInteger(hit.close_at) && hit.close_at>0 &&
    Number.isSafeInteger(hit.available_at) && hit.available_at>=hit.close_at && hit.available_at*1000<=now &&
    (width>900 || hit.close_at%width===0);
}

// Scheduling boundaries are separate commitments. Once each probe has
// independently confirmed the same event, equivalent rules can share research.
function measurement(c:Condition){
  if(c.kind==="condition")return c.rule && JSON.stringify([c.rule,...c.and??[]].map(r=>[r.metric,r.window,r.operator]));
  if(c.kind==="price")return JSON.stringify([c.kind,c.direction]);
  return c.kind==="bar"?"bar":undefined;
}

function sameMarketReview(m:Mandate,a:Work,w:Work){
  const eligible=(row:Work)=>row.wakeCause==="market" && !!row.hit?.evidence && !row.snapshot && !row.stage && !row.parent &&
    !row.once && !row.revisit && !row.scenario && !row.riskReview && row.trigger!=="risk" &&
    !row.manualRetry && !row.probeGap && !row.anchors?.length && !row.dependency && !row.dependencies?.length &&
    !row.scanEvents?.length && !row.evidenceProducts?.length && !row.savedReport && !row.correction;
  const hit=w.hit,other=a.hit;
  if(!hit || !other || !a.wake || !w.wake || !eligible(a) || !eligible(w) ||
    a.trigger!==w.trigger || a.topic!==w.topic || a.topicVersion!==w.topicVersion || a.question!==w.question ||
    a.probeRevision!==w.probeRevision || a.assessmentScope!==w.assessmentScope ||
    !(a.topic || a.question || a.original && a.original===w.original) ||
    other.product!==hit.product || other.close_at!==hit.close_at || other.available_at!==hit.available_at ||
    other.version!==hit.version || other.source!==hit.source || other.observed!==hit.observed ||
    JSON.stringify(other.observations)!==JSON.stringify(hit.observations) || JSON.stringify(other.units)!==JSON.stringify(hit.units) ||
    authorizationDomain(m,a)!==authorizationDomain(m,w) || JSON.stringify(a.wakeScope)!==JSON.stringify(w.wakeScope) ||
    JSON.stringify(a.replyTo)!==JSON.stringify(w.replyTo) || JSON.stringify(a.requestScope)!==JSON.stringify(w.requestScope) ||
    JSON.stringify(a.tradeList)!==JSON.stringify(w.tradeList) || JSON.stringify(a.targetMarkets)!==JSON.stringify(w.targetMarkets))return false;
  if(!hit.version?.trim() || !hit.source?.trim() || !a.wakeScope ||
    ![a,w].every(row=>(row.wakeAfter??row.at)<hit.close_at*1000 &&
      (row.wake?.deadline==null || hit.available_at*1000<=row.wake.deadline)))return false;
  if(monitorKey(m,a,{condition:a.wake,scope:a.wakeScope})===monitorKey(m,w,{condition:w.wake,scope:w.wakeScope}))return true;
  if((a.wakeAfter??a.at)===(w.wakeAfter??w.at) && a.wake.deadline===w.wake.deadline){
    const basis=measurement(a.wake);
    return !!basis && basis===measurement(w.wake);
  }
  return false;
}

// A topic reminder can accompany the same decision's independently due next
// step. Check the original commitment, not the latest topic or the poll time.
export function sameScheduledReview(m:Mandate,review:Work,step:Work){
  if(review.trigger!=="review" || review.wakeCause!=="time" || review.wake?.kind!=="time" || !review.observationOnly ||
    !review.original || !review.topic || !review.question || !review.topicVersion ||
    step.original!==review.original || step.topic!==review.topic || step.topicVersion!==review.topicVersion ||
    step.question!==review.question || step.revision!==review.revision || step.tradeListRevision!==review.tradeListRevision ||
    [review,step].some(w=>w.riskReview || w.trigger==="risk" || w.anchors?.length || w.once || w.revisit || w.scenario))return false;
  const source=m.views.find(v=>v.id===review.original && v.revision===review.revision && !v.withdrawn && !v.scenario);
  if(!source || !step.wake || !equal(step.wake,source.next))return false;
  if(step.wake.kind==="bar")return step.wakeCause==="market" && !!step.hit && !step.probeGap &&
    step.hit.close_at*1000===review.wake.at;
  // A reviewAt timer has no explicit market scope. Match its originating
  // context to the next.time watch and preserve both reasons on the step.
  if(step.wake.kind!=="time" || step.wakeCause!=="time" || step.trigger || !step.observationOnly ||
    step.wake.at!==review.wake.at || step.wake.deadline!==review.wake.deadline ||
    [review,step].some(w=>w.parent || w.manualRetry || w.savedReport || w.linkedViews?.length || w.alsoTriggered?.length) ||
    step.assessmentScope!==review.assessmentScope || !equal(step.replyTo,review.replyTo) ||
    !equal(step.requestScope,review.requestScope))return false;
  const scope=review.wakeScope??m.work.find(w=>w.id===source.work)?.context;
  return equal(step.wakeScope,scope);
}

export function marketWakes(ledger:Ledger,host:Host){
  const retries=new Map<string,number>();
  return async (m:Mandate,now:number)=>{
    const tasks:Work[]=[], due:Work[]=[];
    const entries=m.work.filter(w=>available(m,w));
    const probes=entries.flatMap(w=>{
      const c=w.wake!,context=w.wakeScope??current(m).profile.market;
      if(c.kind==="time" && c.at && c.at<=now || c.deadline && c.deadline<=now){
        due.push(w);
        return [];
      }
      if(!context || !m.owner || !["price","bar","condition"].includes(c.kind) || (retries.get(w.id)??0)>now)return [];
      const after=Math.max(Math.floor((w.wakeAfter??w.at)/1000),w.checkedThrough??0);
      if(Math.floor(now/1000/context.interval)<=Math.floor(after/context.interval))return [];
      tasks.push(w);
      retries.set(w.id,now+CLOSE_RETRY_MS);
      return [{context,after,revision:w.probeRevision,threshold:c.kind==="price"?
        {product:c.product,direction:c.direction,price:c.price}:c.kind==="condition"?
        {product:c.product,rule:c.rule,and:c.and}:undefined}];
    });
    const originals=new Map<Work,Work>();
    const progress:Work[]=[];
    const remember=(w:Work)=>{
      if(!originals.has(w))originals.set(w,{...w});
    };
    let results:Result[]=[];
    if(probes.length && m.owner){
      try {
        results=await host.tool<Result[]>(m.owner,"changed-batch",{probes});
        if(results.length!==tasks.length)throw new Error("监控结果数量不一致");
      } catch {
        results=tasks.map(()=>({changed:false,gaps:["行情监控暂不可用"]}));
      }
    }
    const count=m.receipts.length;
    try{
      for(const w of due)if(available(m,w)){
        remember(w);
        const c=w.wake!;
        w.wakeCause=c.kind==="time" && c.at && c.at<=now?"time":"deadline";
      }
      for(const [i,w] of tasks.entries()){
        const result=results[i];
        if(!available(m,w) || result.unchanged)continue;
        const observedAt=Math.max(now,Date.now());
        const invalid=result.changed && (!result.hit || !validMarketHit(w,probes[i].context,result.hit,observedAt)) ||
          result.through!=null && (!Number.isSafeInteger(result.through) || result.through*1000>observedAt);
        if(invalid){
          if(w.probeGap!=="INVALID_MONITOR_WINDOW"){
            remember(w);
            w.probeGap="INVALID_MONITOR_WINDOW";
            progress.push(w);
          }
          continue;
        }
        const problem=result.gaps?.join("、")||undefined;
        const through=result.gaps?.some(g=>!g.endsWith(":INCOMPLETE_WINDOW"))?undefined:result.through;
        if(result.revision!==w.probeRevision || w.probeGap!==problem || through && through>(w.checkedThrough??0)){
          remember(w);
          progress.push(w);
          w.probeRevision=result.revision;w.probeGap=problem;
          if(through)w.checkedThrough=Math.max(through,w.checkedThrough??0);
        }
        if(!result.changed || !result.hit)continue;
        const {inputs,...hit}=result.hit;
        const evidence=ledger.artifact({request:probes[i],hit,inputs,gaps:result.gaps,observedAt});
        remember(w);
        w.hit={...hit,evidence};
        w.wakeCause="market";
        // A delayed or revised hit can start research, never replay stale execution.
        if(hit.close_at+probes[i].context.interval<=now/1000 || problem)w.observationOnly=true;
        due.push(w);
      }
      due.sort((a,b)=>Number(a.trigger==="review")-Number(b.trigger==="review"));
      for(const w of due){
        if(!available(m,w))continue;
        retries.delete(w.id);
        // 早期巡查生成的条件可能缺少课题编号。只在原判断更新了该资产的唯一课题时续接。
        if(w.hit && !w.topic && !w.question && w.original){
          const prior=m.views.find(v=>v.id===w.original && !v.withdrawn && v.revision===w.revision);
          const edits=prior && m.topicHistory?.filter(t=>t.work===prior.work);
          if(prior?.snapshot && edits?.length){
            const product=ledger.read<Observation>(prior.snapshot).instruments.find(i=>i.product.id===w.hit!.product)?.product;
            const matches=product && edits.filter(t=>t.asset===assetKey(product));
            if(matches?.length===1 && m.topics?.some(t=>t.id===matches[0].id && ["active","waiting"].includes(t.status) &&
               t.version===matches[0].version && t.questionId===matches[0].questionId)){
              w.topic=matches[0].id;
              w.topicVersion=matches[0].version;
            }
          }
        }
        if(w.topic && !w.question){
          const ref=m.topics?.find(t=>t.id===w.topic && t.version===w.topicVersion && ["active","waiting"].includes(t.status))?.questionId;
          if(ref && m.questions.some(q=>q.id===ref && !q.disposition && !["answered","abandoned","merged"].includes(q.state??"")))w.question=ref;
        }
        const hit=w.hit;
        const same=hit ? m.work.find(a=>a!==w && a.state==="ready" &&
          !!(originals.get(a)??a).observationOnly===!!(originals.get(w)??w).observationOnly && sameMarketReview(m,a,w)) :
          w.trigger==="review" && !w.snapshot && due.find(a=>a.state==="ready" && !a.snapshot && sameScheduledReview(m,w,a));
        if(same){
          remember(same);
          const decisions=[...w.original?[w.original]:[],...w.linkedViews??[]].filter(id=>id!==same.original);
          if(decisions.length)same.linkedViews=[...new Set([...same.linkedViews??[],...decisions])];
          same.alsoTriggered=[...same.alsoTriggered??[],{work:w.id,topic:w.topic,topicVersion:w.topicVersion,
            question:w.question,reason:hit?w.task:w.wake!.reason,condition:w.wake,hit}];
          w.state="done";w.finished=now;
          receipt(m,same,{kind:"event",action:w.wake!.reason,status:"triggered",ref:w.id,result:hit?.evidence});
          receipt(m,w,{kind:"event",action:"合并同一问题和时点的唤醒",status:"reused",ref:same.id,result:hit?.evidence});
        } else {
          w.state="ready";
          receipt(m,w,{kind:"event",action:w.wakeCause==="deadline"?"到期复查，未确认命中 · "+w.wake!.reason:w.wake!.reason,status:"triggered",ref:w.original,result:hit?.evidence});
        }
      }
      if(originals.size){
        if(due.length)ledger.save(m);
        else ledger.save(m,progress);
      }
    }catch(error){
      m.receipts.length=count;
      for(const [w,old] of originals){
        for(const key of Object.keys(w) as (keyof Work)[])if(!Object.hasOwn(old,key))delete w[key];
        Object.assign(w,old);
      }
      throw error;
    }
  };
}
