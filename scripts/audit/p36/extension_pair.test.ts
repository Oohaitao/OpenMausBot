import {expect,it} from "vitest";
import {join} from "node:path";
import {guides,syntax} from "./extension_arms.ts";
import {requirePrevious} from "./extension_pair.ts";
import {amendmentAt} from "./extension_preflight.ts";
import {memoryGuide} from "./trade_memory.ts";
import {read,root,sha} from "./site.ts";

it("exposes the same trigger grammar and objective trade memory to both stages",()=>{
  for(const guide of Object.values(guides)){
    expect(guide).toContain(syntax);
    expect(guide).toContain(memoryGuide);
  }
  expect(guides.reference).toContain("development_reference");
  expect(guides.final).toContain("development_trade");
  expect(guides.review).toContain("development_validation_review");
});
it("checks source binding and prohibits earlier or unrelated windows",()=>{
  const cal=read(join(root,"extension-calendar.json"));
  const bound=read(join(root,"extension-preflight.json"));
  for(const t of cal.development){
    const x=amendmentAt(Date.parse(t)/1000);
    expect(x.version).toBe(bound.source);
    expect(x.lesson.field).toBe("trigger");
    expect(x.source).toBe(9);
    expect(guides.reference).not.toContain(x.lesson.rule);
  }
  for(const t of cal.oldDevelopment)expect(()=>amendmentAt(Date.parse(t)/1000)).toThrow();
  for(const index of [-1,0.1,2,12,NaN])expect(()=>requirePrevious(index)).toThrow();
  for(const [name,sig] of Object.entries(bound.files))expect(sha(join(root,name))).toBe(sig);
  expect(bound.newCalls).toBe(0);
  expect(bound.holdoutAuthorized).toBe(false);
});
