import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { decisionNumber, nextLabels, type Observation, type Topic } from "../../shared/agency.ts";
import { auditSource } from "./audit-source.ts";
import { agency } from "./index.ts";
import * as ledger from "./ledger.ts";
import { readableMandate } from "./result-view.ts";

const db=process.env.OMB_L4_AUDIT_DB;

it.runIf(db)("follows both original acknowledgements to the work's own decision, within the recipient's chat",async()=>{
  const {mandate,original,version}=auditSource(db!);
  const visible=readableMandate(mandate);
  let projectionAt=visible;
  const start=Date.parse("2026-12-21T10:58:00Z");
  const questions=visible.work.filter(w=>w.replyTo && w.trigger==="ask" && w.at>=start && w.at<start+60_000);
  expect(questions.length).toBe(2);
  // Direct read-only projection of the committed source. Never open a writable
  // connection, start the scheduler, or include private values in assertions.
  const deny=vi.fn(()=>{throw Error("Unexpected side effect");});
  const projection:ledger.Ledger={
    all:()=>[mandate],get:(id:string)=>id===mandate.id?mandate:undefined,read:original,save:deny,
    presentation:()=>({mandate,visible:projectionAt,watermark:version,related:[],pending:false}),
    summary:deny,artifact:deny,persisted:deny,hostIssues:deny,compatibilitySnapshot:deny,
    close:deny,noticeCursor:deny,saveNoticeCursor:deny,
  };
  const source=vi.spyOn(ledger,"newLedger").mockReturnValue(projection);
  const stop=vi.spyOn(ledger,"enqueue").mockImplementation(()=>{throw Error("Stop before enqueue");});
  try {
    const snapshot=original<Observation>(questions[1].snapshot!);
    const products=snapshot.instruments.map(i=>i.product);
    const pools=[{id:snapshot.scope.pool,markets:products.map(p=>p.market)}];
    const tool=async (_:number,name:string)=>name==="catalog"?{products,pools}:deny();
    const api=agency(dirname(dirname(db!)),{tool,investmentLead:()=>ledger.current(mandate).profile.agent,
      models:()=>mandate.work.flatMap(w=>w.override?[w.override]:[])} as never,
      {} as never,()=>false,()=>mandate.owner);
    for(const work of questions){
      const channel=work.replyTo!;
      const old=mandate.revisions.find(r=>r.version===work.revision)!.profile.delivery!;
      const view=visible.views.find(v=>v.work===work.id)!;
      const question=visible.questions.find(q=>q.id===work.question)!;
      expect(!!question.view && !question.answer && question.view!==view.id).toBe(true);
      const reference=mandate.id+"?tab=work&work="+work.id;
      const link=mandate.id+"/"+view.id;
      const reply=(text:string,to:Topic=channel,ref=reference)=>api.incoming({channel:to,event:work.event,text,reference:ref});
      // Replay the accepted event before any answer, with the original
      // manager destination and the dedicated bot's private reply address.
      const accepted=visible.receipts.find(r=>r.work===work.id && r.kind==="event" && r.status==="accepted")!;
      const parent=visible.views.find(v=>v.id===question.view)!;
      expect(accepted.at<view.at && parent.at<=accepted.at && accepted.ref===work.event).toBe(true);
      projectionAt={...visible,revisions:visible.revisions.filter(r=>r.at<=accepted.at),
        work:[visible.work.find(w=>w.id===parent.work)!,{id:work.id,revision:work.revision,event:work.event,
          at:accepted.at,state:"ready",task:accepted.action,question:question.id,replyTo:channel,trigger:work.trigger}],
        questions:[{id:question.id,at:question.at,event:question.event,view:question.view,text:accepted.action}],
        views:[parent],receipts:[accepted]};
      const early=await reply("进度");
      const noReport=await reply("依据");
      expect.soft(!!early && "reference" in early && early.reference===reference && !early.text.includes(parent.claim)).toBe(true);
      expect.soft(!!noReport?.text.includes("还没有判断原件") && !("chart" in noReport && noReport.chart)).toBe(true);
      projectionAt=visible;
      const status=await reply("状态");
      expect.soft(!!status && "reference" in status && status.reference===link).toBe(true);
      expect.soft(!!status?.text.includes(view.claim) && status.text.includes(nextLabels[view.next.kind])).toBe(true);
      const evidence=await reply("依据");
      expect.soft(!!evidence && "chart" in evidence && evidence.chart===link+"?tab=evidence" &&
        evidence.text.includes("/"+decisionNumber(visible,view)+"\n")).toBe(true);
      for(const to of [old,{...channel,chat:-1},{...channel,topic:1}]){
        const denied=await reply("依据",to);
        expect.soft(!!denied && !("reference" in denied) && !("chart" in denied)).toBe(true);
      }
      const once=visible.work.find(w=>w.trigger==="ask" && w.once && !w.replyTo)!;
      const hidden=await reply("状态",channel,mandate.id+"?work="+once.id);
      expect(!!hidden && !("reference" in hidden) && !hidden.text.includes(once.task)).toBe(true);
      for(const ref of [reference,link]){
        stop.mockClear();
        await api.incoming({channel,event:randomUUID(),text:"继续核实",reference:ref});
        const next=stop.mock.calls[0]?.[3];
        expect.soft(stop.mock.calls.length).toBe(1);
        expect.soft(next?.original===view.id).toBe(true);
        expect.soft(next?.anchors?.length===1 && next.anchors[0]===questions[1].question).toBe(true);
      }
    }
    const long=visible.views.find(v=>v.at>=Date.parse("2026-12-31T01:17:00Z") &&
      v.at<Date.parse("2026-12-31T01:18:00Z") && v.claim.length>500 && v.next.kind==="condition")!;
    const channel=questions[1].replyTo!;
    const status=await api.incoming({channel,event:randomUUID(),text:"状态",reference:mandate.id+"/"+long.id});
    expect(!!status?.text.includes("收盘价") && status.text.includes("量比") &&
      status.text.includes("主动买入占比") && !status.text.includes(long.next.reason)).toBe(true);
    expect(deny.mock.calls.length).toBe(0);
  }finally{stop.mockRestore();source.mockRestore();}
});
