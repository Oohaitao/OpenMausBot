import type { Mandate, Observation, Report, Risk, Study, Work } from "../../shared/agency.ts";
import { digest, householdReserve, noticeTime } from "../life/commitments.ts";
import type { Host } from "./host.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import { cancelActive, current, enqueue, id, latest, question, receipt, type Ledger } from "./ledger.ts";
import { recordReview } from "./outcome.ts";
import { briefing, factsForAgent, instructions, investmentGuide, lifeGuide, parseAction, validWake, workContext, type Action, type Judgment } from "./reasoning.ts";

const shortError = (e: unknown) => e instanceof Error && !(e instanceof SyntaxError) ? e.message.slice(0,240) : "模型返回了不可识别的结果";
const reviewGuide = `只按所附材料进行一次独立核查，不推测原观点。区分探索期、留出期和未来验证。
严格使用以下 JSON 格式，kind 固定为英文 review。其余三项分别用简短中文给出实际结论，每项最多三句。
{"kind":"review","finding":"可核实的发现","counter":"反例或相反证据","unknowns":"缺项和结论边界"}`;
const ready = (m: Mandate, w: Work) => m.status==="active" && current(m).version===w.revision && w.state==="running";
const rejected = (risk?: Risk) => risk?.status === "RECONSIDER";

export function runner(ledger: Ledger, host: Host, memory: KnowledgeBase) {
  const active = new Set<string>(), probes = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;
  function choose(m: Mandate, w: Work, review: boolean) {
    const p = current(m).profile;
    const agent = host.agents().find(a=>a.id===p.agent);
    if (!agent) throw new Error("请选择当前可用的负责人");
    const saved = host.defaults();
    // A one-off choice ends with this work and its children. Wakes use current settings.
    const selected = w.override ?? (saved?.agent===agent.id ? saved.model : undefined) ?? agent.model;
    const selection = review ? w.reviewer ?? saved?.reviewer ?? selected : selected;
    if (!selection) throw new Error("需要为负责人选择推理 API，执行工具不提供推理");
    return { agent, selection };
  }

  async function infer(m: Mandate, w: Work, guide: string, input: object, review=false) {
    if (review && w.savedReport) {
      const source=m.receipts.find(r=>r.id===w.savedReport && r.work===w.id && r.kind==="model" && r.status==="received");
      if (!source?.result || !source.model)throw new Error("未找到复核原件");
      const action=parseAction(ledger.read<{text:string}>(source.result).text,true);
      delete w.savedReport;
      return {action,selection:source.model};
    }
    const { agent, selection } = choose(m,w,review);
    const request = { model:selection.model, actionStep:true, responseSchema:{}, outputReserveTokens:4000,
      outputTokenParameter:"max_completion_tokens" as const, reasoningEffort:selection.effort ?? selection.variant,
      messages:[{role:"system" as const,content:guide},{role:"user" as const,content:JSON.stringify(input)}] };
    const r = receipt(m,w,{kind:"model",action:review?"独立复核":"负责人判断",status:"requested",
      model:structuredClone(selection),input:ledger.artifact(request)});
    ledger.save(m);
    let result;
    try { result=await host.infer(agent.id,selection,request); }
    catch { r.status="unavailable"; throw new Error("推理服务当前不可用，任务仍在原处"); }
    Object.assign(r,{status:result.error ?? "received",request:result.requestId,actualModel:result.actualModel,
      usage:result.usage,result:ledger.artifact({text:result.text,finishReason:result.finishReason,error:result.error})});
    ledger.save(m);
    if (!ready(m,w)) throw new Error("委托已更新");
    if (result.error) throw new Error(result.error);
    return { action:parseAction(result.text,review), selection };
  }

  async function tool<T>(m: Mandate,w: Work,name: string,args: object) {
    if (!m.owner || m.domain!=="investment") throw new Error("需要已绑定的投资账户");
    const r = receipt(m,w,{kind:"tool",action:name,status:"requested",
      input:ledger.artifact({...args,...("snapshot" in args ? {snapshot:w.snapshot} : {})})});
    ledger.save(m);
    try {
      const result = await host.tool<T>(m.owner,name,args);
      r.result = ledger.artifact(result);
      r.status = "returned";
      return result;
    } catch {
      r.status = "unavailable";
      throw new Error("投资工具暂不可用 · "+name);
    } finally { ledger.save(m); }
  }

  function outputs(m: Mandate,w: Work) {
    return m.work.filter(a=>a.parent===w.id && a.artifact && a.state==="done").map(a=>{
      const detail = ledger.read<Record<string,unknown>>(a.artifact!);
      // The full list of sample ranges stays in the immutable research artifact.
      const {holdout_ranges: ranges, ...fields} = detail;
      return {ref:a.id, ...fields, ...(Array.isArray(ranges)?{ranges:ranges.length}:{})};
    });
  }

  function funds(m:Mandate,w:Work) {
    const minimum=householdReserve(m,ledger.all(),Date.now());
    if(w.scenario)minimum.reserve=Math.max(minimum.reserve,w.scenario.reserve);
    return minimum;
  }

  async function child(m: Mandate,w: Work) {
    const parent = m.work.find(row=>row.id===w.parent)!;
    const params = w.inputs!;
    if (w.stage === "research") {
      const observation = ledger.read<Observation>(w.snapshot!);
      let study = m.studies.find(s=>s.work===w.id);
      if (!study) {
        const result = await tool<Study>(m,w,"study",{...params,snapshot:observation});
        if (!ready(m,w)) return;
        const prior = ledger.all().filter(a=>a.owner===m.owner).flatMap(a=>a.studies).filter(s=>s.product.id===result.product.id);
        const overlaps = prior.filter(s=>s.sample_bounds && result.sample_bounds &&
          s.sample_bounds[0] < result.sample_bounds[1] && result.sample_bounds[0] < s.sample_bounds[1]);
        study={...result, id:id(), questionId:w.question!, at:Date.now(), work:w.id, parent:parent.id,
          attempts:overlaps.length+1, overlapping:overlaps.length>0};
        m.studies.push(study);
        const q=m.questions.find(row=>row.id===w.question)!;
        q.study=study.id;
        ledger.save(m);
      }
      const noSamples=study.training.n===0 && study.holdout.n===0;
      if (params.review && noSamples) {
        receipt(m,w,{kind:"event",action:"本次没有连续样本，跳过模型复核，交回负责人说明缺口",status:"recorded"});
      }
      if (params.review && !noSamples && !study.review) {
        const {holdout_ranges: ignored, ...research}=study;
        const {action,selection}=await infer(m,w,reviewGuide,{research},true);
        if (action.kind!=="review") throw new Error("复核原件缺失");
        study.review = ledger.artifact(action);
        study.reviewer=selection;
      }
      w.artifact=ledger.artifact({...study,review:study.review?ledger.read(study.review):undefined});
    } else if (w.stage==="measure") {
      const observation=ledger.read<Observation>(w.snapshot!);
      const risk = await tool<Risk>(m,w,"risk",{snapshot:observation,...params,...funds(m,parent)});
      w.artifact=ledger.artifact(risk);
    } else {
      const {action}=await infer(m,w,reviewGuide,params,true);
      if (action.kind!=="review") throw new Error("缺少要求的独立原件");
      w.artifact=ledger.artifact(action);
    }
    if (!ready(m,w)) return;
    w.state="done"; w.finished=Date.now();
    if (parent.state==="waiting" && parent.dependency===w.id) {
      parent.state="ready"; delete parent.dependency;
      receipt(m,parent,{kind:"event",action:"收到子任务成果",status:"received",ref:w.id,result:w.artifact});
    }
    ledger.save(m);
  }

  function delegate(m:Mandate, w:Work, action:Action, shown:Record<string,unknown>) {
    let stage: Work["stage"], task: string, inputs: Record<string,unknown>, q: string | undefined;
    if (action.kind==="study") {
      if (!w.snapshot || !ledger.read<Observation>(w.snapshot).scope.products.includes(action.product)) throw new Error("研究对象超出委托");
      if (!ledger.read<Observation>(w.snapshot).scope.include.includes("bars")) throw new Error("当前未允许使用价格数据");
      stage="research"; task=action.question;
      const {product,method,horizon,review}=action;
      inputs={product,method,horizon,review,question:task};
    } else if (action.kind==="measure") {
      if (!w.snapshot) throw new Error("缺少资金快照");
      stage="measure";task="测算组合影响";inputs={targets:action.targets,expires_at:action.expiresAt && Math.floor(action.expiresAt/1000)};
    } else if (action.kind==="delegate") {
      stage="delegate"; task=action.question;
      if (action.refs.some(ref=>!Object.hasOwn(shown,ref))) throw new Error("独立复核未找到引用的输入");
      inputs={question:task,criteria:action.criteria,evidence:Object.fromEntries(action.refs.map(ref=>[ref,shown[ref]]))};
    } else throw new Error("负责人需要提供工作成果");
    const event = [w.id,stage,JSON.stringify(inputs)].join(":");
    if (m.work.some(row=>row.event===event)) throw new Error("这项工作已有原件，等待负责人核对");
    if (stage === "research") {
      const existing=m.questions.find(item=>item.id===w.question && !item.study);
      q=existing?.id ?? question(m,w,task,latest(m)?.id).id;
    }
    const next=enqueue(m,event,task,{parent:w.id,stage,inputs,question:q,snapshot:w.snapshot,override:w.override,reviewer:w.reviewer});
    w.dependency=next.id;w.state="waiting";
    ledger.save(m);
  }

  async function finish(m: Mandate,w: Work,decision: Judgment,obs: Observation | undefined,known: Set<string>) {
    const action=decision.action;
    if (!validWake(decision.next,obs)) throw new Error("复核时间或市场条件需要修正");
    if (decision.uses.some(item=>!known.has(item.ref))) throw new Error("答复引用了未提供的证据");
    if (decision.next.kind==="none" && ["wait","unresolved"].includes(action)) throw new Error("等待时需要下次核查条件");
    const view: Report = {
      id:id(),previous:latest(m)?.id,reviewed:w.original,scenario:w.scenario,work:w.id,revision:w.revision,at:Date.now(),snapshot:w.snapshot,
      claim:decision.claim,counter:decision.counter,change:decision.change,invalidation:decision.invalidation,
      uses:decision.uses,action,next:decision.next,learning:decision.learning,finding:decision.finding,
    };
    if (obs) {
      if (["deliver","learn"].includes(action)) throw new Error("等待明确的投资判断");
      if (!decision.uses.length && action!=="unresolved") throw new Error("缺少可追溯的投资依据");
      if (action==="propose") {
        if(w.revisit)throw new Error("历史样本只能用于复核，请用最新事实单独评估敞口");
        if (!decision.targets.length || !decision.expiresAt || decision.targets.some(t=>!obs.scope.products.includes(t.product)))
          throw new Error("目标、产品范围或意图期限不完整");
        const measured=m.work.some(a=>a.parent===w.id && a.stage==="measure" && a.state==="done" &&
          JSON.stringify(a.inputs?.targets)===JSON.stringify(decision.targets));
        if (!measured) {
          delegate(m,w,{kind:"measure",targets:decision.targets,expiresAt:decision.expiresAt},{});
          return;
        }
        view.intent={id:id(),pool:obs.scope.pool,targets:decision.targets,expiresAt:decision.expiresAt,
          accounts:obs.portfolio.accounts.map(a=>a.id)};
      }
      const reserves=funds(m,w);
      view.risk=await tool<Risk>(m,w,"risk",{...reserves,snapshot:obs,targets:view.intent?.targets ?? [],
        expires_at:view.intent && Math.floor(view.intent.expiresAt/1000)});
      if (!ready(m,w)) return;
      const missing=obs.instruments.flatMap(item=>item.missing.filter(source=>obs.scope.required.includes(source)));
      if (missing.length) {
        view.risk.blockers.push("REQUIRED_MISSING:"+missing.join(","));
        if (view.intent) view.risk.status="RECONSIDER";
      }
    } else if (decision.targets.length || ["propose","hold"].includes(action)) {
      throw new Error("个人事项没有投资授权");
    }
    m.views.push(view);
    for (const q of m.questions.filter(q=>!q.disposition && known.has(q.id) && (!(w.scenario || w.revisit) || q.id===w.question))) {
      q.disposition=decision.disposition || decision.change || decision.claim;
      q.answer=view.id;
    }
    if (decision.followup && !w.scenario && !w.revisit) m.questions.push({id:id(),event:"followup:"+view.id,at:view.at,text:decision.followup,view:view.id});
    w.state="done";w.finished=Date.now();w.artifact=ledger.artifact(view);
    receipt(m,w,{kind:"event",action:"保存判断",status:"recorded",ref:view.id,result:w.artifact});
    const p=current(m).profile;
    if (rejected(view.risk) && !w.event.startsWith("risk:")) {
      const retry=enqueue(m,"risk:"+view.id,"独立核算退回，请重新评估目标或明确等待条件。"+view.risk!.blockers.join("、"),
        {original:view.id,override:w.override,reviewer:w.reviewer,context:w.context,scenario:w.scenario,replyTo:w.replyTo});
      question(m,retry,retry.task,view.id);
    } else {
      if (view.next.kind!=="none" && !w.scenario && !w.revisit) {
        const next=enqueue(m,"follow:"+view.id,view.next.reason,{state:"waiting",wake:view.next,original:view.id,wakeScope:w.context,wakeAfter:view.at});
        if (view.next.kind==="input") next.task="等待补充 · "+next.task;
      }
      const channel=w.replyTo ?? p.delivery;
      if (channel && !w.scenario && !w.revisit)
        m.delivery={view:view.id,state:"scheduled",id:"mandate-"+view.id,at:noticeTime(p,view),channel};
    }
    ledger.save(m);
  }

  // Validate the exact material shown on this turn, even after a restart.
  function reportSources(m:Mandate,w:Work) {
    const r=m.receipts.findLast(item=>item.kind==="model" && item.work===w.id);
    if (!r?.result || !r.input || r.status!=="received" || w.savedReport && w.savedReport!==r.id)
      throw new Error("未找到完整的原始答复");
    const request=ledger.read<{messages:{content:string}[]}>(r.input);
    const packet=JSON.parse(request.messages.at(-1)!.content) as {
      shown:Record<string,unknown>; pending:{id:string}[]; results:{id?:string;ref:string}[];
      prior?:{id:string}; cited?:{id:string}
    };
    const known=new Set(Object.keys(packet.shown));
    for (const q of packet.pending) known.add(q.id);
    for (const output of packet.results) {
      known.add(output.ref);
      if (output.id) known.add(output.id);
    }
    if (packet.prior) known.add(packet.prior.id);
    if (packet.cited) known.add(packet.cited.id);
    for (const k of m.knowledge) if (k.withdrawn) known.delete(k.id);
    return {known, result:r.result};
  }

  async function step(m: Mandate,w: Work) {
    if (w.revision!==current(m).version) {w.state="cancelled"; ledger.save(m);return;}
    w.state="running";delete w.problem;ledger.save(m);
    try {
      if (w.stage) return await child(m,w);
      const p=current(m).profile;
      const context=w.context ?? p.market;
      const reserve=funds(m,w);
      let obs: Observation | undefined;
      if (context) {
        if (!w.snapshot) {
          // A one-off chart selection expires after its judgment. Grade the trigger with
          // its own closes, then use the standing mandate for the next portfolio decision.
          const prior=w.wakeScope;
          const covered=prior && context.interval===prior.interval && context.include.includes("bars") &&
            context.lookback>=prior.lookback && prior.products.every(key=>context.products.includes(key));
          if (prior?.include.includes("bars") && !covered) {
            const quotes=await tool<Observation>(m,w,"market",{...prior,include:["bars"],required:["bars"]});
            if (!ready(m,w))return;
            recordReview(m,ledger,quotes);
            ledger.save(m);
          }
          obs=await tool<Observation>(m,w,"snapshot",context);
          if (!ready(m,w)) return;
          recordReview(m,ledger,obs);
          const automatic=w.wake || w.event.startsWith("due:") || w.event.startsWith("reserve-expired:");
          if (automatic && context.required.includes("bars") && !obs.instruments.some(i=>i.data.bars?.length)) {
            // Do not pay for another opinion on an empty market. The next close will wake this work.
            w.state="waiting";
            w.wake={kind:"bar",reason:"必看行情为空，等待下一根完整收盘后继续"};
            w.wakeAfter=Date.now();
            delete w.wakeScope;
            receipt(m,w,{kind:"event",action:w.wake.reason,status:"waiting"});
            ledger.save(m);
            return;
          }
          w.snapshot=ledger.artifact(obs);
          ledger.save(m);
        } else obs=ledger.read<Observation>(w.snapshot);
      }
      if (w.savedReport) {
        const {known,result}=reportSources(m,w);
        const action=parseAction(ledger.read<{text:string}>(result).text);
        if(action.kind!=="report")throw new Error("本次回执不是负责人判断");
        delete w.savedReport;
        return await finish(m,w,action,obs,known);
      }
      const refs=obs?factsForAgent(obs):{};
      const read=obs?briefing(obs,refs,w.expanded ?? []):{available:[],shown:{} as Record<string,unknown>};
      for (const file of m.attachments) read.shown[file.id]={name:file.name,body:file.body.slice(0,12000)};
      const knowledge=await memory.recall(m,p.goal+" "+w.task);
      if (!ready(m,w)) return;
      for (const k of knowledge.items) read.shown[k.ref]=k;
      const returned=outputs(m,w);
      const ctx=workContext(m,w);
      const input={...ctx, files:ctx.files.map(f=>({id:f.id,name:f.name,partial:f.partial})), ...read,
        memory:knowledge.status, results:returned, ...obs && {reserve,scope:obs.scope,observedAt:obs.as_of}};
      const {action}=await infer(m,w,instructions+(obs?investmentGuide:lifeGuide),input);
      if (action.kind==="read") {
        const refsToShow = action.refs.filter(k=>read.available.includes(k) && !w.expanded?.includes(k));
        if (!refsToShow.length) throw new Error("没有新的可用原件，已保留查询");
        w.expanded=[...w.expanded ?? [],...refsToShow];
        receipt(m,w,{kind:"tool",action:action.reason,status:"read",ref:refsToShow.join(",")});
        w.state="ready"; ledger.save(m); return;
      }
      if (action.kind!=="report") {
        const shown={...read.shown};
        for(const result of returned)shown[result.ref]=result;
        return delegate(m,w,action,shown);
      }
      await finish(m,w,action,obs,reportSources(m,w).known);
    } catch (error) {
      if (ready(m,w)) {
        w.state="blocked";w.problem=shortError(error);
        receipt(m,w,{kind:"event",action:w.problem,status:"blocked"});
      }
      ledger.save(m);
    }
  }

  async function pump(m: Mandate) {
    if (active.has(m.id) || !timer || !host.available()) return;
    active.add(m.id);
    try {
      while (m.status==="active" && timer && host.available()) {
        const w=m.work.find(a=>a.state==="ready" && a.stage) ?? m.work.find(a=>a.state==="ready");
        if (!w) break;
        await step(m,w);
      }
    } finally {active.delete(m.id);}
    if (m.status==="active") deliver(m);
  }

  function deliver(m:Mandate) {
    const d=m.delivery;
    if (!d || d.at>Date.now() || !["scheduled","pending","sending"].includes(d.state) || !host.available()) return;
    const v=m.views.find(v=>v.id===d.view)!;
    const w=m.work.find(row=>row.id===v.work)!;
    const reference=m.id+"/"+v.id;
    const result=host.notify(d.channel,d.id,reference,d.state==="scheduled"?digest(m,v,d.channel.chat<0):undefined);
    const status=result?.status ?? "unknown";
    if (status===d.state) return;
    d.state=status; d.message=result?.message;
    receipt(m,w,{kind:"message",action:"Telegram",status,ref:v.id,channel:d.channel,message:d.message});
    ledger.save(m);
  }

  function changedReserve(source: Mandate, targetId?: string) {
    if (source.domain!=="life" || !targetId) return;
    const target=ledger.get(targetId);
    if (!target || target.domain!=="investment" || target.owner!==source.owner || target.status!=="active") return;
    const reserve = householdReserve(target,ledger.all(),Date.now());
    const event="reserve:"+source.id+":"+current(source).version+":"+source.status+":"+JSON.stringify(reserve);
    if (target.work.some(w=>w.event===event)) return;
    cancelActive(target);
    const w=enqueue(target,event,"家庭现金预留约束变化。核算缺口并重议，不代替用户出售资产。");
    question(target,w,w.task,latest(target)?.id);
    ledger.save(target);
    void pump(target);
  }

  async function tick(m:Mandate) {
    const now=Date.now(), p=current(m).profile;
    if (!host.available()) return;
    if(m.delivery && ["pending","sending"].includes(m.delivery.state))deliver(m);
    if (m.status!=="active") return;
    if (p.until && p.until<=now) {
      cancelActive(m); m.status="closed";ledger.save(m);changedReserve(m,p.sharedWith);return;
    }
    if(m.delivery?.state==="scheduled")deliver(m);
    if (active.has(m.id)) return;
    if (p.reserveUntil && p.reserveUntil<=now && !(m.work.some(w=>w.event==="reserve-expired:"+current(m).version))) {
      const next=enqueue(m,"reserve-expired:"+current(m).version,"现金预留期限结束，请复核剩余约束");
      if (m.domain==="life") {next.state="done";next.finished=now;}
      ledger.save(m);changedReserve(m,p.sharedWith);
    }
    if (p.due && p.due<=now && !m.work.some(w=>w.event==="due:"+current(m).version) && latest(m)?.next.kind!=="none") {
      const planned=m.work.findLast(w=>w.wake && w.state==="waiting");
      for(const w of m.work) if (w.wake && w.state==="waiting") w.state="cancelled";
      enqueue(m,"due:"+current(m).version,"承诺已经到期，核对交付情况与缺口",
        {original:planned?.original,wakeScope:planned?.wakeScope});
      ledger.save(m);
    }
    for (const w of m.work) {
      if (w.state!=="waiting" || !w.wake) continue;
      const c=w.wake,scope=w.wakeScope??p.market;
      let triggered=(c.kind==="time" && !!c.at && c.at<=now) || (!!c.deadline && c.deadline<=now);
      if (!triggered && (c.kind==="bar" || c.kind==="price") && scope && m.owner && (probes.get(w.id)??0)<=now) {
        const after=Math.floor((w.wakeAfter??w.at)/1000);
        if (Math.floor(now/1000/scope.interval)<=Math.floor(after/scope.interval)) continue;
        probes.set(w.id,now+30_000);
        try {
          const result=await host.tool<{changed:boolean}>(m.owner,"changed",{context:scope,after,
            threshold:c.kind==="price"?{product:c.product,direction:c.direction,price:c.price}:undefined});
          triggered=result.changed;
        } catch { continue; }
      }
      if (triggered && w.state==="waiting" && w.revision===current(m).version && m.status==="active") {
        w.state="ready";probes.delete(w.id);
        receipt(m,w,{kind:"event",action:c.reason,status:"triggered",ref:w.original});
        ledger.save(m);
      }
    }
    await pump(m);
  }

  function start() {
    if (timer) return;
    const sweep=()=>{for(const m of ledger.all()) void tick(m).catch(()=>console.warn("Mandate wake failed",m.id));};
    timer=setInterval(sweep,10_000); timer.unref();
    for(const m of ledger.all()) {
      for (const w of m.work.filter(w=>w.state==="running" && !active.has(m.id))) {
        const pending=m.receipts.findLast(r=>r.work===w.id && r.kind==="model");
        // Never bill a second model call silently. Completed tools and files remain in the original work.
        if (w.stage && pending?.status==="received" && pending.result && pending.input && !w.artifact) {
          // A complete independent opinion can be attached without asking the provider again.
          w.savedReport=pending.id;
          w.state="ready";
        } else if (pending && !w.artifact) {
          w.state="blocked"; w.problem="推理在交接时中断，已保留请求与成果，请核对后续做";
        } else w.state="ready";
        ledger.save(m);
      }
    }
    sweep();
  }
  function stop() {clearInterval(timer);timer=undefined;}
  return {start,stop,pump,changedReserve,deliver};
}
