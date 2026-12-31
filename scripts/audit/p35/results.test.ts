import {expect,it} from "vitest";
import {execFileSync} from "node:child_process";
import {existsSync} from "node:fs";
import {archive,path,read} from "./partition.ts";
import {trial} from "./run.ts";
import {makeResults} from "./results.ts";
import {history} from "./history.ts";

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
site("reconciles the independent decimal audit and official decisions only after completion",()=>{
  const verify=()=>execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",path("verify.py"),"--verify-completed"],
    {encoding:"utf8",timeout:60000,env:{PATH:"/usr/bin:/bin",PYTHONPATH:"quant"},stdio:"pipe"});
  if(!existsSync(archive(trial+"-completed.json"))){
    expect(verify).toThrow(/completed.json/);
    expect(history).toThrow(/completed.json/);
  }else{
    expect(JSON.parse(verify())).toMatchObject({windows:12,distinctMinutes:5940,frames:48,slots:108});
    expect(history()).toEqual(read(path("history.json")));
  }
},95000);
site("checks the joint clock coverage independently of direction and excluded dates",()=>{
  const output=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",path("availability.py")],
    {encoding:"utf8",timeout:60000,env:{PATH:"/usr/bin:/bin",PYTHONPATH:"quant"}});
  const metadata=JSON.parse(output);
  const frozen=read(path("availability.json"));
  // The live instrument catalogue is refreshed in place. It is never input to a blind turn.
  // A later snapshot cannot replace or authenticate the frozen historical catalogue.
  const {quant_market_instruments:old,...before}=frozen.auxiliary;
  const {quant_market_instruments:now,...after}=metadata.auxiliary;
  expect(old).toEqual({rows:45,firstTimestamp:"2026-12-31T13:10:07Z",lastTimestamp:"2026-12-31T13:10:12Z"});
  expect([old,{rows:0,firstTimestamp:null,lastTimestamp:null}]).toContainEqual(now);
  expect({...metadata,auxiliary:after}).toEqual({...frozen,auxiliary:before});
  expect(metadata.jointExcludesHistoricalReserve).toBe(true);
  expect(metadata.clocks.barsAndFlow.developmentCovered).toHaveLength(12);
  expect(metadata.auxiliary.factor_values.rows).toEqual(read(path("coverage.json")).postgres.factors
    .reduce((s:number,x:{rows:number})=>s+x.rows,0));
},70000);
