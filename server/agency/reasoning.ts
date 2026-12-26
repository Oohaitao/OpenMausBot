import { CLI_ENGINES } from "../../shared/agent-cli-config.ts";
import { z } from "zod";
import { AnswerIssue } from "./correction.ts";
import { repairAction } from "./repair.ts";
import { assetKey } from "../../shared/investment-scope.ts";
import { investmentMode } from "../../shared/agency.ts";
import type { Condition, Mandate, Observation, Source, Work } from "../../shared/agency.ts";
import { current, latest, topicFocus } from "./ledger.ts";

const optionalTime = z.string().nullish().transform(value => {
  if (!value) return undefined;
  if (!/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) throw new AnswerIssue("format","请提供带时区的时间");
  return Date.parse(value);
});
const code=z.string().trim().min(1);
const rule=z.object({
  metric:z.enum(["return_pct","range_pct","volume_ratio","taker_buy_ratio","distance_sma_pct","volatility_pct","close","funding_pct","oi_change_pct"]),
  window:z.number().int().min(1).max(2000), operator:z.enum(["gt","gte","lt","lte"]), threshold:z.number(),
}).strict();
const condition = z.object({
  kind: z.enum(["time","input","bar","price","condition","scan","none"]), reason: z.string(),
  interval:z.number().int().positive().optional(),
  at: optionalTime, deadline: optionalTime, rule:rule.optional(), and:z.array(rule).optional(), price: z.number().positive().optional(),
  direction: z.enum(["above","below"]).optional(), product: z.string().optional(),
}).strict();
const target = z.object({
  product: z.string(), weight: z.number(), stop: z.number().positive().nullish().default(null),
  take_profit:z.number().positive().nullish(), max_risk: z.number().min(0).max(1).nullish().default(null), exit: z.string(),
});
const use = z.object({ ref:z.string(), use:z.enum(["adopt","reject","cite"]), reason:z.string() });
const change=z.object({
  question_id:code, state:z.enum(["answered","investigating","waiting","abandoned","merged"]),
  reason:code, into:code.optional(), refs:z.array(code).default([]),
});
const topic=z.object({
  id:code.optional(), asset:code, question:code, reason:code, refs:z.array(code).default([]),
  status:z.enum(["active","waiting","paused","closed"]), condition:code.optional(), priority:code.optional(),
  hypothesis:code.optional(),counter:code.optional(),key:code.optional(),reviewAt:optionalTime,invalidation:code.optional(),
});
const judgment = z.object({
  kind: z.literal("report"), action: z.enum(["wait","hold","propose","deliver","learn","unresolved"]),
  claim: z.string().trim().min(1), counter: z.string().default(""), change: z.string().default(""),
  invalidation: z.string().default(""), uses: z.array(use).default([]), next: condition,
  ownerCorrection:z.object({quote:code,lesson:code,replaces:code.optional()}).optional(),
  experience:z.object({before:code,after:code,boundary:code,reason:code.optional(),invalidIf:code.optional(),supersedes:code.optional(),refs:z.array(code).min(1)}).optional(),
  reviewBars:z.number().int().min(1).max(1998).optional(),
  expiresAt: optionalTime, targets: z.array(target).default([]),
  learning: z.object({ exercise: z.string(), feedback: z.string(), issue: z.string() }).optional(),
  changes:z.array(change).default([]), topics:z.array(topic).default([]),
  monitors:z.array(z.object({id:code.optional(),topic:code.optional(),condition:condition.optional(),cancel:z.boolean().optional()})).default([]),
  notify:z.boolean().optional(),
  retireSkills:z.array(z.object({name:code,version:code,reason:code,refs:z.array(code).min(1)})).optional(),
  assessments:z.array(z.object({ref:code,result:z.enum(["supported","refuted","inconclusive"]),
    reason:code,lesson:code.optional(),refs:z.array(code).min(1)})).optional(),
  disposition: z.string().optional(), followup: z.string().optional(), finding: z.string().optional(),
});
export type Judgment = z.infer<typeof judgment>;
const runSource={source:code.optional(),sourceMode:z.enum(["original","later"]).optional()};
const study=z.object({kind:z.literal("study"),question:code,product:code,...runSource,
  method:z.enum(["drift","momentum","reversal","experiment"]),horizon:z.number().int().positive(),
  experiment:rule.extend({direction:z.enum(["long","short"]),and:z.array(rule).optional()}).optional()});
const evidence=z.object({kind:z.literal("evidence"),purpose:code,products:z.array(code).min(1),interval:z.number().int().optional(),
  factorHistory:code.optional(),
  lookback:z.number().int().min(1).max(2000).optional(),include:z.array(z.enum(["bars","book","derivatives","news","factors","signals"])).optional()});
const discover=z.object({kind:z.literal("discover"),query:z.string().default(""),offset:z.number().int().nonnegative().default(0)});
const delegate=z.object({kind:z.literal("delegate"),agent:code,question:code,criteria:code,refs:z.array(code).default([])});
const cli=z.object({kind:z.literal("cli"),question:code,criteria:code,refs:z.array(code).default([]),
  engine:z.enum(CLI_ENGINES).optional(),difficulty:z.enum(["normal","medium","complex"]).default("normal")});
const skill=z.object({kind:z.literal("skill"),product:code.optional(),name:code,version:code,refs:z.array(code).default([]),...runSource,question:code});
const measure=z.object({ kind:z.literal("measure"), targets:z.array(target).min(1), expiresAt:optionalTime });
const inputs=z.object({
  inputMode:z.enum(["single","basket"]), requiredFields:z.array(code).min(1),
  minimumBars:z.number().int().min(0).max(2000).default(0), intervalMode:z.enum(["fixed","independent"]).default("fixed"),
});
const fields=z.object({kind:z.literal("fields"),product:code,...runSource,
  group:z.enum(["bars","derivatives","book","factors","signals","news"]),fields:z.array(code).min(1),
  start:z.number().int().optional(),end:z.number().int().optional(),availableAfter:z.number().int().nonnegative().optional(),name:code.optional(),
  venue:code.optional(),provider:code.optional(),order:z.enum(["asc","desc"]).default("asc"),
  aggregate:z.enum(["rows","first","last","sum","mean","min","max","change_pct","percentile_rank"]).default("rows"),
  limit:z.number().int().min(1).max(200).default(20),offset:z.number().int().nonnegative().default(0)});
const program=z.object({kind:z.literal("program"),question:code,product:code.optional(),...runSource,code:code.max(30000).optional(),fromMethod:code.optional(),
  saveAs:z.object({name:code,version:code,applies:code,inputs}).optional()});
const intelligence=z.object({kind:z.literal("intelligence"),query:code,official:z.boolean().optional(),offset:z.number().int().nonnegative().default(0),
  source:code.optional()});
const memorySearch=z.object({kind:z.literal("memory_search"),query:code,complex:z.boolean().optional()});
const memoryRead=z.object({kind:z.literal("memory_read"),ref:code,next:z.boolean().optional()});
const methods=[evidence,discover,fields,study,delegate,cli,skill,measure,program,intelligence,memorySearch,memoryRead] as const;
export const jobSchema=z.discriminatedUnion("kind",methods);
export type Job = z.infer<typeof jobSchema>;
const actions=z.discriminatedUnion("kind",[
  judgment,...methods,repairAction,
  z.object({kind:z.literal("read"),refs:z.array(code).min(1),reason:code}),
  z.object({kind:z.literal("parallel"),jobs:z.array(jobSchema).min(1)}),
  z.object({kind:z.literal("plan"),changes:z.array(change).default([]),topics:z.array(topic).default([]),
    questions:z.array(code).default([]),reason:code}),
]);
export type Action = z.infer<typeof actions>;

export function parseAction(answer:string):Action {
  const parsed=JSON.parse(answer.trim().replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,""));
  const action=actions.safeParse(parsed);
  if(!action.success)throw new AnswerIssue("format","请核对动作字段："+action.error.issues.slice(0,4).map(i=>(i.path.join(".")||"kind")+" "+i.message).join("；").slice(0,350));
  return action.data;
}

// Only offer operations the host implements. Parallel tool calls share the same frozen input.
export const researchTools = methods.map(schema=>{
  const name=schema.shape.kind.value;
  const description={
    evidence:"同一截止时间按需补查完整产品编号的行情与情报，可跨资产。用途写入 purpose。查单项因子历史时 include 含 factors，factorHistory 指定因子名，lookback 指定窗口数。",
    discover:"查找产品编号、新线索或目录下一页。query 可填代码或关键词。",
    intelligence:"公开情报本地检索，official=true 查美联储、美国劳工统计局和欧洲央行原稿，默认查订阅源。后到资料单列。翻页沿用 query、official 和原 source。",
    study:"对已取得的行情做可重复的条件实验。source 可以是补查任务的 ref。",
    fields:"从冻结数据取列/聚合。source=补查 ref 或 wake.window。start/end 含两端，availableAfter 按可见时间增量。venue=产品场所，provider=数据源。因子/信号用 name。取最近 limit 条，默认20，order 为页内顺序。change_pct 首尾，percentile_rank 最新分位。",
    program:"Python 可 import qtmath。code 或 read 后的 fromMethod 二选一。dataset['instruments'][i]['data']['bars'] 有 t/close_at/closedUTC/o/h/l/c/v/q。result 为字符串键 JSON 对象。saveAs.inputs 声明字段如 bars.c、所需根数和周期依赖。single 指定 product，basket 固定顺序。",
    delegate:"把具体问题交给可用专业智能体。agent 使用提供的编号，交回事实和原始出处。",
    cli:"委派独立 CLI 在研究目录获取公开资料、编写研究程序或修复技能。明确成果要求。",
    skill:"复用已验证版本。多产品快照运行 single 时指定 product，可并行分别计算。",
    memory_search:"按需补查方法、跨资产经验或反例。共享与私有共用本工作预算，复杂问题才指定 complex 提升至 9000。",
    memory_read:"用 hints、记忆目录或已读文档的 ref 取原件。技能目录不代表已读实现。续读须用上一原文窗口 ref 并设 next=true。仅体现在 shown 的原文可引用。",
    measure:"仅在确需比较方案时主动测算，不要求提交目标前先测算。",
  }[name];
  const json=z.toJSONSchema(schema,{io:"input",unrepresentable:"any",target:"draft-7"});
  delete json.$schema;
  delete (json.properties as Record<string,unknown>).kind;
  json.required=json.required?.filter(k=>k!=="kind");
  // Omit JSON-schema boilerplate only. Local Zod validation remains authoritative.
  const parameters=JSON.parse(JSON.stringify(json,(key,value)=>{
    if((key==="maximum" && value===Number.MAX_SAFE_INTEGER) || (key==="minimum" && value===Number.MIN_SAFE_INTEGER) ||
       (key==="minLength" && value===1) || (key==="default" && Array.isArray(value) && !value.length))return undefined;
    return value;
  })) as Record<string,unknown>;
  return {name,description,parameters};
});
export function modelAction(result:{text:string;toolCalls?:{name:string;arguments:string}[]}):Action {
  try {
    if(!result.toolCalls?.length)return parseAction(result.text);
    const jobs=result.toolCalls.map(call=>jobSchema.parse({...JSON.parse(call.arguments),kind:call.name}));
    return jobs.length===1?jobs[0]:{kind:"parallel",jobs};
  } catch(error) {
    if(error instanceof SyntaxError)throw new AnswerIssue("format","请返回合法 JSON，补齐括号、引号及必要字段");
    if(error instanceof z.ZodError)throw new AnswerIssue("format","请核对工具参数："+error.issues.slice(0,4)
      .map(i=>i.path.join(".")+" "+i.message).join("；").slice(0,350));
    throw error;
  }
}

export function validWake(next: Condition, observation?: Observation) {
  if(next.kind!=="condition" && (next.rule || next.and?.length) ||
     next.kind!=="price" && (next.price!=null || next.direction) ||
     next.kind!=="time" && next.at!=null)return false;
  if(next.interval!=null && (!["bar","price","condition"].includes(next.kind) || next.interval!==observation?.scope.interval))return false;
  if (next.kind === "time" && (!next.at || next.at <= Date.now())) return false;
  if (next.deadline && next.deadline <= Date.now()) return false;
  if (next.kind === "price" && !(next.price && next.direction && next.product && observation?.scope.products.includes(next.product))) return false;
  if(next.kind==="condition" && [next.rule,...next.and??[]].some(r=>r && (
    (r.metric==="taker_buy_ratio" && (r.threshold<0 || r.threshold>1)) ||
    (["close","funding_pct"].includes(r.metric) && r.window!==1) || (r.metric==="volatility_pct" && r.window<2))))return false;
  if(next.kind==="condition" && (!next.rule || !next.product || !observation?.scope.products.includes(next.product)))return false;
  if(next.kind==="condition" && [next.rule,...next.and??[]].some(r=>r && ["funding_pct","oi_change_pct"].includes(r.metric)) &&
      !observation?.scope.include.includes("derivatives"))return false;
  if (["bar","price","condition"].includes(next.kind) && (!observation?.scope.include.includes("bars") || !observation.scope.products.length)) return false;
  return true;
}

export function factsForAgent(o: Observation) {
  const refs: Record<string, unknown> = {};
  // Expose balances and market coverage, not exchange order identifiers.
  const { orders, accounts, orders_authorized: _legacy, ...balance } = o.portfolio ?? {accounts:[]};
  const pending = orders?.map(item => {
    const {venue_symbol, side, position_side, quantity, order_type, price, trigger_price,
      price_kind, reduce_only, close_position, observed_at} = item as Record<string,unknown>;
    return {venue_symbol,side,position_side,quantity,order_type,price,trigger_price,price_kind,reduce_only,close_position,observed_at};
  });
  if(o.portfolio)refs.capital = { ...balance, accountCount:accounts.length, outstanding:pending?.length, pending, observed:o.as_of };
  for (const [index, item] of o.instruments.entries()) {
    const {product, data, recent_factors: _window, ...meta} = item;
    const closed=data.bars?.length??0, split=Math.floor(closed*7/10);
    // Each independent period needs a starting close. These are upper bounds before gaps and flat signals.
    const steps=Math.max(0,Math.min(split,closed-split)-1);
    // Directional studies spend h bars on the signal, one on entry and h on the outcome.
    const capacity=(samples:number)=>{
      const drift=Math.floor(steps/samples),momentum=Math.max(0,Math.floor((drift-1)/2));
      return {drift,momentum,reversal:momentum};
    };
    const research=closed?{unit:"bars",training:split,holdout:closed-split,
      maxHorizonForBoth:capacity(1),maxHorizonForTenEach:capacity(10),
      costsKnown:!!item.study_costs || (o.scope.feeBps!=null && o.scope.slippageBps!=null),
      beforeGaps:true,derivativeRows:data.derivatives?.length??0}:undefined;
    refs["product"+index] = {product, ...meta, research};
    for (const key of o.scope.include) {
      const rows = data[key] ?? [];
      if (rows.length) refs[index+"."+key] = rows;
    }
  }
  return refs;
}

// Preserve complete short OHLCV windows before allocating room for optional families.
// Omitted groups remain available through the evidence ref and the fields tool.
export function shortWindow(o:Observation) {
  if(!o.origin || o.scope.lookback>24 || o.instruments.length!==1)return;
  const i=o.instruments[0],series:Record<string,unknown>={},deferred:Record<string,number>={};
  let remaining=8500;
  for(const key of ["bars","derivatives","factors"] as const){
    const rows=i.data[key] as Record<string,unknown>[]|undefined;
    if(!rows?.length)continue;
    if(rows.length>96){deferred[key]=rows.length;continue;}
    const keys=[...new Set(rows.flatMap(r=>Object.keys(r)))];
    const constants:Record<string,unknown>={};
    for(const k of keys)if(rows.length>1 && rows.every(r=>Object.hasOwn(r,k) &&
      JSON.stringify(r[k])===JSON.stringify(rows[0][k])))constants[k]=rows[0][k];
    const columns=keys.filter(k=>!Object.hasOwn(constants,k));
    const group={constants,columns,values:rows.map(r=>columns.map(k=>r[k]??null))};
    const length=JSON.stringify(group).length;
    if(length>remaining){deferred[key]=rows.length;continue;}
    series[key]=group;
    remaining-=length;
  }
  if(Object.keys(series).length || Object.keys(deferred).length)return {
    product:i.product.id,units:i.units,interval:o.scope.interval,as_of:o.as_of,
    requested:i.requested,closed:i.closed,gaps:i.gaps,missing:i.missing,series,
    deferredToRead:Object.keys(deferred).length?deferred:undefined};
}

export function briefing(o: Observation, refs: Record<string, unknown>, expanded: string[]) {
  const shown: Record<string,unknown> = {};
  const available = Object.keys(refs);
  for (const ref of available) {
    const source = ref.split(".")[1] as Source | undefined;
    if (source && !o.scope.required.includes(source) && source !== "bars" && !expanded.includes(ref)) continue;
    const raw = refs[ref];
    if (source === "bars" && Array.isArray(raw)) {
      // An explicit read expands the latest complete sample. Larger samples stay with the math tool.
      const count = expanded.includes(ref) ? 60 : 3;
      const rows=raw.slice(-count).map(({close_at,available_at,...bar})=>({...bar,
        close_at, closedUTC:new Date(close_at*1000).toISOString(), available_at}));
      shown[ref] = { count: raw.length, last:rows };
    } else if (source==="factors" && o.origin && Array.isArray(raw) && raw.length>20) {
      shown[ref]={count:raw.length,last:raw.slice(-20),note:"完整序列可用 fields 按原补查编号读取"};
    } else shown[ref] = raw;
  }
  return { available, shown };
}

function factorNames(text:string) {
  const names=new Set(text.match(/[A-Z][A-Z0-9_]+/g));
  if(/主动(?:买|卖|成交)|TAKER/.test(text))names.add("TAKER_BUY_RATIO");
  if(/量能|放量|缩量|量比/.test(text))names.add("VOLUME_SMA_RATIO");
  if(/持仓量|未平仓|增仓|减仓|\bOI\b/.test(text))names.add("OI_CHANGE_PCT");
  if(/资金费率/.test(text))names.add("FUNDING_RATE");
  return names;
}

// 仅对负责人已提出的连续取证需求随快照取近几期。补查其他周期仍由负责人决定。
export function factorWindows(m:Mandate,w:Work) {
  if(w.once || w.scenario || w.revisit)return;
  const windows:Record<string,string[]>={};
  for(const t of m.topics??[]){
    if(!["active","waiting"].includes(t.status) || !t.asset.startsWith("CRYPTO/"))continue;
    const text=[t.question,t.condition,t.hypothesis].join(" ").toUpperCase();
    if(!/连续|分段|分时|序列|近.{0,4}根|多期/.test(text))continue;
    const names=[...factorNames(text)].filter(name=>name.includes("_"));
    if(names.length)windows[t.asset]=[...new Set([...windows[t.asset]??[],...names])];
  }
  return Object.keys(windows).length?windows:undefined;
}

// 只选原问题提到、且在本次快照内可见的字段。目录中的其余因子仍需主动读取。
export function focusEvidence(m:Mandate,w:Work,obs:Observation,shown:Record<string,unknown>){
  const previous=m.views.find(v=>v.id===w.original && !v.withdrawn);
  for(const [index,item] of obs.instruments.entries()){
    const topics=w.once?[]:m.topics?.filter(t=>t.asset===assetKey(item.product) && ["active","waiting"].includes(t.status))??[];
    const focus=[w.task,...topics.flatMap(t=>[t.question,t.condition,t.hypothesis]),
      (obs.instruments.length===1 || w.wake?.product===item.product.id) && previous?.invalidation].join(" ").toUpperCase();
    const names=factorNames(focus);
    type Factor=NonNullable<typeof item.recent_factors>[number];
    const selected=((item.data.factors??[]) as Factor[]).filter(row=>
      names.has(row.factor_name) && row.close_at<=row.available_at && row.available_at<=obs.as_of);
    const ref=index+".focus";
    if(!selected.length || !obs.scope.include.includes("factors"))continue;
    const interval=obs.scope.interval;
    const recent=item.recent_factors;
    const history=recent && !w.once?selected.flatMap(f=>{
      const prior=recent.filter(r=>r.factor_name===f.factor_name && r.source===f.source &&
        r.unit===f.unit && r.period===f.period && r.close_at<=r.available_at && r.available_at<=obs.as_of);
      if(!prior.length)return [];
      const series=[4,3,2,1].map(offset=>{
        const close=f.close_at-offset*interval;
        const row=prior.find(r=>r.close_at===close);
        return [close,row?.available_at??null,row?.value??null];
      });
      return [{name:f.factor_name,source:f.source,unit:f.unit,series}];
    }):[];
    const required=obs.scope.required.includes("factors");
    if(!required || history.length)shown[ref]={interval,product:item.product.id,factors:required?undefined:selected,
      history:history.length?history:undefined,note:history.length?
        "history 为当前值之前同源同周期的 [收盘UTC秒,可见UTC秒,值]，null 表示缺口，不能跨缺口推断连续性。":
        "仅列本周期相关值。其他周期或连续样本用 evidence 补查，不能将单点当成趋势。"};
  }
}

export function workContext(m: Mandate, w: Work, obs?:Observation, settingsError?:string) {
  const p = current(m).profile, v = w.revisit?undefined:latest(m);
  const sideQuestions=new Set(m.work.filter(a=>a.once && a.trigger==="ask").map(a=>a.question));
  const original=w.original?m.views.find(x=>x.id===w.original && !x.withdrawn):undefined;
  const {topic,candidates}=topicFocus(m,w,obs);
  const focus=new Set([w.question,topic?.questionId,...w.alsoTriggered?.map(t=>t.question)??[],...w.anchors??[]]);
  const questions=m.questions.filter(q=>q.id===w.question || !w.revisit && !w.once && !q.disposition && !sideQuestions.has(q.id));
  // 借自然判断带回一项同题或同产品的已到期反例，不另起模型任务或强行结题。
  const reviewed=new Set(m.views.flatMap(row=>row.withdrawn?[]:row.assessments?.filter(r=>{
    if(r.result!=="inconclusive")return true;
    const id=m.questions.find(q=>q.id===r.ref)?.view??r.ref;
    const prior=m.views.find(v=>v.id===id);
    return !prior || Math.max(prior.outcome?.assessedAt??0,(prior.corrections?.at(-1)?.at??0)*1000,
      (prior.signalReview?.status==="observed"?prior.signalReview.to:0)*1000)<=row.at;
  }).map(r=>r.ref)??[]));
  const eligible=obs && !w.revisit && !w.scenario && !w.once ? questions.filter(q=>{
    const correction=q.event.startsWith("revision:") || q.event.startsWith("outcome-revision:");
    if(!q.event.startsWith("outcome:") && !correction || !q.view || q.disposition || reviewed.has(q.id) ||
      !correction && reviewed.has(q.view))return false;
    const prior=m.views.find(row=>row.id===q.view && !row.withdrawn && !row.scenario);
    if(!prior || (correction ? !prior.corrections?.some(c=>c.at<=obs.as_of) :
      prior.outcome?.status!=="MARKET_ONLY" || prior.outcome.assessedAt>obs.as_of*1000))return false;
    const source=m.work.find(a=>a.id===prior.work);
    if(!source || source.once || source.revisit || source.scenario || source.context?.pool!==obs.scope.pool ||
       source.context.interval!==obs.scope.interval || !source.context.products.some(id=>obs.scope.products.includes(id)))return false;
    // Compare a settled hypothesis with its own version. A shared product alone does not identify the topic.
    const focusId=w.topic??topic?.id;
    if(!focusId)return true;
    return prior.subjects?.length?prior.subjects.some(t=>t.id===focusId):!source.topic || source.topic===focusId;
  }):[];
  const due=eligible.find(q=>q.id===w.question) ??
    (topic && eligible.findLast(q=>m.views.find(v=>v.id===q.view)?.subjects?.some(s=>
      s.id===topic.id && s.version===(w.topicVersion??topic.version)))) ?? eligible.at(-1);
  if(due)focus.add(due.id);
  const pending=questions.filter(q=>focus.has(q.id) || original && q.view===original.id || w.activeRead?.includes(q.id) ||
    q.event===w.event || q.event==="plan:"+w.id).map(({id,at,text,view,state,reason,event})=>({id,at,view,state,reason,
      text:event.startsWith("outcome:")?"到期复盘 · 原假设与反证是否仍成立？":text}));
  const visible=new Set(pending.map(q=>q.id));
  const backlog=questions.filter(q=>!visible.has(q.id)).map(q=>({id:q.id,state:q.state,
    title:q.event.startsWith("outcome:")?"到期复盘":q.text.slice(0,60)}));
  const topics=m.topics?.filter(t=>t.status!=="closed" || t.id===w.topic)??[];
  const open=m.work.filter(item=>item.state==="waiting" && item.wake && !item.dependency && !item.dependencies?.length);
  const unattended=topics.filter(t=>t.id!==w.topic && t.status!=="paused" && !m.work.some(a=>a.topic===t.id &&
    ["waiting","running","ready"].includes(a.state))).map(t=>t.id);

  return {
    timezone:p.timezone, domain:m.domain, goal:p.goal, limits:p.constraints, assessmentScope:w.assessmentScope??p.assessmentScope??"ACCOUNT",
    mode:obs && investmentMode(p,m.status,obs.accountGrant,w,settingsError),
    due:p.due && new Date(p.due).toISOString(), instruction:w.task, pending, backlog:backlog.length?backlog:undefined,
    ...(w.revisit?{review:"冻结的历史样本，只复核当时判断，不能据此提出新敞口。"}:{}),
    ...(w.scenario?{scenario:"只测算现金下限变化的影响，不改变长期授权与本人实际偏好。"}:{}),
    reviewQuestion:due?.id,
    prior:v && { id:v.id,subjects:v.subjects,reviewWindow:v.reviewWindow,claim:v.claim, counter:v.counter, action:v.action, invalidation:v.invalidation,
      outcome:v.outcome, corrections:v.corrections?.slice(-1), next:v.next, learning:v.learning, execution:v.execution && {status:v.execution.status,reason:v.execution.reason},risk:v.risk && {status:v.risk.status,conflicts:v.risk.conflicts,missing:v.risk.missing??v.risk.blockers,warnings:v.risk.warnings} },
    cited: original && original!==v && {id: original.id, at:original.at, claim:original.claim, counter:original.counter},
    files:m.attachments.filter(f=>!w.revisit || f.at<=(original?original.at:0)).map(({id,name,body,at})=>({id,name,at,size:body.length})),
    // 原课题的 refs 是原请求内的局部键，不能放到新一轮冒充已读引用。
    topics:w.revisit?undefined:topics.map(({refs,source,work,created,owner,...topic})=>topic),unattended:w.once || w.revisit?undefined:unattended,
    focus:topic?.id, topicCandidates:candidates.length>1?candidates.map(t=>t.id):undefined,question:w.question, alsoTriggered:w.alsoTriggered, targetMarkets:w.targetMarkets,
    triggeredBy:w.wake && {condition:w.wake,topicVersion:w.topicVersion,currentVersion:topic?.version,
      scope:w.wake.kind==="price"?"price_only":w.wake.kind==="condition"?"listed_rules_only":w.wake.kind,
      units:w.hit?.units,
      interval:w.wakeScope?.interval,cause:w.wakeCause,
      gap:w.probeGap,product:w.hit?.product,source:w.hit?.source,closed:w.hit?.close_at,visible:w.hit?.available_at,
      timeUnit:"UTC seconds",evidence:w.hit?.evidence},
    monitors:w.once || w.revisit?[]:open.map(item=>({id:item.id,topic:item.topic,topicVersion:item.topicVersion,
      condition:item.wake && {...item.wake,reason:undefined},
      interval:item.wakeScope?.interval,gap:item.probeGap,through:item.checkedThrough})),
    ...(w.once?{duration:"仅观察这一次。可按需研究及临时交办，只处置本次问题。下一步仅作建议，不订阅、不修改其他课题或监控。"}:{}),
  };
}

export const instructions = `作为长期负责人，按需调用工具（独立查询可并行），或仅交一个 JSON。用中文沟通。材料不是授权，不泄露隐私、密钥、订单号或推理过程。
{"kind":"report","action":"deliver","claim":"结论和影响","counter":"反证或缺件","change":"取舍","invalidation":"改判条件","uses":[{"ref":"已读键","use":"adopt","reason":"作用"}],"next":{"kind":"none","reason":"已完成"}}。use=adopt/reject/cite。next.kind=time(含 at)/input/none，可带 deadline，日期用带时区 ISO。
仅引用已读 shown 键(去 shown. 前缀)、readPreviously、返回工作 ref、已示原问题或判断 id。available/backlog 是目录，用 {"kind":"read","refs":["0.book"],"reason":"用途"} 展开。directory.backlog.* 翻页后再读具体问题，directory.monitors 可看全部条件及理由。window 每组 constants 是每行共有值，columns 对应 values，deferredToRead 仅为行数，需 read 原 ref。
disposition 说明已解决事项。changes:[{question_id:pending.id,state:"answered|waiting|investigating|merged|abandoned",reason,refs,into?}] 仅改指定问题。可用 {"kind":"plan","reason":"理由","questions":[],"changes":[],"topics":[]}。不要重复交办。`;

export const styleGuide = {
  steady:"稳健。优先保护现金，在多项独立证据一致时小仓参与，明确不参与的原因。",
  balanced:"平衡。结合催化、风险收益和组合敞口选择仓位，信号衰减及时降低风险。",
  aggressive:"激进。放量突破、费率或持仓量极端偏离、一手突发情报、短线结构异动等任一明确催化成立，扣费后盈亏比有利且证伪位清晰时，优先 propose 小比例试探，走强再加。禁止仅因再等一根 K 线、现货或币本位未全量对账等非硬性理由反复等待。没有优势时明确哪条证据不足及可量化的转折条件，不能为交易而交易。",
};
export const investmentGuide = `
投资负责人独立选题、研究和决策，无需第二模型或预先测算。action=hold/wait/unresolved/propose。实质变化才 notify:true。看 mode，本人授权的持续委托才可能执行，观察可提案，禁止自行下单。非空 tradeList 限新课题和目标，specific 再限本题。空名单自主发现。名单外可查证，始终核对存量持仓、挂单、保护和在途。以 capital 及当前硬风控为准，缺失不作零，历史记忆不能覆盖现实。区分产品、币种、场所和方向。
propose 带 expiresAt、targets:[{product:完整编号,weight:有符号净值比例或0退出,stop:止损价,take_profit?,max_risk,exit}]。开加仓写催化、扣费盈亏比、证伪位和试探风险。盈利评估移动保护或分批止盈，失效退出。
持续等待须有下一步。next 还可 scan(沿用巡查)、bar、price(product,price,direction=above|below)、condition(product,rule={metric,window,operator,threshold},and?:规则数组)。interval 秒，省略用主周期。其他周期先取同截止 evidence 或用 wake.window。taker_buy_ratio 为0到1，卖占比=1−买占比，百分数2表示2%。monitors:[{topic:课题id或新key,condition:同next,id?:更新}]，取消用{id,cancel:true}。持续有效者不重复登记。triggeredBy 只验证所列条件，deadline 不算命中，reviewBars 独立安排主周期反馈。单次可 none，不订阅。input 仅本人补件。
有 trigger.news 须在 uses 单列其事件、时点和影响，链接读 trigger.sources。信号唤醒须 adopt/reject trigger，说明数值、窗口及反证。盘中触发、报道和历史信号不替代当前行情。来源不等于执行场所。时间为 UTC 秒，close_at=closedUTC，先核可见时间、单位、缺口和同源性。短窗 series 按 columns 读 values，已含字段无需再取。补查用 source=工作ref或wake.window。后到资料仅 sourceMode=later 独立研究。OI和量不能唯一识别多空动机。
topics:[{asset:"CRYPTO/BTC",question,reason,status:"active|waiting|paused|closed",refs,hypothesis,counter,priority,condition,invalidation,reviewAt?,id?,key?}]。改旧题必给 id。unattended/attention 是待查线索。反复等待时调查约束、证据与方法，必要时独立立题，允许有据放弃。history/methods 先 read，研究注明样本与成本，study_costs 的 stress 是双边压力假设，不是实测滑点。留出不等于未来验证。允许学习时可保存经验证脚本或 retireSkills:[{name,version,reason,refs}]。公开调查可用 cli，勿发送私人数据。
记忆只对影响判断的已读 ref 写 adopt/reject 理由。核对 reviewQuestion 与 reviewResult、ownCounterexample 及原版本，区分同伴证据与亲历。assessments:[{ref:已读原判断或问题id,result:"supported|refuted|inconclusive",reason,refs:[新证据],lesson?}]。行情不等于成交，纠正不算新样本。亲历反例或独立研究可写 experience:{before,after,reason,boundary,invalidIf,refs,supersedes?}，refs 用复盘问题、已完成研究或完整 work/ 键。supersedes 仅独立推翻已读 self 方法。新认识未经验证视为假设。privateCorrection 为真且本人明确纠偏长期习惯时才写 ownerCorrection:{quote:原话,lesson,replaces?}。finding 写可复用教训与边界。记忆正文英文脱敏，不记权限、账户、金额、仓位、临时指令或脚本。
有原件的系统故障在允许时提交 {"kind":"repair","problem":"故障","impact":"影响","scope":"修复范围","interruption":"影响","refs":[],"service":"服务","check":{"source":"来源","product":"行情产品","field":"字段或CLI引擎"}}。选 capabilities.components 或 capital/catalog/行情源。资料、配置、额度不足或脚本错误不算正式故障。大总管请示获批后研发处理。`;

export const lifeGuide = `
生活、工作和学习委托只在原范围整理、起草和跟进。缺少文件时说清缺什么，记录等待条件，补齐后只续做剩余工作。
学习任务用 action=learn 并附 learning={"exercise":"新例题","feedback":"对上次作答的具体反馈","issue":"错误原因或待核实项"}。只凭阅读不能算掌握。
如果已完成，给出可直接使用的成果。只有在有必要时设置下一次唤醒。不要替本人外发、下单、预订或修改日程。`;
