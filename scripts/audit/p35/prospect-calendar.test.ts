import {it,expect} from "vitest";
import {fixedRoute} from "./fixed-route.ts";
import {eligible} from "./goal.ts";
import {windows,timestamp} from "./partition.ts";
import {grid,coverage,earlier,checkGrid} from "./prospect-calendar.ts";
it("excludes all known earlier days and keeps future decisions, all looks and mark windows independent",()=>{
  expect(eligible(fixedRoute().book)).toEqual([9,10,11]);
  expect(grid.length).toBe(3);
  checkGrid(grid);
  expect(grid.every((s,i)=>s.start>=timestamp("2027-01-01T00:00Z")&&(!i||grid[i-1].end<s.start)
    &&Math.floor(s.end/28800)===Math.floor(s.start/28800)&&s.exit+540===s.end&&s.cuts.every(t=>
      (t-60)%900===0&&t>=s.start+4500&&t+3600<s.exit))).toBe(true);
  expect(()=>checkGrid([grid[0],grid[0],grid[2]])).toThrow();
  expect(()=>checkGrid([{...grid[0],start:windows[11].close},...grid.slice(1)])).toThrow();
  expect(()=>checkGrid([{...grid[0],end:grid[1].start},...grid.slice(1)])).toThrow();
});
it("checks actual earlier overlap by timestamps without exposing prices",()=>{
  const rs=coverage(fixedRoute().book);
  expect(rs.ranges.map(r=>[r.n,r.gapSeconds])).toEqual([[27,900],[45,900]]);
  expect(rs.ranges.every(r=>r.spanning>=1)).toBe(true);
  expect(rs.ranges.map(r=>[r.start,r.end])).toEqual(earlier);
  expect(rs.btcInputs).toBe(276);
});
