import {expect,it} from "vitest";
import {existsSync} from "node:fs";
import {join} from "node:path";
import {read,repo,hash,sha} from "../p36/site.ts";
import {allowedTools,checkedJob,deniedResult,parseJob,root} from "./entry.ts";
it("keeps the investment tool schemas and rejects execution, side doors and injected cutoffs",()=>{
  const call=(name:string,args:object)=>parseJob({name,arguments:JSON.stringify(args)},allowedTools);
  for(const name of ["nautilus_sim","order","delegate","remember_method","program","cli","monitor","send","propose"])
    expect(()=>call(name,{})).toThrow();
  for(const key of ["asOf","privateScope","entity","knownAsOf","url","kind","source"])
    expect(()=>call("memory_search",{query:"price", [key]:"other"})).toThrow();
  expect(call("memory_search",{query:"flow"})).toEqual({kind:"memory_search",query:"flow"});
});

const dir=join(repo,".git/p37/daily-1-2026-12-14-r1-d88-0");
it.runIf(existsSync(dir))("preserves the first result and returns only a schema denial on the oversized second call",()=>{
  const receipt=read(join(dir,"call-0.response"));
  const [a,b]=receipt.reply.toolCalls;
  const patch=read(join(root,"daily-1-tool-denial.json"));
  expect(hash(receipt.reply)).toBe(patch.response);
  expect(sha(join(dir,"call-0-tool-0.json"))).toBe(patch.firstResult);
  expect(checkedJob(a,allowedTools)).toEqual(read(join(dir,"call-0-tool-0.json")).job);
  expect(()=>parseJob(b,allowedTools)).toThrow();
  const job=checkedJob(b,allowedTools);
  expect(job).toEqual({kind:"denied",tool:"fields",argumentsHash:hash(b.arguments),reason:"FIELDS_LIMIT_EXCEEDS_200"});
  if(job.kind!=="denied")throw Error("Unexpected query");
  expect(deniedResult(job.reason)).toMatchObject({executed:false,status:"rejected"});
  expect(()=>checkedJob(b,[])).toThrow();
  expect(()=>checkedJob({...b,name:"nautilus_sim"},allowedTools)).toThrow();
  expect(()=>checkedJob({...b,name:"memory_read"},allowedTools)).toThrow();
  expect(()=>checkedJob({...b,arguments:"{"},allowedTools)).toThrow();
});
