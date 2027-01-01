import { repairScope } from "../../../shared/telegram";
import { canRun, uncertainInference } from "../../../shared/agency";
import { useEffect, useState } from "react";
import { Clock3 } from "lucide-react";
import type { Efficiency, EfficiencyWindow, Mandate, Work } from "../../../shared/agency";
import type { RepairChange } from "../../../shared/telegram";
import { Artifact, detailHref, get, PageList, Raw, reportForWork, stamp, state } from "./common";
import { hitDetail, Receipts, triggerDetail } from "./Evidence";
import { assetName } from "./Universe";

const tasks:Record<NonNullable<Work["stage"]>,string>={
  nautilus_sim:"模拟交易",remember_method:"保存研究方法",
  memory_search:"补查记忆",memory_read:"读取共享原文",delegate:"专项查证",review:"历史复核",research:"研究测算",measure:"风控核算",skill:"技能复用",
  intelligence:"公开情报",fields:"冻结字段查询",program:"研究脚本",cli:"CLI 研发任务",evidence:"补查关联证据",discover:"发现线索",repair:"故障处理",
};
const triggers:Record<string,string>={...tasks,wait_investigation:"等待调查",signal:"信号池唤醒",owner:"用户交办",intake:"用户输入",ask:"追问",revise:"修订",risk:"风控退回",scan:"市场扫描",
  reserve:"现金预留",due:"到期",telegram:"Telegram",revisit:"原件重查",time:"定时",price:"价格",condition:"条件",bar:"收盘"};
const unit=(n?:number|null)=>n==null?"未知":n.toLocaleString("zh-CN");
const thread=(agent:string,id:string)=>"/agents?"+new URLSearchParams({thread:id,bot:agent});
const usage=(r:Pick<Efficiency,"requests"|"reported"|"input"|"output"|"cached">)=>
  r.requests && !r.reported && !r.input && !r.output?"用量未知":"已报输入 "+unit(r.input)+" / 输出 "+unit(r.output)+" / 缓存 "+unit(r.cached);

function PeriodUse({name,period:p}:{name:string;period:EfficiencyWindow}) {
  return <div className="tx-costs">
    <strong>{name} · 解决 {p.results} 项 · 进展 {p.progress} · 有条件等待 {p.waits} · 重复等待 {p.unchanged} · 暂无定论 {p.inconclusive} 次 · 每次判断 {unit(p.perJudgment)}</strong>
    <p>{stamp(p.since)}{p.until!==p.since?" 至 "+stamp(p.until):""} · 每项成果 {p.perResult==null?"暂不可算":unit(p.perResult)+" token"}</p>
    <small>{unit(p.works)} 项工作 · 判断 {unit(p.judgments)} 次 · 推理 {unit(p.requests)} 次 · 用量或缓存未知 {unit(p.unknownUsage)} 次 · 脚本 {p.scripts} 次 · 直接取数 {p.fields} 次 · 本人续做 {p.manualResumes} 次 · 首次推理到判断中位数 {p.elapsedMedianMs==null?"暂无":(p.elapsedMedianMs/1000).toFixed(1)+" 秒"}</small>
    <small>有依据 {p.withEvidence} · 说明反证或缺口 {p.counterexamples} · 完成只读核算 {p.risks} · 到期有数据 {p.reviewed} · 受阻或未确认 {p.failures}</small>
  </div>;
}

export function EfficiencySummary({updated}:{updated:number}) {
  const [data,load]=useState<Efficiency>(),[failed,fail]=useState(false);
  useEffect(()=>{
    let active=true;
    void get<Efficiency>("efficiency").then(v=>{if(active){load(v);fail(false);}}).catch(()=>{if(active)fail(true);});
    return ()=>{active=false;};
  },[updated]);
  if(failed)return <p role="alert">暂时无法取得投资用量。</p>;
  if(!data)return <p role="status">正在读取投资用量…</p>;
  return <section className="om-paper">
    <div className="tx-line"><h3>全部投资委托 · 模型用量</h3><small>单位为 token，缓存单列</small></div>
    <div className="tx-stat">
      <small>请求 {unit(data.requests)} 次 · 已报输入输出 {unit(data.reported)} 次 · 含缓存回执 {unit(data.cacheReports)} 次</small>
      <small>{usage(data)}</small><small>调用失败 {data.failures} · 原件复用 {data.reused} 次</small>
      {!!data.retries && <small>续做 {data.retries} 次 · 沿用原答复完成 {data.replays} 次 · 重新请求模型 {data.resumeCalls} 次</small>}
    </div>
    <p>解决 {data.completed} 个问题 · 研究进展 {data.progress} · 有条件等待 {data.waits} · 重复等待 {data.unchanged} · 暂无定论 {data.inconclusive} 次 · 未结问题 {data.unresolved} 个 · 受阻或未知 {data.failedWork}</p>
    <p>新增输入与输出 {unit(data.net)} · 每次判断 {unit(data.perJudgment)} · 每个已解决问题 {unit(data.perResult)}</p>
    <p>用量完整的工作 {unit(data.measuredWorks)} / {unit(data.sampleWorks)} 项
      {data.measuredWorks>1?<span> · 中位数 {unit(data.median)} · 95 分位 {unit(data.p95)}</span>:
        data.measuredWorks===1?<span> · 仅一项有完整数据，使用 {unit(data.median)} token</span>:" · 暂无可计算样本"}</p>
    {data.opportunities.map(s=><p key={s}>{s}</p>)}
    {!!data.comparisons.length && <details><summary>同类工作的用量与质量对照</summary>
      <p>按负责人、资金池、触发原因、取材范围、样本、费用和模型配置分组。前后各取相同数量的工作，每段最多 10 项。字段完整不代表判断正确。</p>
      <PageList items={data.comparisons} size={4} render={row=><article key={row.example.work} className="om-mini">
        <strong>{triggers[row.trigger]??row.trigger} · {state(row.mode)} · {row.model}</strong>
        <small>资金池 {row.pool.slice(0,8)} · {row.products} 项产品 · {row.interval/60} 分钟线</small>
        {row.prior && <PeriodUse name="前期" period={row.prior}/>}
        <PeriodUse name="最近" period={row.current}/>
        {!row.prior && <p>等待下一项同类工作。</p>}
        <a href={detailHref(row.example.mandate,row.example.view,"work",row.example.work)}>核对最近一项工作及回执</a>
      </article>}/>
    </details>}
    {!!data.groups.length && <details><summary>按 API、CLI、模型与触发原因查看</summary>
      <PageList items={data.groups} render={g=><div className="om-mini" key={JSON.stringify([g.source,g.instance,g.model,g.actualModel,g.effort,g.trigger])}>
        <strong>{g.source==="unknown"?"来源未知":g.source.toUpperCase()} · {g.model}{g.effort && " · "+g.effort} · {triggers[g.trigger]??g.trigger}</strong>
        <small>实际模型 {g.actualModel??"未回报"} · 失败或未确认 {unit(g.failures)} 次</small>
        <small>{g.instance && "实例 "+g.instance+" · "}调用 {unit(g.requests)} 次 · 已报输入输出 {unit(g.reported)} 次 · 含缓存回执 {unit(g.cacheReports)} 次</small><p>{usage(g)}</p></div>}/>
    </details>}
  </section>;
}

export function Repair({change:r,busy,decide}:{change:RepairChange;busy?:boolean;
  decide?:(action:"approve"|"defer"|"reject")=>unknown}) {
  return <section className="tx-costs">
    <strong>{r.service} · {r.decision?.action==="reject"?"已拒绝，未部署":r.status==="pending"?"等待批准":r.status==="unknown"?"操作或回执待核实":state(r.status)}</strong>
    <p>{r.problem}</p><p>影响 · {r.impact}</p><p>拟改范围 · {r.scope}　中断 · {r.interruption}</p>
    <p>验收项目 · {[r.check.source,r.check.product,r.check.field].filter(Boolean).join(" / ")}</p>
    {r.incident && <p>关联 {r.incident.count} 次 · 首次 {stamp(r.incident.first)} · 最近 {stamp(r.incident.last)}</p>}
    {r.request && <p>请求 · {state(r.request.status)} {r.request.message && " #"+r.request.message}</p>}
    {r.decision && <p>{r.decision.via==="web"?"Web":"Telegram"} · {({approve:"批准",defer:"暂缓",reject:"已拒绝",details:"查看详情"})[r.decision.action]} · {stamp(r.decision.at)}</p>}
    {r.task && <a href={thread(r.task.agent,r.task.thread)}>查看对应研发任务</a>}
    {r.issue && <p role="alert">{r.issue}</p>}
    {(r.before || r.live || r.result) && <p>变更前 {r.before?.version??r.result?.previous??"未知"} · 目标 {r.result?.target??"未知"} · 运行中 {r.live?.version??r.result?.running??"待核实"}</p>}
    {r.live && <p>当前进程 · {r.live.pid} · {r.live.location}</p>}
    {r.reading && <p>业务回查 · {r.reading}</p>}
    {r.recheckAt && <p>下次检查 · {stamp(r.recheckAt)}</p>}
    {r.result && <>
      <p>恢复核实 · {r.result.evidence}</p>{r.result.remaining && <p>待办 · {r.result.remaining}</p>}</>}
    {r.followup && <p>组件已就绪 · 原工作 {({pending:"等待接续",completed:"结果已保存",blocked:"仍受阻",inactive:"已失效"})[r.followup.state]}
      {r.followup.delivery && " · 业务投递 "+(r.followup.delivery==="published"?"已发布，未见下游接收":r.followup.delivery==="received"?"下游已接收":r.followup.delivery==="silent"?"仅记账":r.followup.delivery==="not_requested"?"未要求投递":state(r.followup.delivery))}</p>}
    {r.notification && <p>大总管结果通知 · {state(r.notification.status)}</p>}
    {!!r.refs.length && <p>相关证据 · {r.refs.join("、")}</p>}
    {decide && ["pending","deferred"].includes(r.status) && <div>
      <p>大总管请示 · 同意仅覆盖上述范围的修复、验证、部署、必要重启与失败恢复。与 Telegram 共用同一决定。</p>
      <div className="om-actions">
        {(["approve","defer","reject"] as const).map(decision=>
          <button key={decision} disabled={busy || decision==="defer" && r.status==="deferred"}
            onClick={()=>void decide(decision)}>
            {{approve:"同意修复并部署",defer:"暂缓",reject:"拒绝"}[decision]}</button>)}
      </div></div>}
  </section>;
}

export function Progress({m,work:w,act,busy}:{m:Mandate;work:Work;act:(data:Record<string,unknown>)=>Promise<unknown>;busy:boolean}) {
  const receipts=m.receipts.filter(r=>r.work===w.id);
  const calls=receipts.filter(r=>r.kind==="model");
  const last=calls.at(-1);
  const profile=m.revisions.find(c=>c.version===w.revision)?.profile;
  const check=w.wake && triggerDetail(w.wake,w.wakeScope?.interval??profile?.market?.interval);
  const task=w.stage?tasks[w.stage]:"投资负责人";
  const workLink=(id:string)=>detailHref(m.id,reportForWork(m,id)?.id,"work",id);
  const report=reportForWork(m,w.id);
  const parent=w.parent?m.work.find(row=>row.id===w.parent):undefined;
  const openParent=!w.parent || (parent && parent.revision===w.revision &&
    ["waiting","ready","blocked"].includes(parent.state) && !parent.dependency && !parent.repair && parent.stage!=="repair");
  const uncertain=w.native?.status==="unknown" || receipts.some(r=>
    r.kind==="model" && r.trigger!=="intake" && uncertainInference(r.status) || r.kind==="tool" && r.status==="unknown");
  const retry=w.state==="blocked" && canRun(m,w) && w.revision===m.revisions.at(-1)?.version &&
    openParent && !report && !w.repair && w.stage!=="repair" && !uncertain &&
    !w.native;
  const children=m.work.filter(c=>c.parent===w.id);
  const topic=m.topics?.find(t=>t.id===w.topic);
  return <div className="om-mini">
    <small><Clock3/>{task} · {state(w.state)} · {stamp(w.at)}{w.finished?" → "+stamp(w.finished):""}</small>
    <strong>{w.trigger==="wait_investigation"?"核查等待依据、反证、成本、执行资格及服务状态":w.task}</strong>
    {w.investigation && <p>调查依据 {w.investigation.views.length} 条 · {w.investigation.result?"已复核":
      w.investigation.followUp?<a href={workLink(w.investigation.followUp)}>核对后续结果</a>:"待查明"}
      {w.investigation.previous && <> · <a href={workLink(w.investigation.previous)}>上次未结调查</a></>}</p>}
    {w.problem && <p role="alert">{w.problem}</p>}
    {topic && <p>课题 · {topic.question}</p>}
    <div className="tx-stat">
      <small>委托第 {w.revision} 版</small>
      {w.once && <small>单次观察</small>}
      {receipts.some(r=>r.status==="correcting") && <small>自动纠正 {receipts.filter(r=>r.status==="correcting").length} / 2 次</small>}
      {w.trigger && <small>{triggers[w.trigger]??w.trigger}</small>}
      {w.researchMode && <small>{state(w.researchMode)}</small>}
      {w.tradeListRevision!=null && <small>名单第 {w.tradeListRevision} 版</small>}
    </div>
    {w.anchors?.map(id=>m.questions.find(q=>q.id===id)).map(q=>q && <p key={q.id}>回复原问题 · {q.text}</p>)}
    {!!w.tradeList?.length && <p>当时名单 · {w.tradeList.map(assetName).join("、")}</p>}
    {w.wake && <p>{w.state==="waiting"?"等待条件":"原定条件"} · {w.wake.reason}{check && " · "+check}</p>}
    {w.hit && <p>已触发 · {hitDetail(w)}</p>}
    {w.probeGap && <p>行情缺口 · {w.probeGap}{w.checkedThrough?" · 上次连续核实至 "+stamp(w.checkedThrough*1000):""}</p>}
    {w.alsoTriggered?.map(item=><p key={item.work}>同窗命中 · {item.reason}</p>)}
    {w.recall && <details><summary>GBrain · {state(w.recall.status)} · {w.recall.items.length} 条</summary>
      <PageList items={w.recall.items} render={k=><div className="om-mini" key={k.ref}><small>{k.source} · {stamp(k.at)}</small><p>{k.text}</p></div>}/>
    </details>}
    {w.native && <a href={thread(w.native.botId,w.native.threadId)}>{w.native.engine?"CLI 任务":"智能体任务"} · {w.native.selection.model} · {state(w.native.status)}</a>}
    {w.repair && <Repair change={w.repair} busy={busy} decide={m.status==="closed"?undefined:
      decision=>act({action:"repair",work:w.repair!.id,scopeProof:repairScope(w.repair!),decision})}/>}
    <div className="om-actions">
      {w.stage && ["program","skill","intelligence"].includes(w.stage) && <a href={"#lab?kind="+w.stage+"&row="+w.id}>研究室 · 查看{task}</a>}
      {w.parent && <a href={workLink(w.parent)}>上级工作</a>}
      {children.map(c=><a key={c.id} href={workLink(c.id)}>{c.stage?tasks[c.stage]:"下级工作"} · {state(c.state)}</a>)}
      {w.repair?.resumed && <a href={workLink(w.repair.resumed)}>恢复后的工作</a>}
      {report && <a href={detailHref(m.id,report.id)}>对应判断</a>}
      {report?.snapshot && <a href={detailHref(m.id,report.id,"evidence",w.id)}>当时输入</a>}
    </div>
    {retry && <div className="om-actions">
      {last?.status==="received" && last.input && last.result && !w.stage &&
        <button disabled={busy} onClick={()=>void act({action:"retry",work:w.id,replay:last.id})}>使用原答复续做</button>}
      <button disabled={busy} onClick={()=>void act({action:"retry",work:w.id})}>重新请求缺少的结果</button>
    </div>}
    {!!receipts.length && <details><summary>{receipts.length} 条回执 · 模型回执 {calls.length} 条 · 查看输入、输出与用量</summary>
      <Receipts m={m} rows={receipts} chronological/></details>}
    {w.artifact && <Artifact mandate={m.id} hash={w.artifact} title={task+" · 成果原件"}/>}
    {w.snapshot && <Artifact mandate={m.id} hash={w.snapshot} title={w.inputs?.sourceMode==="later"?"晚到样本 · 仅用于后续研究":"当时资金与行情"}/>}
    {w.evidence?.map((hash,i)=><Artifact key={hash} mandate={m.id} hash={hash} title={"关联证据 "+(i+1)}/>)}
    <Raw value={{work:w,profile}} title="工作来源、当时委托与交接"/>
  </div>;
}
