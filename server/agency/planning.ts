import type { Condition, Mandate, MarketContext, Observation, Question, ResearchTopic, Work } from "../../shared/agency.ts";
import { assetKey, listedProduct } from "../../shared/investment-scope.ts";
import { enqueue, id, receipt } from "./ledger.ts";
import { AnswerIssue, checkRefs } from "./correction.ts";
import { validWake, type Action, type Judgment } from "./reasoning.ts";
import { evaluateMonitorPolicy, type MonitorCandidate } from "./monitor-policy.ts";
import { questionDisposition } from "./outcome.ts";

type Plan=Extract<Action,{kind:"plan"|"report"}>;
export const activeWork=(w:Work)=>!["cancelled","done","unknown"].includes(w.state);
export function stopBranch(m:Mandate,w:Work,reason:string) {
  if(!activeWork(w) || w.stage==="repair")return;
  w.state="cancelled"; w.finished=Date.now();
  receipt(m,w,{kind:"event",action:reason,status:"cancelled"});
  for(const child of m.work.filter(c=>c.parent===w.id))stopBranch(m,child,reason);
}

export function topicTransition(old:ResearchTopic|undefined,t:ResearchTopic){
  if(!old)return "opened";
  if(old.status!==t.status){
    if(t.status==="closed")return "retired";
    if(t.status==="paused")return "paused";
    if(old.status==="paused" || old.status==="closed")return "reopened";
  }
  if(old.version!==t.version)return "revised";
}

export function rememberTopic(m:Mandate,t:ResearchTopic,revision?:"progress"|"changed") {
  const list=m.topics??=[];
  const prior=list.findIndex(a=>a.id===t.id);
  const old=list[prior];
  const normalized=(text?:string)=>text?.trim().toLowerCase().replace(/[\s.,!?。！？，]+/gu," ").trim();
  const changed=old && (old.asset!==t.asset || revision==="changed" || revision!=="progress" &&
    (normalized(old.hypothesis)!==normalized(t.hypothesis) || normalized(old.invalidation)!==normalized(t.invalidation)));
  t.version=old?(old.version??1)+Number(changed):1;
  const mandateVersion=m.work.find(w=>w.id===t.work)?.revision;
  t.owner=m.revisions.find(r=>r.version===mandateVersion)?.profile.agent??old?.owner;
  if(prior<0)list.push(t);
  else list[prior]=t;
  (m.topicHistory??=[]).push({...t});
}

// 仅整理原答复中可唯一还原的写法。原始输入和模型回执照常留存。
export function normalizePlan(m:Mandate,w:Work,plan:Plan,shown:Record<string,unknown>,visible:ResearchTopic[]=[],
    headers?:{prior?:{id:string};cited?:{id:string}}) {
  const ref=(key:string)=>{
    if(Object.hasOwn(shown,key))return key;
    if(/^R[1-9]\d*$/.test(key)){
      const matches=m.work.filter(job=>{
        if(job.parent!==w.id || job.revision!==w.revision || !Object.hasOwn(shown,job.id))return false;
        const row=shown[job.id] as {ref?:string;citeAs?:string;kind?:string}|undefined;
        return row?.ref===job.id && row.kind===job.stage && row.citeAs===key;
      });
      if(matches.length===1)return matches[0].id;
    }
    if(key.startsWith("shown.") && Object.hasOwn(shown,key.slice(6)))return key.slice(6);
    const outcome="outcome:"+key;
    const evidence=shown[outcome] as {id?:string;view?:string;claim?:string}|undefined;
    if(evidence?.id===outcome && evidence.view===key && evidence.claim &&
      m.questions.some(q=>q.id===outcome && q.view===key) &&
      m.views.some(v=>v.id===key && !v.withdrawn && !v.scenario && v.claim===evidence.claim))return outcome;
    // 只能沿本次请求实际发送的判断解析，不能用恢复时的最新判断替代。
    const original=(key==="prior" || key==="cited") && headers?.[key]?.id;
    return original && Object.hasOwn(shown,original)?original:key;
  };
  if(plan.kind==="report"){
    for(const use of plan.uses)use.ref=ref(use.ref);
    for(const item of plan.assessments??[]){item.ref=ref(item.ref);item.refs=item.refs.map(ref);}
    for(const item of plan.retireSkills??[])item.refs=item.refs.map(ref);
    if(plan.experience)plan.experience.refs=plan.experience.refs.map(ref);
  }
  for(const topic of plan.topics)topic.refs=topic.refs.map(ref);
  plan.changes=plan.changes.filter(row=>{
    row.refs=row.refs.map(ref);
    // 课题编号只能表明该课题继续调查或等待，不能据此关闭、合并问题或恢复暂停的课题。
    if(w.once || w.revisit || w.scenario || !["investigating","waiting"].includes(row.state) ||
       m.questions.some(q=>q.id===row.question_id))return true;
    const old=visible.find(t=>t.id===row.question_id && (t.status==="active" || t.status==="waiting"));
    if(!old || !m.topics?.some(t=>t.id===old.id && t.updated===old.updated && t.status===old.status))return true;
    const status=row.state==="waiting"?"waiting":"active";
    const update=plan.topics.find(t=>t.id===old.id);
    if(update){
      if(update.status!==status)throw new AnswerIssue("plan","Set one status per topic in topics.",[],"plan","topics");
      update.refs=[...new Set([...update.refs,...row.refs])];
      if(update.reason!==row.reason)update.reason+="。"+row.reason;
    }else{
      plan.topics.push({id:old.id,asset:old.asset,question:old.question,reason:row.reason,refs:row.refs,
        status,reviewAt:undefined});
    }
    return false;
  });
}

// Validate the whole change set first. An unrelated pending question is never
// implicitly answered just because the model saw it in the same context.
export function preparePlan(m:Mandate,w:Work,plan:Plan,known:Set<string>,obs?:Observation,available:readonly string[]=[],memory:readonly string[]=[]) {
  if(w.riskReview && (plan.topics.length || plan.changes.some(c=>c.question_id!==w.question || c.state==="merged") ||
    (plan.kind==="plan"?plan.questions.length:plan.followup || plan.retireSkills?.length)))
    throw new AnswerIssue("plan","Position reviews may resolve only their own question. Use next for a read-only check.",[],"denied","changes");
  const changes=new Map<string,Question>(), additions:Question[]=[], topics:ResearchTopic[]=[];
  const bindings=new Map<string,string>();
  const revisions=new Map<string,"progress"|"changed"|undefined>();
  const historical=w.scenario || w.revisit || w.once;
  const ensureQuestionCanClose=(q:Question,index:string)=>{
    if(!q.event.startsWith("outcome:"))return;
    const assessment=plan.kind==="report" && plan.assessments?.find(a=>(a.ref===q.id || a.ref===q.view) && a.result!=="inconclusive");
    const status=questionDisposition(m,q);
    if(!status.canClose && !assessment)
      throw new AnswerIssue("plan",status.reason+" Keep the question open until the original evidence and assessment are complete.",[],"plan",index);
  };
  for(const [index,row] of plan.changes.entries()) {
    const q=m.questions.find(item=>item.id===row.question_id && !item.disposition);
    if(!q || !known.has(q.id) || (historical && q.id!==w.question))throw new AnswerIssue("plan","Use pending.id in changes. Set topic status only in topics.",[],"plan","changes.question_id");
    if(["answered","abandoned","merged"].includes(row.state))ensureQuestionCanClose(q,"changes["+index+"].state");
    checkRefs(row.refs,known,"changes["+index+"].refs",available,memory);
    if(row.state==="merged" && (historical || !row.into || !known.has(row.into) || row.into===q.id || !m.questions.some(item=>item.id===row.into && !item.disposition)
        || plan.changes.some(item=>item.question_id===row.into && item.state==="merged")))throw new AnswerIssue("plan","Specify an open target question for the merge.",[],"plan","changes.into");
    const closed=["answered","abandoned","merged"].includes(row.state);
    changes.set(q.id,{...q,state:row.state,reason:row.reason,refs:row.refs,mergedInto:row.state==="merged"?row.into:undefined,
      disposition:closed?row.reason:undefined});
  }
  if(plan.kind==="report" && (plan.disposition || w.once) && w.question && !changes.has(w.question)) {
    const q=m.questions.find(item=>item.id===w.question && !item.disposition);
    if(q && plan.disposition)ensureQuestionCanClose(q,"disposition");
    const reason=plan.disposition??"本次观察已交付，未新增监控";
    if(q)changes.set(q.id,{...q,state:"answered",disposition:reason,reason});
  }
  if(!historical) {
    const texts=plan.kind==="plan"?plan.questions:plan.followup?[plan.followup]:[];
    for(const text of texts)if(![...m.questions,...additions].some(q=>!q.disposition && q.text.trim()===text.trim()))
      additions.push({id:id(),event:"plan:"+w.id,at:Date.now(),text,state:"investigating"});
    for(const [index,item] of plan.topics.entries()) {
      const asset=item.asset.trim().toUpperCase();
      if(!/^(CRYPTO|US_EQUITY)\/[^/\s]+$/.test(asset))throw new AnswerIssue("format","Use MARKET/BASE such as CRYPTO/BTC or US_EQUITY/NVDA.",[],"action_schema","topics.asset");
      const old=m.topics?.find(t=>item.id?t.id===item.id:t.asset===asset && t.question===item.question);
      if(item.id && !old)throw new AnswerIssue("plan","Select an existing topic id.",[],"plan","topics.id");
      const restricted=w.tradeList?.length && !w.tradeList.includes(asset) &&
        !obs?.instruments.some(({product})=>assetKey(product)===asset && w.tradeList?.includes(product.id));
      const specific=w.requestScope?.products;
      const outside=!w.targetMarkets?.includes(asset.split("/")[0]) ||
        (specific?.length && !obs?.instruments.some(i=>specific.includes(i.product.id) && assetKey(i.product)===asset));
      if((!old && (restricted || outside)) ||
        (restricted || outside) && !["paused","closed"].includes(item.status))throw new Error("新增研究课题超出本人指定范围");
      if(old && old.asset!==asset)throw new Error("修改研究对象请单独立项");
      checkRefs(item.refs,known,"topics["+index+"].refs",available,memory);
      if(old && ["paused","closed"].includes(old.status)!==["paused","closed"].includes(item.status) && !item.refs.length)
        throw new AnswerIssue("plan","Cite the evidence for stopping or reopening this topic. Keep other topics separate.",
          [],"plan","topics["+index+"].refs");
      const now=Date.now();
      const {key,reviewAt,revision,...fields}=item;
      if(key && (bindings.has(key) || m.topics?.some(t=>t.id===key)))throw new AnswerIssue("plan","Choose a unique key for each new topic.",[],"plan","topics.key");
      if(reviewAt && (reviewAt<=now || ["paused","closed"].includes(item.status)))
        throw new AnswerIssue("plan","Only active work may schedule a future review.",[],"plan","topics.reviewAt");
      const topicId=old?.id??id();
      revisions.set(topicId,revision);
      if(key)bindings.set(key,topicId);
      if(topics.some(t=>t.id===topicId || t.asset===asset && t.question===item.question))
        throw new AnswerIssue("plan","Combine edits to the same topic.",[],"plan","topics.id");
      const keepReview=old?.reviewAt && old.reviewAt>now && !["paused","closed"].includes(item.status);
      topics.push({...old,...fields,id:topicId,asset,reviewAt:reviewAt??(keepReview?old?.reviewAt:undefined),
        created:old?.created??now,updated:now,work:w.id,source:w.trigger??w.event});
    }
  }
  const apply=(view?:string)=>{
    for(const [key,q] of changes) {
      if(q.disposition) {
        q.answer=q.state==="answered"?view:undefined;
        if(!w.riskReview)for(const row of m.work)if(row!==w && row.question===key)stopBranch(m,row,q.reason!);
      }
      Object.assign(m.questions.find(x=>x.id===key)!,q);
    }
    for(const q of additions)m.questions.push({...q,view});
    if(!historical && !w.researchQuestion){
      const focus=topics.find(t=>t.id===w.topic)??topics.find(t=>t.status==="active")??topics[0];
      if(plan.kind==="report" && plan.researchQuestion)w.researchQuestion={text:plan.researchQuestion,source:"report",ref:view??w.id};
      else if(additions.length && plan.kind==="plan")w.researchQuestion={text:additions[0].text,source:"plan",ref:additions[0].id};
      else if(focus)w.researchQuestion={text:focus.question,source:"topic",ref:focus.id};
    }
    for(const topic of topics) {
      const previous=m.topics?.find(t=>t.id===topic.id);
      let q=m.questions.find(q=>q.id===topic.questionId && !q.disposition);
      if(!q && !["paused","closed"].includes(topic.status)){
        q={id:id(),event:"topic:"+topic.id,at:Date.now(),text:topic.question,view,
          state:topic.status==="waiting"?"waiting":"investigating"};
        m.questions.push(q);
        topic.questionId=q.id;
      }
      if(q && !q.disposition)q.text=topic.question;
      if(q && (topic.status==="active" || topic.status==="waiting") && !changes.has(q.id)){
        q.state=topic.status==="waiting"?"waiting":"investigating";
        q.reason=topic.reason;
        q.refs=topic.refs;
      }
      if(q && topic.status==="closed"){
        q.state="abandoned";q.disposition=topic.reason;q.reason=topic.reason;
      }
      rememberTopic(m,topic,revisions.get(topic.id));
      const status=topicTransition(previous,topic);
      if(status)receipt(m,w,{kind:"event",action:"研究课题变更",status,ref:topic.id,trigger:String(topic.version),
        result:w.snapshot});
      if(q && topic.reviewAt && (topic.reviewAt!==previous?.reviewAt || topic.version!==previous?.version)){
        for(const prior of m.work)if(prior!==w && prior.topic===topic.id && prior.trigger==="review" &&
          prior.state==="waiting" && !prior.dependency && !prior.dependencies?.length)stopBranch(m,prior,"复审时间已调整");
        const event="review:"+topic.id+":"+topic.reviewAt+":"+w.id;
        const next=enqueue(m,event,topic.question,{trigger:"review",question:q.id,topic:topic.id,topicVersion:topic.version,original:view,
          state:"waiting",observationOnly:true,tradeListRevision:w.tradeListRevision,
          wake:{kind:"time",at:topic.reviewAt,reason:topic.condition??topic.question}});
        receipt(m,next,{kind:"event",action:"课题复审",status:"waiting",ref:topic.id});
      }
      if(["paused","closed"].includes(topic.status))
        for(const row of m.work)if(row!==w && row.topic===topic.id)stopBranch(m,row,topic.reason);
    }
    if(plan.kind==="plan" && additions.length){
      w.anchors=[...new Set([...w.anchors??[],...additions.map(q=>q.id)])];
      for(const q of additions)receipt(m,w,{kind:"event",action:"Research in this work",status:"linked",ref:q.id});
    }
    if(changes.size || topics.length || additions.length)
      receipt(m,w,{kind:"event",action:plan.kind==="plan"?plan.reason:"按问题更新进度与关注范围",
        status:"recorded",ref:view});
  };
  // Resolve implicit closures again at commit. New sibling work may have
  // arrived while the risk check was pending.
  const changesWork=()=>topics.length>0 || m.work.some(row=>row!==w && row.question &&
    changes.get(row.question)?.disposition && activeWork(row) && row.stage!=="repair");
  return Object.assign(apply,{bindings,additions,changesWork});
}

// 同一课题的触发条件按数值与窗口比较，说明文案留在各自判断。不同问题或未补齐的历史窗口不能合并。
function sameWatch(prior:Work,topic:string|undefined,question:string|undefined,c:Condition,scope:MarketContext|undefined,at:number){
  if(!prior.wake || prior.state!=="waiting" || prior.dependency || prior.dependencies?.length ||
      prior.topic!==topic || prior.question!==question || JSON.stringify(prior.wakeScope)!==JSON.stringify(scope))return false;
  if(!scope || !["price","condition","bar"].includes(c.kind))return JSON.stringify(prior.wake)===JSON.stringify(c);
  const through=Math.max(prior.checkedThrough??0,(prior.wakeAfter??prior.at)/1000);
  if(Math.floor(through/scope.interval)<Math.floor(at/1000/scope.interval))return false;
  const key=({kind,product,at,deadline,price,direction,rule,and}:Condition)=>{
    const rules=[...new Set([rule,...and??[]].flatMap(r=>r?[JSON.stringify([r.metric,r.window,r.operator,r.threshold])]:[]))].sort();
    return JSON.stringify([kind,product,at,deadline,price,direction,rules]);
  };
  return key(prior.wake)===key(c);
}

export function prepareMonitors(m:Mandate,w:Work,plan:Judgment,obs?:Observation,supplements:Observation[]=[],bindings=new Map<string,string>()) {
  if(w.riskReview && plan.monitors.length)
    throw new AnswerIssue("plan","Position reviews cannot edit monitors. Use next for a read-only check.",[],"denied","monitors");
  const observationOnly=w.riskReview?true:w.observationOnly;
  const watches:{id?:string;topic?:string;condition?:Condition;scope?:MarketContext}[]=[];
  const policyCandidates:MonitorCandidate[]=[];
  function scopeFor(c:Condition) {
    const matches=(s:Observation)=>(!c.product || s.scope.products.includes(c.product)) &&
      (c.interval??obs?.scope.interval)===s.scope.interval;
    const source=obs && (matches(obs)?obs:supplements.find(s=>s.origin===obs.id && s.scope.pool===obs.scope.pool &&
      s.as_of===obs.as_of && matches(s) && validWake(c,s)));
    if(c.interval && !source)throw new AnswerIssue("plan","Fetch evidence at the same cutoff for the "+c.interval+" second interval before registering this monitor.",[],"unavailable_period","interval");
    if(c.kind==="scan")throw new AnswerIssue("plan","Use next.kind=scan instead of a scan monitor.",[],"monitor_shape","monitors");
    if(!validWake(c,source))throw new AnswerIssue("plan","Check the monitor product, interval, source and time.",[],"monitor_condition","condition");
    if(!source)return;
    const allowed=source.instruments.filter(({product:p})=>
      (!w.targetMarkets || w.targetMarkets.includes(p.market)) &&
      (!w.tradeList?.length || listedProduct(p,w.tradeList)) &&
      (!w.requestScope?.products.length || w.requestScope.products.includes(p.id))).map(i=>i.product.id);
    if(c.product && !allowed.includes(c.product) || c.kind==="bar" && !allowed.length)
      throw new AnswerIssue("plan","Monitor product outside the mandate.",[],"denied","product");
    return {...source.scope,products:c.product?[c.product]:allowed};
  }
  for(const row of plan.monitors) {
    const prior=m.work.find(a=>a.id===row.id && a.state==="waiting" && a.wake && !a.dependency && !a.dependencies?.length);
    if(row.id && !prior)throw new AnswerIssue("plan","Use an existing monitor id only to edit or cancel. For new monitors omit id and keep each condition.",[],"monitor_condition","monitors.id");
    if(!row.cancel && !row.condition)throw new AnswerIssue("plan","Specify the monitor condition.",[],"monitor_shape","monitors.condition");
    const condition=row.cancel?undefined:row.condition;
    const topic=row.topic?(bindings.get(row.topic)??row.topic):prior?.topic??w.topic;
    if(condition && topic && !m.topics?.some(t=>t.id===topic) && ![...bindings.values()].includes(topic))
      throw new AnswerIssue("plan","Link an existing topic id or a new topic key.",[],"plan","monitors.topic");
    const scope=condition && scopeFor(condition);
    watches.push({id:prior?.id,topic,condition,scope});
    if(condition)policyCandidates.push({id:prior?.id,topic,condition,scope,observationOnly,revision:w.revision});
    else if(row.cancel && prior?.wake)
      policyCandidates.push({id:prior.id,topic:prior.topic,condition:prior.wake,scope:prior.wakeScope,
        observationOnly:!!prior.observationOnly,revision:prior.revision,cancel:true});
  }
  // 现有巡查只在新事实到达时唤醒。这里不额外排队，也不产生等本人补件的工作。
  if(plan.next.kind==="scan"){
    const {reason,at,deadline,price,rule,and,direction,product}=plan.next;
    const commitment=/\b(?:recheck|review|verify|reassess|revisit|evaluate)\b.{0,40}\bnext (?:[0-9]+[mhd] )?(?:closed? )?(?:bar|candle|close)\b|(?:下[一个根]+|下根).{0,18}(?:收盘|K线).{0,20}(?:复核|复查|再查|重新评估)/i;
    if(!plan.monitors.some(m=>!m.cancel && ["bar","time"].includes(m.condition?.kind??"")) &&
      !plan.topics.some(t=>t.reviewAt) && commitment.test([reason,plan.followup,plan.claim].filter(Boolean).join("\n")))
      throw new AnswerIssue("plan","A next-close review was promised. Schedule a bar or time, or clarify that you only want new events.",
        [],"monitor_shape","next.kind");
    if(!obs || !reason.trim() || plan.next.interval || at || deadline || price || rule || and?.length || direction || product)
      throw new AnswerIssue("plan","沿用投资巡查时仅填写 kind=scan 和 reason。指定时点或条件请另设监控");
  }else if(plan.next.kind!=="none") {
    const scope=scopeFor(plan.next);
    watches.push({topic:w.topic,condition:plan.next,scope});
    policyCandidates.push({topic:w.topic,condition:plan.next,scope,observationOnly,revision:w.revision});
  }
  return (view:string,at:number)=>{
    const policy=evaluateMonitorPolicy({mandate:m,work:w,candidates:policyCandidates,nowMs:at});
    if(!policy.allowed){
      const cooldown=policy.reasons.find(reason=>reason.includes("cooldown"));
      throw new AnswerIssue("plan",policy.reasons.join("; "),[],cooldown?"monitor_cooldown":"monitor_policy","monitors");
    }
    for(const [index,item] of watches.entries()) {
      if(item.id)stopBranch(m,m.work.find(a=>a.id===item.id)!,"负责人调整了关注条件");
      const c=item.condition;
      if(!c || c.kind==="none")continue;
      if(!item.topic && c===plan.next && c.product){
        // 普通巡查只更新了这一产品的一个课题时，后续条件沿原题继续。
        const product=obs?.instruments.find(i=>i.product.id===c.product)?.product;
        const matches=product && m.topics?.filter(t=>t.work===w.id && t.asset===assetKey(product) &&
          (t.status==="active" || t.status==="waiting"));
        if(matches?.length===1)item.topic=matches[0].id;
      }
      if(item.topic && m.topics?.some(t=>t.id===item.topic && ["paused","closed"].includes(t.status)))continue;
      const subject=item.topic?m.topics?.find(t=>t.id===item.topic):undefined;
      const question=subject?.questionId;
      const topicVersion=subject?.version;
      const existing=m.work.find(a=>a.revision===w.revision && !!a.observationOnly===!!observationOnly &&
        a.topicVersion===topicVersion && sameWatch(a,item.topic,question,c,item.scope,at));
      if(existing){
        if(c===plan.next && existing.original!==view)(existing.linkedViews??=[]).push(view);
        receipt(m,w,{kind:"event",action:"沿用已登记的关注条件",status:"reused",ref:existing.id});
        continue;
      }
      const watch=enqueue(m,"follow:"+view+":"+index,(c.kind==="input"?"等待补充 · ":"")+c.reason,
        {state:"waiting",wake:c,original:view,wakeScope:item.scope,wakeAfter:at,topic:item.topic,observationOnly,
          question,topicVersion,tradeListRevision:w.tradeListRevision});
      const window=item.scope && ["bar","price","condition"].includes(c.kind)?
        (c.product??item.scope.products.join("、"))+" · "+item.scope.interval+" 秒收盘 · ":"";
      receipt(m,watch,{kind:"event",action:window+c.reason,status:"waiting",ref:view});
    }
  };
}
