import {it,expect} from "vitest";
import {join} from "node:path";
import {local,read} from "./site.ts";
import {changed,material,referenceGuide,finalGuide,analysisOf,stagePacket,facts} from "./paired_decision.ts";

const path=join(local,"learning-pair-1-4-judge");
const first=read(join(path,"review-0.request"));
const data=JSON.parse(first.body.messages[1].content);
const before=data.original.decisions;
const after=data.revised.decisions;
it("keeps prior executable facts but never echoes the earlier amendment into the next reference",()=>{
  const projected=facts({replay:{previous:after}}).replay as {previous:typeof after};
  expect(projected.previous.length).toBe(after.length);
  for(const [i,d] of projected.previous.entries()){
    expect(material(d)).toEqual(material(after[i]));
    expect(d).not.toHaveProperty("thesis");
    expect(d).not.toHaveProperty("counter");
    expect(d).not.toHaveProperty("information");
  }
});

it("does not count differences in prose, markup, decimal scale or a missing optional take",()=>{
  const a=before.find((x:{action:string})=>x.action==="submit");
  expect(a).toBeDefined();
  expect(changed(a,{...a,thesis:"Applied. Different text"},"action")).toBe(false);
  const q=a.plan.quantity+(a.plan.quantity.includes(".")?"0":".0");
  expect(changed(a,{...a,plan:{...a.plan,quantity:q}},"quantity")).toBe(false);
  expect(changed({...a,plan:{...a.plan,take:undefined}},{...a,plan:{...a.plan,take:null}},"take")).toBe(false);
  expect(changed(a,{...a,plan:{...a.plan,quantity:"0.000000000000000001"}},"quantity")).toBe(true);
  expect(changed(before[0],after[0],"action")).toBe(false);
  expect(changed(before[0],after[0],"next")).toBe(true);
  expect(material(before[0])).not.toHaveProperty("thesis");
});
it("seals independent same-clock references and rejects no-change claims",()=>{
  const a=before[0],b=after[0];
  expect(analysisOf(a,{...a,thesis:"Applied. A claim."},"next").linked).toBe(false);
  expect(analysisOf(a,{...b,thesis:"Inapplicable. Not chosen."},"next").linked).toBe(false);
  expect(analysisOf(a,{...b,thesis:"Applied. Changed review."},"next").linked).toBe(true);
  expect(analysisOf(a,{...b,thesis:"Applied. Changed review."}).linked).toBe(false);
  expect(referenceGuide).toContain("development_reference");
  expect(finalGuide).toContain("development_trade");
  const packet={stage:"development_trade",replay:{mode:"projection"},instrument:{},amendment:data.amendment};
  const ref=stagePacket(packet);
  expect(ref).not.toHaveProperty("amendment");
  expect(ref).not.toHaveProperty("reference");
  expect(ref).not.toHaveProperty("correction");
  expect(ref.stage).toBe("development_reference");
  expect(()=>stagePacket({...packet,stage:"development_review"})).toThrow();
  expect(()=>stagePacket({...packet,replay:{mode:"observation"}})).toThrow();
});
import {schedule,verifyPrior} from "./development_pair.ts";
import {disposition} from "./paired_review.ts";

it("denies the failed pair, historical development and a premature later window",()=>{
  expect(schedule("formation-2")).toEqual([2,5]);
  expect(schedule("formation-3")).toEqual([5]);
  expect(()=>schedule("learning-1")).toThrow();
  for(const i of [0,1,3,4,6,7])expect(()=>verifyPrior("paired-2",[2,5],i)).toThrow();
  expect(()=>verifyPrior("unregistered",[2,5],5)).toThrow();
});
it("does not sign off on a self-endorsement or missing link",()=>{
  const v={decision:"retain",counterexample:false,supported:true,sourceDecision:3};
  expect(disposition(v,null)).toBe("unsupported");
  expect(disposition(v,2)).toBe("unsupported");
  expect(disposition(v,3)).toBe("verify");
  expect(disposition({...v,counterexample:true},3)).toBe("retired");
  expect(disposition({...v,decision:"retire"},3)).toBe("retired");
  expect(disposition({...v,decision:"insufficient",supported:false},null)).toBe("insufficient");
});
