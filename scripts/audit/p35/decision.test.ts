import {expect,it} from "vitest";
import {execFileSync} from "node:child_process";
import {advanceTrack,apply,confirmation,diagnostics,task,termsIssue,type Answer,type Plan,type Track} from "./decision.ts";
import {fixedRoute} from "./fixed-route.ts";
import {checkFrame,context,frame,memory,visible} from "./context.ts";
import {path,read,windows} from "./partition.ts";

const site=it.runIf(process.env.OMB_L4_AUDIT_DB && process.env.GBRAIN_INTERNAL_READ_ONLY==="true");
const plan:Plan={side:"long",instruction:"new",trigger:"minute_above",price:100,entry:101,
  stop:98,target:106,riskBps:10,lifeBars:2,minVolumeMultiple:0,minBuyer:0,maxBuyer:0};
const answer:Answer={action:"wait",idea:"long",bias:"up",primary:"confirmation",thesis:"test",
  counter:"test",invalidation:"test",change:"new",memoryUse:"none",proposal:plan,advance:plan,
  next:{test:"next_bar",price:0,minVolumeMultiple:0,minBuyer:0,maxBuyer:0}};
it("keeps decision permissions, price geometry and version changes separate",()=>{
  expect(diagnostics({...answer,action:"propose"},false)).toContain("not_eligible");
  expect(diagnostics({...answer,action:"propose"},true)).toEqual([]);
  expect(termsIssue({...plan,side:"short"})).toBe("distance");
  expect(termsIssue({...plan,riskBps:26})).toBe("terms");
  const t=apply(undefined,answer,60).current!;
  expect(t.status).toBe("pending");
  expect(apply(t,answer,960).error).toBe("version_conflict");
  const replace=apply(t,{...answer,advance:{...plan,instruction:"replace"}},960);
  expect(replace.states).toEqual(["invalidated","pending"]);
  expect(replace.current?.version).toBe(2);
  expect(apply(t,{...answer,advance:{...plan,instruction:"cancel"}},960).current?.status).toBe("invalidated");
  expect(apply({...t,status:"fill_uncertain"},answer,960).error).toBe("unsettled_reentry");
});
site("checks the registered development clock, the terminal minute and the evidence allowlist",()=>{
  const f=frame(0,0);
  checkFrame(0,0,f);
  expect(()=>frame(0,4)).toThrow();
  expect(()=>frame(12,0)).toThrow();
  expect(()=>checkFrame(0,1,f)).toThrow();
  expect(()=>checkFrame(0,0,{...f,minutesPath:f.minutesPath.slice(1)})).toThrow();
  expect(()=>checkFrame(0,0,{...f,minutesPath:f.minutesPath.map(m=>({...m,visible:(f.cutoff+1)*1000}))})).toThrow();
  expect(()=>checkFrame(0,0,{...f,bars:f.bars.map(b=>({...b,flow_available_at:f.cutoff+1}))})).toThrow();
  expect(visible(f)).not.toHaveProperty("minutesPath");
  expect(f.bars.at(-1)?.close_at).toBe(f.cutoff-60);
  expect(confirmation(f,true,f.bars.at(-1)!.c,plan)).toBe(false);
  expect(confirmation(f,false,f.bars.at(-1)!.c,plan)).toBe(false);
});
site("a minute touch alone has no fill; ambiguous paths are not resolved in the plan's favor",()=>{
  const f=frame(0,0);
  const first=f.minutesPath[1],last=f.minutesPath.at(-1)!;
  const base={...plan,stop:Math.min(...f.minutesPath.map(r=>r.low))*.9,
    target:Math.max(...f.minutesPath.map(r=>r.high))*1.1,entry:first.high*1.03};
  const t:Track={plan:{...base,price:last.high},created:last.start,expires:f.cutoff+900,
    version:1,why:"test",status:"pending"};
  expect(advanceTrack(t,f).states).toEqual(["triggered"]);
  expect(advanceTrack({...t,plan:{...t.plan,stop:last.low}},f).states).toEqual(["fill_uncertain"]);
  const miss={...t,plan:{...base,price:base.target},expires:f.cutoff};
  expect(advanceTrack(miss,f).states).toEqual(["expired"]);
  expect(advanceTrack({...miss,plan:{...miss.plan,stop:last.low}},f).states).toEqual(["invalidated"]);
  const early={...t,created:first.start,plan:{...base,price:first.high}};
  expect(advanceTrack(early,f).states).toEqual(["triggered","fill_assumed"]);
  expect(advanceTrack(early,{...f,minutesPath:f.minutesPath.map(r=>({...r,book:null}))}).states)
    .toEqual(["triggered","fill_uncertain"]);
});
site("uses the same model guide, memory and cutoff for all three arms, changing only the assigned intervention",async()=>{
  const {book}=fixedRoute(),f=frame(0,0),c=context(book,f.cutoff);
  const lessons=await memory(book,f.cutoff);
  expect(lessons).toHaveLength(0);
  const [a,b,d]=(["D0","D1","D2"] as const).map(x=>task(x,f,c,lessons,undefined,undefined));
  expect({...a,liveMode:b.liveMode}).toEqual(b);
  expect(a.liveMode.eligible).toBe(false);
  expect(b.liveMode.eligible).toBe(true);
  expect({...b,question:d.question,priorSetup:null}).toEqual(d);
  expect(task("D0",f,{...c,eligible:true,authorized:true,restricted:false},lessons,undefined,undefined)).toEqual(b);
  expect(await memory(book,windows[6].steps[0])).toHaveLength(0);
  expect((await memory(book,windows[7].steps[0])).map(m=>m.kind)).toEqual(["revision"]);
  expect((await memory(book,windows[9].steps[0])).map(m=>m.kind)).toEqual(["revision","correction"]);
},30000);
site("recomputes the earlier quote calibration separately, rejecting an arbitrary date",()=>{
  const run=(args:string[])=>execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",path("feed.py"),...args],
    {encoding:"utf8",env:{PATH:"/usr/bin:/bin",PYTHONPATH:"quant"},stdio:"pipe"});
  expect(JSON.parse(run(["calibration"]))).toEqual(read(path("friction.json")));
  expect(()=>run(["2026-12-06","0"])).toThrow();
},20000);
