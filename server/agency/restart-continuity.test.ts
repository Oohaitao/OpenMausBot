import { dirname } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { numberedDecision, type Bar, type Condition, type Mandate, type MarketHit,
  type Observation, type Receipt, type Work } from "../../shared/agency.ts";
import { mandateNoticeReceipt } from "../telegram-outbox.ts";
import { telegramStore } from "../telegram-store.ts";
import { auditSource } from "./audit-source.ts";
import { deliveryStatus, originalAnswer, verifiedDecision } from "./cost-proof.ts";
import type { Host } from "./host.ts";
import { createInferenceBreaker } from "./inference-breaker.ts";
import type { Ledger } from "./ledger.ts";
import { digest } from "./mandate-db.ts";
import { marketWakes, validMarketHit } from "./market-wakes.ts";
import { modelAction } from "./reasoning.ts";
import { workAuthor } from "./records.ts";
import { packetSnapshot, type Turn } from "./review-evidence.ts";
import { ROLE_IDS } from "./role-bindings.ts";

// Home-Intel boot boundary and service start from the journal, in UTC.
// Read committed originals only. Never start a runner or print private values.
const db=process.env.OMB_L4_AUDIT_DB;
const utc=(time:string)=>Date.parse("2026-12-26T"+time+"Z");
const stop=utc("09:16:09"),restart=utc("10:26:29.748");
type Monitor={id:string;condition:Condition;through?:number};
type Probe={request:{context:Observation["scope"];after:number;revision:string};
  inputs:Bar[];hit:MarketHit & {matched:boolean};observedAt:number;gaps:string[]};

function episode(file:string){
  const source=auditSource(file),m=source.mandate;
  const rows=(w:Work)=>m.receipts.filter(r=>r.work===w.id);
  const packet=(r:Receipt)=>packetSnapshot(source.original<{messages:Turn[]}>(r.input!).messages);
  const decision=(n:number)=>{
    const view=numberedDecision(m,n)!,work=m.work.find(w=>w.id===view.work)!;
    const receipts=rows(work),calls=receipts.filter(r=>r.kind==="model");
    const answer=originalAnswer(source,work,calls.at(-1)!)!;
    return {view,work,receipts,calls,answer};
  };
  const [plan,retry,pair,follow]=[310,311,312,313].map(decision);
  const second=m.work.find(w=>w.id===pair.work.alsoTriggered![0].work)!;
  const history=(work:Work)=>{
    const evidence=m.work.find(w=>w.parent===work.id && w.stage==="evidence")!;
    const obs=source.original<Observation>(evidence.artifact!);
    const bars=obs.instruments.find(i=>i.product.id===work.wake!.product)!.data.bars!;
    const basis=source.original<Observation>(work.snapshot!);
    expect(obs.origin===basis.id && obs.as_of===basis.as_of && obs.scope.interval===180 &&
      bars.every(b=>b.close_at<=b.available_at && b.available_at<=obs.as_of)).toBe(true);
    return bars;
  };
  return {source,m,rows,packet,plan,retry,pair,follow,second,history};
}

describe.runIf(db)("investment continuity across the December 26 reboot",()=>{
  let data:ReturnType<typeof episode>;
  beforeAll(()=>{data=episode(db!);});

  it("restores the overdue provider retry and refreshes only the unanswered request",()=>{
    const {source,m,plan,retry,packet,history}=data;
    const {work,receipts,calls,view}=retry,[failure,resumed]=calls;
    const backoff=receipts.filter(r=>r.status==="backoff"),refresh=receipts.filter(r=>r.status==="refreshed");
    expect(failure.status==="professional_provider_http_503" && backoff.length===1 &&
      backoff[0].ref===failure.id && backoff[0].at<stop && failure.retry!.after>stop &&
      failure.retry!.after<restart && m.receipts.every(r=>r.at<stop || r.at>restart)).toBe(true);
    const route=failure.model!;
    let now=failure.retry!.after-1;
    const gate=createInferenceBreaker({now:()=>now});
    gate.restore(m.receipts.filter(r=>r.at<stop));
    expect(gate.deferUntil(route)).toBe(failure.retry!.after);
    expect(gate.canAttempt(route).allowed).toBe(false);
    now=restart;
    expect(gate.canAttempt(route).allowed).toBe(true);
    expect(gate.canAttempt(route).allowed).toBe(false);
    expect(refresh.length===1 && refresh[0].at>restart && refresh[0].at<resumed.at &&
      refresh[0].result===work.snapshot && refresh[0].ref!==work.snapshot &&
      receipts.some(r=>r.kind==="tool" && r.result===refresh[0].ref && r.at<failure.at)).toBe(true);
    const old=source.original<Observation>(refresh[0].ref!),fresh=source.original<Observation>(work.snapshot!);
    expect(old.as_of===packet(failure).observedAt && old.as_of*1000<stop &&
      fresh.as_of===packet(resumed).observedAt && fresh.as_of*1000>=restart && fresh.as_of*1000<=resumed.at).toBe(true);
    const hit=source.original<Probe>(work.hit!.evidence!);
    const closes=history(work).filter(b=>b.close_at*1000>plan.view.at && b.available_at*1000<=hit.observedAt);
    expect(closes.length===3 && work.wake!.rule!.operator==="gt" &&
      closes.find(b=>b.c>work.wake!.rule!.threshold)?.close_at===utc("09:12:00")/1000 &&
      hit.hit.matched && hit.hit.close_at===closes[2].close_at && hit.hit.observed===closes[2].c &&
      same(hit.inputs,[{...closes[2],derivatives:null}]) && hit.observedAt<=failure.at &&
      same(work.hit,{...hit.hit,evidence:work.hit!.evidence})).toBe(true);
    expect(calls.slice(1).every(r=>r.status==="received" && same(r.model,route)) &&
      work.original===plan.view.id && view.reviewed===plan.view.id && view.previous===plan.view.id &&
      receipts.filter(r=>r.status==="triggered").length===1 && work.hit!.available_at*1000<failure.at).toBe(true);
    const recovered=createInferenceBreaker({now:()=>view.at});
    recovered.restore(m.receipts.filter(r=>r.at<=view.at));
    expect(recovered.deferUntil(route)).toBeUndefined();
  });

  it("accounts for every outstanding watch using the last pre-restart and first resumed inputs",()=>{
    const {packet,retry,pair,second,history}=data;
    const before=packet(retry.calls[0]).monitors as Monitor[];
    const after=packet(retry.calls[1]).monitors as Monitor[];
    const bars=history(retry.work).filter(b=>b.close_at>utc("09:12:00")/1000);
    expect(before.length===8 && new Set(before.map(w=>w.id)).size===8 && after.length===6 &&
      before.filter(w=>w.condition.kind==="condition").length===7 && bars.length===24 &&
      bars.every((b,i)=>b.close_at===utc("09:12:00")/1000+(i+1)*180)).toBe(true);
    const input=before.filter(s=>s.condition.kind==="input");
    expect(input.length===1 && after.some(s=>same(s,input[0]))).toBe(true);
    const hits:string[]=[];
    for(const watch of before.filter(s=>s.condition.kind==="condition")){
      const c=watch.condition,rule=c.rule!;
      expect(c.product===retry.work.hit!.product && c.interval===180 && rule.metric==="close" &&
        rule.window===1 && !c.and?.length && ["gt","lt"].includes(rule.operator) &&
        watch.through===utc("09:12:00")/1000).toBe(true);
      const hit=bars.find(b=>rule.operator==="gt"?b.c>rule.threshold:b.c<rule.threshold);
      if(hit){
        expect(hit.close_at*1000===utc("09:42:00") && hit.available_at*1000===utc("10:26:32")).toBe(true);
        hits.push(watch.id);
      }else expect(after.some(s=>same(s,{...watch,through:bars.at(-1)!.close_at}))).toBe(true);
    }
    expect(same(hits,[pair.work.id,second.id])).toBe(true);
  });

  it("restores both delayed closes as one read-only review, even after a second scheduler start",async()=>{
    const {source,m,rows,plan,retry,pair,second,history}=data;
    const watches=[pair.work,second],bars=history(retry.work);
    const probes=watches.map(w=>source.original<Probe>(w.hit!.evidence!));
    const at=probes[0].observedAt;
    // Project only registration fields and the last cursor from the *request*.
    // No later snapshots, answers, completed states or hit results enter the queue.
    const work=watches.map((w,i):Work=>{
      const {id,event,at,task,revision,original,wake,wakeScope,wakeAfter,topic,topicVersion,question,tradeListRevision}=w;
      const {after,revision:probeRevision}=probes[i].request;
      return {id,event,at,task,revision,original,wake,wakeScope,wakeAfter,topic,topicVersion,question,tradeListRevision,
        checkedThrough:after,probeRevision,state:"waiting"};
    });
    const state:Mandate={id:m.id,domain:m.domain,owner:m.owner,created:m.created,updated:stop,status:"active",
      revisions:m.revisions.filter(r=>r.at<stop),work,views:[],questions:[],studies:[],attachments:[],knowledge:[],
      receipts:m.receipts.filter(r=>work.some(w=>w.id===r.work) && r.at<stop)};
    const prior=state.receipts.length;
    for(const [i,w] of work.entries()){
      const {request,inputs,hit,gaps,observedAt}=probes[i];
      expect(state.receipts.filter(r=>r.work===w.id && r.status==="waiting" && r.ref===plan.view.id).length).toBe(1);
      expect(request.after*1000===utc("09:15:00") && observedAt===at && at>restart &&
        same(request.context,w.wakeScope) && inputs.length===1 && !gaps.length && hit.matched).toBe(true);
      const visible=bars.filter(b=>b.close_at>request.after && b.available_at*1000<=at);
      const first=visible.find(b=>b.c<w.wake!.rule!.threshold)!;
      expect(visible.indexOf(first)===8 && same(inputs[0],{...first,derivatives:null}) &&
        hit.observed===first.c && hit.close_at===first.close_at && hit.available_at===first.available_at).toBe(true);
      expect(validMarketHit(w,request.context,hit,hit.available_at*1000-1)).toBe(false);
      expect(validMarketHit(w,request.context,hit,hit.available_at*1000)).toBe(true);
    }
    // Only the archived batch may cross the tool boundary. Hash in memory
    // exactly as the host does; there is no database writer or dispatch path.
    let batches=0,saves=0;
    const deny=()=>{throw Error("Unexpected side effect during replay");};
    const sink:Ledger={
      artifact:value=>digest(JSON.stringify(value)),
      save:value=>{if(value!==state)deny();saves++;},
      read:source.original,all:deny,get:deny,presentation:deny,persisted:deny,summary:deny,close:deny,
      noticeCursor:deny,saveNoticeCursor:deny,hostIssues:deny,compatibilitySnapshot:deny};
    const input:Host={agents:deny,models:deny,available:deny,channels:deny,defaults:deny,infer:deny,notify:deny,
      async tool<T>(owner:number,name:string,body?:object){
        batches++;
        if(owner!==m.owner || name!=="changed-batch" ||
          JSON.stringify(body)!==JSON.stringify({probes:probes.map(p=>p.request)}))throw Error("Unexpected probe");
        return probes.map((p,i)=>({changed:true,hit:{...p.hit,inputs:p.inputs},gaps:p.gaps,
          revision:watches[i].probeRevision,through:p.hit.close_at})) as T;
      },
    };
    const clock=vi.spyOn(Date,"now").mockReturnValue(at);
    try{
      await marketWakes(sink,input)(state,at);
      const [main,merged]=work;
      expect(main.state==="ready" && merged.state==="done" && main.observationOnly && merged.observationOnly &&
        same(main.hit,pair.work.hit) && same(merged.hit,second.hit) && same(main.alsoTriggered,pair.work.alsoTriggered)).toBe(true);
      const expected=watches.flatMap(rows).filter(r=>r.status==="triggered" || r.status==="reused");
      const facts=(r:Receipt)=>[r.work,r.ref,r.action,r.status,r.result];
      expect(expected.length===3 && same(state.receipts.slice(prior).map(facts),expected.map(facts))).toBe(true);
      const later=at+60_000;
      clock.mockReturnValue(later);
      await marketWakes(sink,input)(state,later);
      expect([batches,saves,state.receipts.length-prior,work.filter(w=>w.state==="ready").length]).toEqual([1,1,3,1]);
    }finally{clock.mockRestore();}
  });

  it("carries the original question through both results and a later independent close",()=>{
    const {m,rows,plan,retry,pair,second,follow,packet,history}=data;
    const {topic,question}=retry.work;
    const watches=m.work.filter(w=>w.original===plan.view.id && w.wake);
    expect(!!question && !!topic && plan.answer.monitors.length===3 && watches.length===3 &&
      new Set(watches.map(w=>w.event)).size===3 && same(watches.map(w=>w.id),[retry.work.id,pair.work.id,second.id])).toBe(true);
    for(const w of watches){
      expect(w.state==="done" && w.wakeAfter===plan.view.at && w.topic===topic && w.question===question &&
        w.topicVersion===retry.work.topicVersion && w.task===w.wake!.reason &&
        plan.answer.monitors.filter(c=>c.topic===topic && same(c.condition,w.wake)).length===1 &&
        rows(w).filter(r=>r.status==="waiting" && r.at<stop && r.ref===plan.view.id).length===1).toBe(true);
    }
    expect(!second.artifact && !m.views.some(v=>v.work===second.id) &&
      !rows(second).some(r=>r.kind==="model" || r.kind==="message") &&
      rows(second).filter(r=>r.status==="reused" && r.ref===pair.work.id && r.result===second.hit!.evidence).length===1).toBe(true);
    expect(pair.work.alsoTriggered!.length===1 && pair.work.alsoTriggered![0].reason===second.wake!.reason &&
      same(pair.work.alsoTriggered![0].hit,second.hit) && pair.view.previous===retry.view.id &&
      pair.view.reviewed===plan.view.id && !pair.answer.monitors.length && !m.work.some(w=>w.original===pair.view.id && w.wake)).toBe(true);
    for(const d of [retry,pair,follow]){
      const context=d===retry?plan:retry;
      const text=context.answer.topics.find(t=>t.id===topic)!.question;
      const change=d.answer.changes.find(c=>c.question_id===question)!;
      expect(d.work.question===question && d.work.topic===topic && change.state==="investigating" &&
        !!change.reason.trim() && change.refs.length>0 && change.refs.every(ref=>d.answer.uses.some(u=>u.ref===ref && u.use==="adopt")) &&
        d.answer.uses.some(u=>u.ref==="trigger" && u.use==="adopt")).toBe(true);
      for(const r of d.calls){
        const p=packet(r);
        expect(p.question===question && p.pending.some(q=>q.id===question && "text" in q && q.text===text) &&
          same(p.shown.trigger,d.work.hit) && same(p.alsoTriggered,d.work.alsoTriggered)).toBe(true);
      }
    }
    expect(follow.view.previous===pair.view.id && follow.view.reviewed===retry.view.id &&
      follow.work.original===retry.view.id && follow.work.topicVersion===retry.work.topicVersion!+1 &&
      retry.answer.monitors.some(c=>same(c.condition,follow.work.wake)) &&
      follow.work.hit!.close_at*1000===utc("10:33:00") && follow.work.hit!.available_at*1000<=follow.calls[0].at).toBe(true);
    const down=history(pair.work),bounce=history(follow.work);
    expect(down.at(-1)!.v<down.at(-2)!.v && bounce.at(-1)!.v>7*bounce.at(-2)!.v &&
      bounce.at(-1)!.c>follow.work.wake!.rule!.threshold && follow.answer.next.kind==="condition").toBe(true);
  });

  it("distinguishes closing the question from delivering a report on the later breakout",()=>{
    const {source,m,rows,packet,retry,follow}=data;
    const q=m.questions.find(q=>q.id===retry.work.question)!;
    const prior=packet(retry.calls[1]).monitors as Monitor[];
    const at=utc("10:54:00")/1000;
    const work=m.work.find(w=>w.hit?.close_at===at && prior.some(s=>s.id===w.id))!;
    const events=rows(work),calls=events.filter(r=>r.kind==="model");
    const index=calls.findIndex(r=>r.result && events.some(e=>e.status==="recorded" && e.result===r.result));
    const request=calls[index],before=packet(request),after=packet(calls[index+1]);
    const action=modelAction(source.original<Parameters<typeof modelAction>[0]>(request.result!),m.domain);
    if(action.kind!=="plan")throw Error("Missing original plan");
    const change=action.changes.find(c=>c.question_id===q.id)!;
    const recorded=events.find(e=>e.status==="recorded" && e.result===request.result)!;
    expect(before.identity?.botId===ROLE_IDS.investChief && before.prior?.id===follow.view.id &&
      before.pending.some(p=>p.id===q.id) && !after.pending.some(p=>p.id===q.id) &&
      change.state==="answered" && q.state===change.state && q.disposition===change.reason &&
      same(q.refs,change.refs) && change.refs.every(ref=>!!before.shown[ref])).toBe(true);
    type Signal={t:number;available_at:number;trigger_value:{metric?:string;value?:{buy_pct:number}}};
    const signal=(before.shown["0.signals"] as Signal[]).find(s=>s.t===at && s.trigger_value.metric==="taker_skew")!;
    const obs=source.original<Observation>(work.snapshot!);
    const signals=obs.instruments.find(i=>i.product.id===work.hit!.product)!.data.signals!;
    expect(same(before.shown.trigger,work.hit) && change.refs.includes("trigger") && change.refs.includes("0.signals") &&
      signals.some(s=>same(s,signal)) && signal.available_at<=obs.as_of && obs.as_of*1000<=request.at &&
      signal.trigger_value.value!.buy_pct>69 && request.at+request.elapsedMs!<=recorded.at).toBe(true);
    const next=m.topicHistory!.find(t=>t.work===work.id && t.id===follow.work.topic)!;
    expect(next.owner===before.identity!.botId && next.version===follow.work.topicVersion!+1 && next.questionId!==q.id &&
      action.topics.some(t=>t.id===next.id && t.question===next.question) &&
      after.pending.some(p=>p.id===next.questionId && "text" in p && p.text===next.question)).toBe(true);
    const retired=m.work.filter(w=>w.question===q.id && w.topicVersion===follow.work.topicVersion && w.id!==follow.work.id);
    expect(retired.length===3 && retired.filter(w=>w.hit?.version===work.hit!.version).length===1).toBe(true);
    for(const w of retired){
      const r=rows(w);
      expect(w.state==="cancelled" && !r.some(e=>e.kind==="model" || e.kind==="message") &&
        r.filter(e=>e.status==="cancelled" && e.action===change.reason &&
          e.at>=request.at+request.elapsedMs! && e.at<=recorded.at).length===1).toBe(true);
    }
    expect(events.some(e=>e.status==="blocked" && e.at>recorded.at) && !m.views.some(v=>v.work===work.id) &&
      deliveryStatus(events)==="none").toBe(true);
  });

  it("reconciles the requests, reports and outbox without repeating completed work or delivery",()=>{
    const {m,source,plan,retry,pair,follow,packet}=data;
    const decisions=[plan,retry,pair,follow],calls=decisions.flatMap(d=>d.calls);
    const from=calls[0].at,until=utc("10:37:00"),identity=packet(calls[0]).identity!;
    const usage=source.usage(from,until);
    expect(identity.botId===ROLE_IDS.investChief && !!identity.version && calls.length===15 &&
      usage.length===calls.length && new Set(calls.map(r=>r.request)).size===calls.length).toBe(true);
    expect(m.receipts.filter(r=>r.kind==="model" && r.at>=from && r.at<until).length).toBe(calls.length);
    expect(m.receipts.some(r=>r.kind==="input" && r.at>=from && r.at<until)).toBe(false);
    expect(m.receipts.filter(r=>r.kind==="message" && r.at>=from && r.at<until)
      .every(r=>decisions.some(d=>d.view.id===r.ref && d.work.id===r.work))).toBe(true);
    for(const r of calls){
      const matches=usage.filter(u=>u.investment?.receipt===r.id);
      expect(matches.length).toBe(1);
      const u=matches[0];
      expect(!!r.request && !!r.result && r.identityVersion===identity.version && same(packet(r).identity,identity) &&
        "botId" in u && u.botId===identity.botId && "identityVersion" in u && u.identityVersion===identity.version &&
        u.investment!.work===r.work && u.investment!.mandate===m.id && u.instanceId===r.model!.instanceId &&
        u.model===r.model!.model && u.actualModel===r.actualModel && u.usageStatus===r.usageStatus).toBe(true);
      if(r===retry.calls[0]){
        expect(u.outcome?.status==="error" && u.usageStatus==="unavailable" &&
          source.original<{error:string}>(r.result!).error===r.status).toBe(true);
      }else expect(r.status==="received" && u.outcome?.status==="ok" && u.usageStatus==="complete" &&
        u.input===r.usage!.input && u.output===r.usage!.output).toBe(true);
    }
    const accounts=telegramStore(dirname(dirname(db!))).load().map(({id,deliveries})=>({id,deliveries}));
    for(const d of decisions){
      const {view,work,receipts}=d;
      // Settlement is checked after the last close, never used as input to a decision.
      const proof=verifiedDecision(source,work,view,receipts,utc("10:51:00"));
      expect(proof?.outcome==="verified_wait" && proof.silent===(d===pair) && work.finished!<until &&
        !work.ownerAuthored && !work.manualRetry && workAuthor(m,work.id)?.owner===identity.botId &&
        m.work.filter(w=>w.event===work.event).length===1 && m.views.filter(v=>v.work===work.id).length===1 &&
        receipts.filter(r=>r.status==="recorded" && r.result===work.artifact && r.ref===view.id).length===1).toBe(true);
      const ref=m.id+"/"+view.id,key="mandate-"+view.id;
      const deliveries=accounts.flatMap(a=>a.deliveries.filter(row=>row.messageId===key || row.recordRef==="mandate/"+ref));
      if(d===pair){
        expect(deliveryStatus(receipts)==="none" && !deliveries.length).toBe(true);
        continue;
      }
      const sent=receipts.find(r=>r.kind==="message" && r.status==="sent")!;
      const receipt=mandateNoticeReceipt(accounts,sent.channel!,key,ref);
      expect(deliveryStatus(receipts)==="sent" && deliveries.length===1 && sent.ref===view.id &&
        receipt.status==="sent" && receipt.message===sent.message && deliveries[0].sentAt!>=view.at &&
        (d===plan?sent.at<stop:sent.at>restart)).toBe(true);
    }
  });
});
