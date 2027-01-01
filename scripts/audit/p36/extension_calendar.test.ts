import {it,expect} from "vitest";
import {join} from "node:path";
import {read,root,sha} from "./site.ts";

it("only admits the two previously unselected dates and spaces 12 later holdouts",()=>{
  const next=read(join(root,"extension-calendar.json"));
  const original=read(join(root,"calendar.json"));
  const frozen=read(join(root,"quality-rejected.json"));
  expect(next.development).toEqual(["2026-12-03T20:00:00Z","2026-12-04T04:00:00Z"]);
  expect(next.calendar).toBe(sha(join(root,"calendar.json")));
  expect(next.inventory).toBe(sha(join(root,"quality-rejected.json")));
  expect(next.holdoutAuthorized).toBe(false);
  expect(next.independentPricesRead).toBe(0);
  const candidates:string[]=[];
  for(const w of original.windows){
    if(next.development.includes(w.start)){
      expect(w.role).toBe("unselected");
      expect(w.reasons).toEqual([]);
    }
    if(w.start>="2026-12-04T08:00:00Z" && !w.reasons.length)candidates.push(w.start);
  }
  expect(next.M).toBe(candidates.length);
  expect(next.M).toBe(17);
  expect(next.N).toBe(12);
  expect(next.minimumChanged).toBe(Math.ceil(next.N/5));
  expect(next.holdout).toEqual(candidates.filter((_,j)=>[0,1,2,4,5,7,8,10,11,13,14,16].includes(j)));
  expect(next.windows.filter((w:{status:string})=>w.status==="NOT_LATER_KEEP_SEALED")).toHaveLength(3);
  expect(next.oldDevelopment).toEqual(original.development);
  for(const t of [...next.development,...next.holdout]){
    expect(frozen.windowDigests[t]).toMatch(/^[0-9a-f]{64}$/);
    expect(next.versions[t]).toBe(frozen.windowDigests[t]);
  }
});
