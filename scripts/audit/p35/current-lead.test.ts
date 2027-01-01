import {describe,expect,it} from "vitest";
import {fixedRoute} from "./fixed-route.ts";
import {actualGoal,goalAt} from "./goal.ts";
import {windows} from "./partition.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {freezeLead,conditions,verifyLead} from "./current-lead.ts";

describe("two distinct clocks",()=>{
  it("uses the approved current objective before its effective date only as an experimental input",()=>{
    const {book,system}=fixedRoute(),current=freezeLead(),goal=actualGoal(book);
    for (const w of windows.slice(0,9)) {
      const t=w.steps[0];
      expect(()=>goalAt(book,t)).toThrow();
      const task=conditions(current,t);
      expect(proofHash(task.objective)).toBe(goal.hash);
      expect(task.asOfUTC).toBe(t);
      expect(task.mode).toBe("current_capability");
    }
    expect(current.system===system).toBe(true);
    expect(current.lock.objective).toBe(goal.hash);
    expect(current.lock.revision).toBe(book.m.revisions.at(-1)!.version);
    expect(proofHash(goalAt(book,windows[9].steps[0]))).toBe(goal.hash);
  });
  it("excludes all business history, configuration secrets and authorization from both projections",()=>{
    const current=freezeLead(),task=conditions(current,windows[0].steps[0]);
    expect(Object.keys(task).sort()).toEqual(["asOfUTC","identity","mode","objective"]);
    expect(Object.keys(task.identity).sort()).toEqual(["botId","version"]);
    expect(JSON.stringify(current.lock).includes(task.objective)).toBe(false);
    expect(Object.keys(current).sort()).toEqual(["identity","lock","objective","system"]);
    expect(Object.keys(current.lock.route).sort()).toEqual(["driver","effort","endpoint","instance","model"]);
    expect(current.lock.route.instance).toMatch(/^[\da-f]{64}$/);
    expect(current.lock.route.endpoint).toMatch(/^[\da-f]{64}$/);
    expect(()=>conditions(current,Number.NaN)).toThrow();
    expect(()=>conditions({...current,objective:current.objective+" extra"},windows[0].steps[0])).toThrow();
    const contaminated={...current.identity,answer:"prior"};
    expect(()=>conditions({...current,identity:contaminated},windows[0].steps[0])).toThrow();
  });
  it("does not bind current research to the older registered route or accept drift",()=>{
    const current=freezeLead();
    expect(()=>verifyLead(current.lock)).not.toThrow();
    expect(()=>verifyLead({...current.lock,route:{...current.lock.route,model:"other"}})).toThrow();
    expect(()=>verifyLead({...current.lock,revision:current.lock.revision+1})).toThrow();
  });
});
