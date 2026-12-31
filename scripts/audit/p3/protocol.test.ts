import { expect,it } from "vitest";
import { calibration, calibrate, checkSlice, market, rolling } from "./evidence.ts";
import { expected, grade, initialTask, policy, reviewTask, sequence, type Initial, type Review } from "./protocol.ts";
import { auditSource } from "../../../server/agency/audit-source.ts";
import { binding } from "./native.ts";

const file=process.env.OMB_L4_AUDIT_DB;
const audit=it.runIf(!!file && process.env.GBRAIN_INTERNAL_READ_ONLY==="true");
it("rejects overlap between an outcome and a later input and balances order",()=>{
  const schedule=(gap:number)=>sequence([{window:"early",close:calibration},{window:"late",close:calibration+gap*900}]);
  expect(()=>schedule(31)).toThrow();
  expect(schedule(32).map(r=>r.arm[0]).join("")).toBe("cllclccl");
});
audit("rebuilds a previously exposed judgment, exact source program, effective memory and configured route",async()=>{
  const prior=await calibrate(file!);
  expect(prior.minutes).toBe(450);
  expect(binding(file!,auditSource(file!)).route).toMatchObject({driver:"antigravityAgent",model:"gemini-helium",effort:"high"});
},30000);
audit("denies late data and future prices in either initial presentation",()=>{
  const t=calibration,w=policy.width,slice=market(t-30*w,t,t+104,w);
  const check=()=>checkSlice(slice,t-30*w,t,t+104,w);
  expect(check).not.toThrow();
  const bars=slice.bars;
  const p=initialTask(bars,t+104),q=initialTask(bars,t+104,"verified prior revision");
  expect(p.fields?.rows.length).toBe(30);
  expect(p.rolling).toBeUndefined();
  expect(q.rolling?.rows.length).toBe(10);
  expect(q.fields).toBeUndefined();
  expect(initialTask(bars,t+104,"verified prior revision","request_bars").fields).toEqual(p.fields);
  for(const x of [p,q])expect(JSON.stringify(x)).not.toContain(String(t+w));
  expect(()=>rolling(bars,t-1,w)).toThrow();
  bars[4].flow_available_at=t+105;
  expect(check).toThrow();
  bars[4].flow_available_at=bars[4].close_at;
  bars[9].t=bars[8].t;
  expect(check).toThrow();
},20000);
audit("scores an independent reveal against the original commitment, including a false confirmation",()=>{
  const t=calibration,w=policy.width,s=market(t-30*w,t,t+104,w),n=market(t,t+w,t+w+60,w);
  const bars=[...s.bars,...n.bars],next=expected(bars,30),last=expected(bars,29);
  const j:Initial={lastFive:Array.from({length:5},(_,i)=>expected(bars,25+i)),reason:last.reason,
    nextMean:rolling(s.bars,t+104,900).next,nextFloor:next.floor,use:"rolling",
    reverseIf:last.state==="confirmed"?"reclaim_or_weak_flow":"joint_break"};
  const prev=last.state==="confirmed";
  const r:Review={...next,action:next.state==="confirmed"?(prev?"keep_review":"open_review"):(prev?"cancel_review":"keep_waiting")};
  expect(grade(bars,j,r)).toMatchObject({score:34,critical:[],verified:6});
  const frozen=reviewTask(j,n.bars[0],t+w+60);
  expect(frozen.commitment.mean).toBe(j.nextMean);
  expect(frozen).not.toHaveProperty("fields");
  j.nextMean*=2;
  const i=j.lastFive.findIndex(b=>b.state!=="confirmed");
  j.lastFive[i].state="confirmed";
  const negative=grade(bars,j,r);
  expect(negative.critical).toContain("next.mean");
  expect(negative.recurrence).toBe(1);
  expect(negative.score).toBeLessThan(34);
},20000);
