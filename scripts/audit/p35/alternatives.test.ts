import {expect,it} from "vitest";
import {existsSync} from "node:fs";
import {archive} from "./partition.ts";
import {frame} from "./context.ts";
import {roundName,run,selection,tradeoff} from "./alternatives.ts";
import {indices} from "./commitment.ts";

const site=!!process.env.OMB_L4_AUDIT_DB&&process.env.GBRAIN_INTERNAL_READ_ONLY==="true";
it.runIf(site)("uses the same unlevered hurdle for both directions before any decision",()=>{
  expect(selection.filter(i=>indices.includes(i))).toEqual([]);
  const f=frame(selection[0],0),calc=tradeoff(f);
  expect(calc.close).toBe(f.bars.at(-1)!.c);
  expect(calc.breakEvenAtEqualOdds[0]).toMatchObject({costBps:18,stopBps:45,requiredGrossBps:81});
  expect(calc.breakEvenAtEqualOdds[1].requiredGrossBps).toBe(133);
  expect(calc.breakEvenAtEqualOdds[0].up-calc.close).toBeCloseTo(calc.close-calc.breakEvenAtEqualOdds[0].down);
});
it.runIf(site&&existsSync(archive(roundName+"-completed.json")))("checks every sealed decision and keeps failures",async()=>{
  const result=await run(false);
  expect(result.rows.length).toBe(8);
  expect(new Set(result.rows.map(r=>r.seal)).size).toBe(8);
},90000);
