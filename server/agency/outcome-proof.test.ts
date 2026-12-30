import {expect,it} from "vitest";
import type {Mandate,Observation,Report,Work} from "../../shared/agency.ts";
import {auditSource} from "./audit-source.ts";
import {mature,questionDisposition} from "./outcome.ts";
import {preparePlan} from "./planning.ts";
import {briefing,factsForAgent,parseAction,shortWindow} from "./reasoning.ts";
import {proofHash} from "./independence.ts";
import {recordFeedback} from "./work-review.ts";
import {recordedReport} from "./review-evidence.ts";
import {originalAnswer} from "./cost-proof.ts";

const db=process.env.OMB_L4_AUDIT_DB;
function settled() {
  const {mandate:m,original}=auditSource(db!);
  const review=m.views.find(v=>v.at===Date.parse("2026-12-26T22:33:31.159Z"))!;
  const w=m.work.find(t=>t.id===review.work)!;
  const a=review.assessments![0];
  const q=m.questions.find(row=>row.event.startsWith("outcome:") && (row.id===a.ref || row.view===a.ref))!;
  const prior=m.views.find(row=>row.id===q.view)!;
  const known=new Set([q.id,prior.id,...a.refs]);
  const proof={read:original,reviewQuestion:q.id,known,uses:review.uses};
  return {m,w,q,a,prior,proof};
}

it.runIf(db)("requires a verified original and an independent result covering the cited market window",()=>{
  const {m,w,q,a,prior,proof}=settled();
  const check=(refs:string[],context=proof)=>questionDisposition(m,q,w,{...a,refs},context);
  expect(check(["reviewResult"]).canClose).toBe(true);
  expect(check(["0.bars"]).canClose).toBe(true);
  for(const ref of [q.id,prior.id,"0.focus","capital","not-a-result","1.bars"]){
    expect(check([ref],{...proof,known:new Set([...proof.known,ref])}).canClose).toBe(false);
  }
  expect(check(["reviewResult"],{...proof,reviewQuestion:"other"}).canClose).toBe(false);
  expect(check(["0.bars"],{...proof,known:new Set([q.id])}).canClose).toBe(false);
  expect(check(["0.bars","missing"]).canClose).toBe(false);
  expect(check(["0.bars"],{...proof,read:key=>proof.read(key===prior.outcome!.evidence?w.snapshot!:key)}).canClose).toBe(false);
  expect(questionDisposition(m,q,w,{...a,reason:" "},proof).canClose).toBe(false);
  expect(questionDisposition(m,q,{...w,revision:w.revision+1},a,proof).canClose).toBe(false);
  expect(questionDisposition(m,q,{...w,revisit:true},a,proof).canClose).toBe(false);
  expect(questionDisposition(m,{...q,event:"outcome:other"},w,a,proof).canClose).toBe(false);
  expect(questionDisposition(m,q,w,a).canClose).toBe(false);
});

it.runIf(db)("rechecks late independent obligations before applying a verified disposition",()=>{
  const {m,w,q,a,prior,proof}=settled();
  const obs=proof.read<Observation>(w.snapshot!);
  const action=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"已复核",
    next:{kind:"scan",reason:"Await fresh evidence"},assessments:[a],
    changes:[{question_id:q.id,state:"answered",reason:"Reviewed",refs:["0.bars"]}]}));
  if(action.kind!=="report")throw Error("Expected a report");
  const close=()=>preparePlan(m,w,action,proof.known,obs,[],[],proof);
  const before=close();
  const sibling={...w,id:"late",question:undefined,original:undefined,anchors:[],alsoTriggered:[],state:"waiting" as const,
    linkedViews:[prior.id],wake:{kind:"bar" as const,reason:"Follow up"}};
  m.work.push(sibling);
  expect(close).toThrow(/obligation/i);
  before("during-risk");
  expect(q.disposition).toBeUndefined();
  expect(sibling.state).toBe("waiting");
  m.work.pop();
  close()("review");
  expect(q).toMatchObject({state:"answered",answer:"review"});
});

it.runIf(db)("separates settled market evidence from eligibility for a live closure in window B",()=>{
  const {mandate:m,original:read}=auditSource(db!);
  const start=Date.parse("2026-12-28T05:48:02Z"),until=Date.parse("2026-12-28T14:23:58.914Z");
  const questions=m.questions.filter(q=>q.event.startsWith("outcome:") && q.at>=start && q.at<until);
  const before=JSON.stringify(questions);
  const statuses=questions.map(q=>questionDisposition(m,q,undefined,undefined,{read}));
  expect(questions).toHaveLength(36);
  expect(statuses.filter(s=>s.kind==="disposed")).toHaveLength(3);
  expect(statuses.filter(s=>s.kind==="inconclusive")).toHaveLength(2);
  expect(statuses.filter(s=>s.kind==="owner_pending")).toHaveLength(3);
  expect(statuses.filter(s=>s.kind==="domain_restricted").length).toBeGreaterThan(0);
  expect(statuses.some(s=>s.canClose)).toBe(false);
  expect(JSON.stringify(questions)===before).toBe(true);
});

function reviewWindow(){
  const originals=new Map<string,unknown>();
  const artifact=(data:unknown)=>{const key=proofHash(data);originals.set(key,structuredClone(data));return key;};
  const read=<T>(key:string)=>structuredClone(originals.get(key)) as T;
  const bar=(n:number)=>({t:(n-1)*60,close_at:n*60,available_at:n*60+1,c:100+n,source:"venue",quote_unit:"USD"});
  const scope={pool:"one",products:["BTC"],interval:60,lookback:12,include:["bars"],required:[]};
  const observation=(n:number)=>({id:"obs"+n,scope,as_of:n*60+2,
    instruments:[{product:{id:"BTC"},data:{bars:Array.from({length:n},(_,i)=>bar(i+1))}}]}) as unknown as Observation;
  const before=observation(1),obs=observation(7);
  const prior:Report={id:"prior",at:63_000,work:"original",revision:1,action:"wait",snapshot:artifact(before),
    claim:"待复核",counter:"",change:"",invalidation:"Reversal",uses:[],next:{kind:"bar",reason:"Check"},
    reviewWindow:{pool:"one",products:["BTC"],interval:60,bars:2,until:180}};
  const original:Work={id:"original",event:"scan",revision:1,task:"Check",at:62000,state:"done",
    finished:64000,artifact:artifact(prior),snapshot:prior.snapshot};
  prior.outcome=mature({read,artifact} as never,prior,observation(3));
  const q={id:"outcome:prior",event:"outcome:prior",at:183000,text:"Review",view:prior.id};
  const w:Work={id:"review",question:q.id,event:"review",revision:1,task:"Review",at:420000,
    state:"running",snapshot:artifact(obs)};
  const m={id:"m",domain:"investment",owner:1,status:"active",revisions:[{version:1,profile:{market:scope}}],
    views:[prior],questions:[q],work:[original,w],receipts:[],knowledge:[],attachments:[],studies:[]} as unknown as Mandate;
  const a={ref:q.id,result:"refuted" as const,reason:"Below threshold",refs:["0.bars"]};
  const report=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"复核",assessments:[a],
    next:{kind:"scan",reason:"Await new facts"},changes:[{question_id:q.id,state:"answered",reason:"Reviewed"}]}));
  if(report.kind!=="report")throw Error("Expected report");
  const known=new Set([q.id,"0.bars","capital","reviewResult"]);
  const shown={...briefing(obs,factsForAgent(obs),["0.bars"]).shown,
    reviewResult:{question:q.id,decisionAt:prior.at,outcome:prior.outcome},[q.id]:{...q,claim:prior.claim,counter:prior.counter,invalidation:prior.invalidation,action:prior.action}};
  const proof={read,reviewQuestion:q.id,known,shown};
  return {artifact,m,prior,w,q,obs,a,proof,report};
}

it("requires the exact supplied sample, including its revision, for an immediate outcome disposition",()=>{
  const {m,w,q,obs,a,proof,prior}=reviewWindow();
  const check=(shown:Record<string,unknown>,refs=a.refs)=>questionDisposition(m,q,w,{...a,refs},{...proof,shown});
  const preview=briefing(obs,factsForAgent(obs),[]).shown;
  expect(check(proof.shown).canClose).toBe(true);
  expect(check({...proof.shown,[q.id]:q}).canClose).toBe(false);
  expect(check({...proof.shown,[q.id]:{...q,claim:"Different claim"}}).canClose).toBe(false);
  expect(check(preview)).toMatchObject({kind:"missing_evidence",canClose:false});
  expect(check({} as never).canClose).toBe(false);
  const tampered=structuredClone(proof.shown);
  (tampered["0.bars"] as {last:{available_at:number}[]}).last[1].available_at++;
  expect(check(tampered).canClose).toBe(false);
  expect(check(proof.shown,["reviewResult"]).canClose).toBe(true);
  expect(check({reviewResult:{question:q.id,readBeforeAssessment:q.id}},["reviewResult"]).canClose).toBe(false);
  expect(check({reviewResult:{question:q.id,decisionAt:prior.at,outcome:{evidence:"other"}}},["reviewResult"]).canClose).toBe(false);
});

it("distinguishes a child evidence directory from the bars actually returned, compressed or opened",()=>{
  const {artifact,m,w,q,obs,a,proof}=reviewWindow();
  const child={...obs,id:"child",origin:obs.id};
  m.work.push({...w,id:"evidence",stage:"evidence",parent:w.id,state:"done",finished:w.at+1,artifact:artifact(child)});
  proof.known.add("evidence");
  const check=(data:unknown)=>{
    const shown={...proof.shown,evidence:{ref:"evidence",kind:"evidence",status:"done",...data as object}};
    return questionDisposition(m,q,w,{...a,refs:["evidence"]},{...proof,shown}).canClose;
  };
  expect(check({available:["0.bars"]})).toBe(false);
  expect(check({window:shortWindow(child)})).toBe(true);
  const data=(expanded:string[])=>({as_of:child.as_of,interval:child.scope.interval,
    data:briefing(child,factsForAgent(child),expanded).shown});
  expect(check(data([]))).toBe(false);
  expect(check(data(["0.bars"]))).toBe(true);
});

it("checks every incoming assessment source before allowing closure, including a second assessment",()=>{
  for(const patch of [{trigger:"paper"},{revisit:true},{scenario:{reserve:1}}]){
    const {m,w,obs,proof,report,prior}=reviewWindow();
    m.work.push({...m.work[0],id:"other",...patch});
    m.views.push({...prior,id:"other-view",work:"other"});
    proof.known.add("other-view");
    report.assessments!.push({ref:"other-view",result:"supported",reason:"Additional check",refs:["0.bars"]});
    expect(()=>preparePlan(m,w,report,proof.known,obs,[],[],proof)).toThrow(/paper|unverified|reconstructed/i);
  }
});

it("defers a same-report closure for a refuted capital position without dropping the assessment",()=>{
  const {m,w,q,obs,proof,report}=reviewWindow();
  const invalidation={...report.assessments![0],refs:["0.bars","capital"],positionInvalidated:"BTC"};
  report.assessments=[invalidation];
  expect(questionDisposition(m,q,w,invalidation,proof)).toMatchObject({canClose:false,kind:"obligation_pending"});
  const apply=preparePlan(m,w,report,proof.known,obs,[],[],proof);
  apply("review");
  expect(m.questions[0].disposition).toBeUndefined();
  expect(m.receipts).toContainEqual(expect.objectContaining({ref:q.id,status:"deferred"}));
  expect(report.assessments).toEqual([invalidation]);
});

it("withdraws prior answers through the original child, history, question and review aliases",()=>{
  const {m,w,q,prior,proof,artifact,report}=reviewWindow();
  m.work.push({...m.work[0],id:"child",parent:prior.work,stage:"evidence"});
  const aliases={"history/child":{source:"child"},"work/original/view/prior/v1":{},
    [q.id]:q,reviewResult:{question:q.id},prior:{id:prior.id},
    ownCounterexample:{original:prior.id,assessment:prior.id},unrelated:{}};
  const row={work:w.id,at:423000,kind:"model" as const,action:"Review",status:"received",id:"model",
    input:artifact({messages:[{role:"user",content:JSON.stringify({shown:aliases,pending:[q],available:[],results:[]})}]}),
    result:artifact({text:JSON.stringify(report)})};
  expect(Object.keys(recordedReport(m,w,row,proof.read!)!.shown)).toEqual(Object.keys(aliases));
  prior.withdrawn=430000;
  expect(Object.keys(recordedReport(m,w,row,proof.read!)!.shown)).toEqual(["unrelated"]);
});

it("rejects malformed child times, ambiguous shortcuts and supplements with the wrong origin",()=>{
  const {m,w,obs,proof,artifact,report}=reviewWindow();
  const child:Work={...w,id:"child",parent:w.id,stage:"evidence",state:"done",finished:w.at+1,
    artifact:artifact({...obs,origin:obs.id,id:"new"})};
  m.work.push(child);
  const shown={ref:"child",kind:"evidence",status:"done",citeAs:"R1"};
  const request=(results:unknown[])=>artifact({messages:[{role:"user",content:JSON.stringify({shown:{},pending:[],available:[],results})}]});
  const row={work:w.id,at:423000,kind:"model" as const,action:"Review",status:"received",id:"model",
    originals:{child:child.artifact!},input:request([shown]),
    result:artifact({text:JSON.stringify({...report,assessments:[],uses:[{ref:"R1",use:"adopt",reason:"Probe"}]})})};
  const check=()=>originalAnswer({mandate:m,original:proof.read} as ReturnType<typeof auditSource>,w,row);
  expect(check()?.uses[0].ref).toBe("child");
  row.input=request([shown,{...shown,ref:"other"}]);
  expect(check).toThrow();
  row.input=request([shown]);
  child.at=NaN;
  expect(check).toThrow();
  child.at=w.at;
  row.originals.child=child.artifact=artifact({...obs,origin:"other",id:"new"});
  expect(check).toThrow();
});

it("requires a verified recorded model input for a historical bar ref and preserves the raw receipt",()=>{
  const {m,w,q,obs,a,proof,artifact,prior}=reviewWindow();
  const review:Report={...prior,id:"assessment",work:w.id,at:430000,snapshot:w.snapshot,assessments:[a],outcome:undefined};
  Object.assign(w,{state:"done",finished:431000,artifact:artifact(review)});
  m.views.push(review);
  const request=(shown:Record<string,unknown>)=>artifact({messages:[{role:"user",content:JSON.stringify({
    shown,pending:[q],available:["0.bars"],results:[]})}]});
  const row={work:w.id,at:423000,kind:"model" as const,action:"Review",status:"received",id:"model",
    input:request(briefing(obs,factsForAgent(obs),[]).shown),result:artifact({text:JSON.stringify({kind:"report",...review})})};
  m.receipts.push(row);
  recordFeedback(m,w,review,obs,{artifact} as never);
  const check=()=>questionDisposition(m,q,undefined,undefined,{read:proof.read});
  const before=structuredClone(m.receipts);
  expect(check().canClose).toBe(false);
  expect(m.receipts).toEqual(before);
  row.input=request(proof.shown);
  expect(check().canClose).toBe(true);
  const result=row.result;
  for(const replacement of [{kind:"read",refs:[q.id],reason:"Read"},
    {kind:"report",...review,assessments:[{...a,result:"supported"}]},
    {kind:"report",...review,assessments:[{...a,ref:"other"}]},
    {kind:"report",...review,assessments:[{...a,refs:["capital"]}]},
    {kind:"report",...review,claim:"Other answer"}]){
    row.result=artifact({text:JSON.stringify(replacement)});
    expect(check().canClose).toBe(false);
  }
  row.result=result;
  row.input=request({...proof.shown,[q.id]:q});
  expect(check().canClose).toBe(false);
  row.input=request(proof.shown);
  m.receipts.shift();
  expect(check().canClose).toBe(false);
});

it("records the same report, independent position review and urgent notice while its outcome stays pending",async()=>{
  const {runner}=await import("./runner.ts");
  const {ROLE_IDS}=await import("./role-bindings.ts");
  const {m,w,q,obs,proof,artifact,report}=reviewWindow();
  const agent=ROLE_IDS.investChief;
  Object.assign(m.revisions[0].profile,{agent,memory:false,executionPolicy:"observe",delivery:{account:1,chat:1,title:"Private"}});
  Object.assign(obs.instruments[0].product,{market:"CRYPTO",venue:"venue",symbol:"BTCUSD"});
  Object.assign(obs,{accountGrant:{account_id:1,enabled:true,supported:true,revision:1},portfolio:{
    status:"AVAILABLE",venue:"venue",pool:"one",execution_account_id:1,accounts:[{id:1}],orders:[],
    positions:[{venue:"venue",venue_symbol:"BTCUSD",position_side:"BOTH",quantity:"-1"}]}});
  const fill={status:"EXECUTED",orders:[{order:"fill",symbol:"BTCUSD",state:"PROTECTED",quantity:"1",side:"SELL",reduce:false}]};
  m.views.unshift({id:"entry",work:"entry",revision:1,at:60000,intent:{pool:"one",targets:[{product:"BTC",quantity:"-1"}]},
    risk:{accountGrant:obs.accountGrant},execution:fill,uses:[]} as unknown as Report);
  m.work.unshift({id:"entry",event:"entry",task:"Entry",revision:1,state:"done",at:59000});
  Object.assign(w,{state:"ready",trigger:"review",observationOnly:true,snapshot:artifact(obs),savedReport:"response"});
  report.assessments![0]={...report.assessments![0],positionInvalidated:"BTC",refs:["capital"]};
  report.uses=[{ref:"capital",use:"adopt",reason:"Existing holding"}];
  const input={messages:[{role:"user",content:JSON.stringify({shown:{...proof.shown,capital:{}},pending:[q],available:[],results:[]})}]};
  m.receipts.push({work:"entry",kind:"tool",id:"receipt",action:"实盘派单",status:"EXECUTED",result:artifact(fill),at:61000},
    {work:w.id,kind:"model",id:"response",action:"Review",status:"received",at:425000,input:artifact(input),
      result:artifact({text:JSON.stringify(report)})});
  const ledger={all:()=>[m],save:()=>{},read:proof.read,artifact};
  let enabled=false;
  const calls:string[]=[];
  const host={available:()=>enabled && (w.state==="running" || !!w.savedReport && w.state==="ready"),
    agents:()=>[{id:agent,name:"Lead"}],defaults:()=>({agent}),investmentLead:()=>agent,investmentOwner:()=>1,
    tool:async(_owner:number,name:string)=>{calls.push(name);return {status:"NO_INTENT",adjustments:[],conflicts:[],missing:[]};}};
  const runtime=runner(ledger as never,host as never,{verify:async()=>{}} as never,{tick:()=>{}} as never,
    undefined,{canMutateInvestmentPortfolio:()=>true});
  try{runtime.start();enabled=true;await runtime.pump(m);}finally{runtime.stop();}
  expect(calls).toEqual(["risk"]);
  expect(w.state).toBe("done");
  expect(m.questions.find(item=>item.id===q.id)?.disposition).toBeUndefined();
  const view=m.views.at(-1)!;
  expect(view.assessments).toEqual(report.assessments);
  expect(m.work.filter(item=>item.riskReview)).toMatchObject([{state:"ready",trigger:"risk",observationOnly:true,
    riskReview:{prior:"prior",discovery:view.id,product:"BTC"}}]);
  expect(m.delivery?.view).toBe(view.id);
});

it("checks every assessment in a recorded answer, even if only the first question is being closed",()=>{
  const {m,w,q,obs,a,proof,artifact,prior}=reviewWindow();
  const other={...prior,id:"second",work:"other",claim:"另一项判断"};
  const second={...q,id:"outcome:second",event:"outcome:second",view:other.id};
  m.questions.push(second);
  m.work.push({...m.work[0],id:"other",artifact:artifact(other)});
  const review:Report={...prior,id:"assessment",work:w.id,at:430000,snapshot:w.snapshot,
    assessments:[a,{...a,ref:second.id}],outcome:undefined};
  Object.assign(w,{state:"done",finished:431000,artifact:artifact(review)});
  m.views.push(other,review);
  const request=(open:boolean)=>artifact({messages:[{role:"user",content:JSON.stringify({
    shown:{...proof.shown,...(open?{[second.id]:{...second,claim:other.claim,invalidation:other.invalidation}}:{})},
    pending:[q,second],available:["0.bars"],results:[]})}]});
  const row={work:w.id,at:423000,kind:"model" as const,action:"Review",status:"received",id:"model",
    input:request(false),result:artifact({text:JSON.stringify({kind:"report",...review})})};
  m.receipts.push(row);
  recordFeedback(m,w,review,obs,{artifact} as never);
  const check=()=>questionDisposition(m,q,undefined,undefined,{read:proof.read});
  expect(check().canClose).toBe(false);
  row.input=request(true);
  expect(check().canClose).toBe(true);
});
