import {expect,it} from "vitest";
import {execFileSync} from "node:child_process";
import {existsSync} from "node:fs";
import {archive,path,read} from "./partition.ts";
import {trial} from "./run.ts";
import {makeResults} from "./results.ts";

const site=it.runIf(process.env.OMB_L4_AUDIT_DB&&process.env.GBRAIN_INTERNAL_READ_ONLY==="true");
site("requires all seals before reading subsequent closes and reproduces the completed batch",async()=>{
  if(!existsSync(archive(trial+"-completed.json"))){
    await expect(makeResults()).rejects.toThrow(/completed.json/);
  }else{
    const full=await makeResults();
    expect(full.records).toHaveLength(108);
    expect(JSON.parse(JSON.stringify(full))).toEqual(read(path("results.json")));
  }
},140000);
site("checks the joint clock coverage independently of direction and excluded dates",()=>{
  const output=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",path("availability.py")],
    {encoding:"utf8",timeout:60000,env:{PATH:"/usr/bin:/bin",PYTHONPATH:"quant"}});
  const metadata=JSON.parse(output);
  expect(metadata).toEqual(read(path("availability.json")));
  expect(metadata.jointExcludesHistoricalReserve).toBe(true);
  expect(metadata.clocks.barsAndFlow.developmentCovered).toHaveLength(12);
  expect(metadata.auxiliary.factor_values.rows).toEqual(read(path("coverage.json")).postgres.factors
    .reduce((s:number,x:{rows:number})=>s+x.rows,0));
},70000);
