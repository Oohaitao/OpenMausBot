import {expect,it} from "vitest";
import {classifyRegime,comparison,excursion,impulse,movement,review} from "./diagnostic.ts";
import {frame} from "./context.ts";
import type {Answer} from "./decision.ts";

const observation:Answer["next"]={price:100,test:"above",minVolumeMultiple:0,minBuyer:0,maxBuyer:0};
it("uses strict development boundaries and independent impulses, not a return test",()=>{
  expect([-37,-36,0,36,37].map(classifyRegime)).toEqual(["down","range","range","range","up"]);
  expect(impulse(101,101,99,1.1,.6)).toBeNull();
  expect(impulse(102,101,99,1,.6)).toBeNull();
  expect(impulse(102,101,99,1.1,.55)).toBeNull();
  expect(impulse(102,101,99,1.1,.551)).toBe("up");
  expect(impulse(98,101,99,2,.45)).toBeNull();
  expect(impulse(98,101,99,2,.449)).toBe("down");
});
it("reports favorable and adverse closes separately and does not invent a direction",()=>{
  expect(excursion("long",[100,99,102,101])).toEqual({signedBps:[-100,200,100],favorable:200,adverse:-100});
  expect(excursion("short",[100,99,102,101])).toEqual({signedBps:[100,-200,-100],favorable:100,adverse:-200});
  expect(excursion("short",[100,99,97,96])?.adverse).toBe(0);
  expect(excursion("none",[100,99,102,101])).toBeNull();
  expect(excursion(undefined,[100,99,102,101])).toBeNull();
  expect(()=>excursion("short",[100,99])).toThrow();
});
it("compares like-for-like price hurdles and separates missing, opposite and timed reviews",()=>{
  expect(movement(observation,{...observation,price:101})).toBe("farther");
  expect(movement({...observation,test:"below"},{...observation,test:"below",price:99})).toBe("farther");
  expect(movement(observation,{...observation,test:"below"})).toBe("reversed");
  expect(movement(observation,{...observation,test:"next_bar"})).toBe("nonprice");
  expect(movement(observation,undefined)).toBeNull();
});
it("only a valid immediate D1 proposal can support the permission contrast",()=>{
  const d0={action:"wait",bias:"up",validImmediate:false};
  const d1={action:"propose",bias:"up",validImmediate:true};
  expect(comparison(false,d0,d1)?.permissionSupport).toBe(true);
  expect(comparison(true,d0,d1)?.permissionSupport).toBe(false);
  expect(comparison(false,d0,{...d1,validImmediate:false})?.permissionSupport).toBe(false);
  expect(comparison(false,d0,null)).toBeNull();
});
it.runIf(process.env.OMB_L4_AUDIT_DB)("a close alone cannot satisfy a gated review and terminal checks never acquire a decision",()=>{
  const f=frame(0,0),c=f.bars.at(-1)!.c,prior={...observation,price:c*.999,minVolumeMultiple:10000};
  const hit=review(prior,f,observation);
  expect(hit).toMatchObject({priceHit:true,hit:false});
  expect(review({...observation,test:"next_bar"},f,undefined)).toMatchObject({priceHit:null,hit:true,move:null});
  expect(review({...observation,test:"none"},f,undefined).hit).toBeNull();
  expect(review({...observation,price:c},f,undefined).priceHit).toBe(false);
});
