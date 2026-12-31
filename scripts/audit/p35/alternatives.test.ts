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

it.runIf(site&&existsSync(archive(roundName+"-completed.json")))("compares dispositions against the exact long and short benchmarks without treating them as orders",async()=>{
  const {reviewIdeas,makeCase}=await import("../../../server/agency/opportunities.ts");
  const {read,path}=await import("./partition.ts");
  const sealed=read(path(roundName+"-results.json"));
  const plans=sealed.rows.filter((r:{j:number;result:unknown[]})=>r.j===0&&r.result.length===1);
  expect(plans).toHaveLength(2);
  for(const first of plans){
    const stem=archive(roundName+"-"+first.id+"-0");
    const i=Number(first.id.slice(1))-1,f=frame(i,0),later=frame(i,1);
    const raw=read(stem+"."+(first.attempts.length-1)+".result").reply;
    expect(raw.response).toBe(first.attempts.at(-1).response);
    const namespace=roundName+"-"+first.id;
    const open=reviewIdeas({namespace,markets:[makeCase(first.result[0].product,f.bars,f.cutoff,900,18,44)],pending:[]},
      JSON.parse(raw.text).opportunities).rows[0];
    const ctx={namespace,markets:[makeCase(open.product,later.bars,later.cutoff,900,18,44)],pending:[open]};
    expect(open.terms).toEqual(first.result[0].terms);
    expect(open.state).toBe("waiting");
    // Exercising branches, not attributing these counterfactual decisions to the lead.
    for(const decision of ["commit","abandon","invalidate"]){
      const replay=reviewIdeas(ctx,[{id:open.id,product:open.product,version:open.version,decision,
        reason:"Branch check against the original terms.",learn:open.learn,invalidIf:open.invalidIf}]);
      expect(replay.errors).toEqual([]);
      expect(replay.rows[0]).toMatchObject({id:open.id,version:open.version,
        state:decision==="commit"?"committed":"closed",decision,terms:open.terms});
      expect(replay.rows[0]).not.toHaveProperty("intent");
    }
  }
},30000);
