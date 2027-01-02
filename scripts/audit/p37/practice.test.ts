import {it,expect} from "vitest";
import {existsSync} from "node:fs";
import {join} from "node:path";
import {read,repo,sha} from "../p36/site.ts";
import {modelAction} from "../../../server/agency/reasoning.ts";
import {start,root} from "./entry.ts";
import {grid,practicePacket,spans} from "./practice.ts";
import {changes} from "./day-record.ts";
import {dailyReview,formatFeedback} from "./close-review.ts";

const folder=join(repo,".git/p37/daily-1-2026-12-03-r2");
it.runIf(existsSync(folder))("preserves rejected reviews and explains only the actual invalid report field",()=>{
  const fix=read(join(root,"daily-1-report-format.json"));
  expect(read(join(folder,"verified.json")).proof).toBe(fix.proof);
  expect(fix.rejections).toHaveLength(4);
  for(const [i,digest] of fix.rejections.entries()){
    const dir=folder+"-review-"+i;
    const file=join(dir,"rejection.json");
    expect(sha(file)).toBe(digest);
    const original=read(join(dir,"call-0.response")).reply;
    expect(read(file).rejected===original.text).toBe(true);
    let failure:unknown;
    try{modelAction(original,"investment");}catch(e){failure=e;}
    expect(formatFeedback(failure).format).toContain("adopt, reject or cite");
  }
  expect(formatFeedback(new Error("NOT_A_REPORT"))).toEqual({});
});

it("retains every admitted minute without an overlap and keeps both sides of a gap separate",()=>{
  const rows=grid.days.flatMap((d,i)=>{
    expect(d.minutesPerPatrol).toHaveLength(96);
    const slots=spans(d);
    for(const [j,r] of slots.entries()){
      expect(r.start).toBeGreaterThanOrEqual(start+i*86400);
      expect(r.end).toBeLessThanOrEqual(start+(i+1)*86400);
      if(j)expect(r.start).toBeGreaterThan(slots[j-1].end);
    }
    const total=d.minutesPerPatrol.reduce((a,b)=>a+b,0);
    expect(total).toBe(slots.reduce((n,r)=>n+(r.end-r.start)/60,0));
    return total;
  });
  expect(rows.slice(0,30).reduce((a,b)=>a+b,0)).toBe(28319);
  expect(rows.filter(n=>n===1440)).toHaveLength(16);
  expect(rows.filter(n=>n===0)).toHaveLength(8);
  expect(rows.at(-1)).toBe(660);
  expect(spans(grid.days[24])).toHaveLength(2);
});

it("keeps reviews and raw path references outside decision envelopes",()=>{
  const p=read(join(root,"clock-result.json")).timeline[0];
  const question=practicePacket(p);
  expect(question.guide).not.toEqual(dailyReview);
  expect(Object.keys(question.packet)).toEqual(["stage","instrument","replay"]);
  expect(JSON.stringify(question)).not.toContain(p.proof);
  expect(JSON.stringify(question)).not.toContain("contrast");
});

it("compares changes in actual instructions independently of prose, citation and rhetorical differences",()=>{
  const row={action:"wait",thesis:"Unclear",counter:"Opposite pressure",claim:"等待",change:"Watch",
    next:{at:"2026-12-02T17:00:00Z"}};
  expect(changes(row,{...row,claim:"继续等待",counter:"No follow through"})).toEqual([]);
  expect(changes(row,{...row,next:{at:"2026-12-02T18:00:00Z"}})).toEqual(["review"]);
  const held={...row,action:"add",quantity:"0.005",stop:"40000.0"};
  expect(changes(held,{...held,quantity:"0.010",stop:"41000.0"})).toEqual(["quantity","stop"]);
});
