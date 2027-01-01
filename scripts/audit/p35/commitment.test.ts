import {expect,it} from "vitest";
import {existsSync} from "node:fs";
import {fixedRoute} from "./fixed-route.ts";
import {context,frame,memory} from "./context.ts";
import {archive,read} from "./partition.ts";
import {settle} from "./blind-attempt.ts";
import {study,exam,prepare,collect,indices} from "./commitment.ts";

const site=it.runIf(process.env.OMB_L4_AUDIT_DB && process.env.GBRAIN_INTERNAL_READ_ONLY==="true");
site("selects development only, sends a clean prompt and rejects the old non-cold receipt",async()=>{
  const {book,b}=fixedRoute();
  const f=frame(indices[0],0);
  expect(indices).toEqual([2,6,7,9,10,11]);
  const policy=context(book,f.cutoff);
  const {task,ctx}=prepare(study,f,await memory(book,f.cutoff),[]);
  expect(policy.sourceTime).toBeLessThanOrEqual(f.cutoff);
  expect(task.evidence.asOf).toBe(f.cutoff);
  expect(task.opportunityReview.pending).toEqual([]);
  expect(task.opportunityReview.markets[0].close).toBe(f.bars.at(-1)!.c);
  expect(ctx.markets[0].rows).toHaveLength(30);
  expect(JSON.stringify(task)).not.toMatch(/W03|diagnostic-1|minutesPath|paperExperiment|\.sqlite|D2|firstHit|account_id/);
  expect(settle(read(archive("diagnostic-1-001.0.result")).reply,b,exam)).toEqual({error:"multiple_turns_and_cache"});
});
it.runIf(process.env.OMB_L4_AUDIT_DB && process.env.GBRAIN_INTERNAL_READ_ONLY==="true" &&existsSync(archive("commitment-1-completed.json")))("rebuilds every decision and denial with no inference",async()=>{
  const result=await collect(false);
  expect(result.rows.length).toBe(indices.length*3);
  expect(result.rows.filter(row=>row.debts.length)).toEqual([]);
  expect(new Set(result.rows.map(r=>r.seal)).size).toBe(18);
},120000);
