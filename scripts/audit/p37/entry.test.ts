import {expect,it} from "vitest";
import {allowedTools,parseJob} from "./entry.ts";
it("keeps the investment tool schemas and rejects execution, side doors and injected cutoffs",()=>{
  const call=(name:string,args:object)=>parseJob({name,arguments:JSON.stringify(args)},allowedTools);
  for(const name of ["nautilus_sim","order","delegate","remember_method","program","cli","monitor","send","propose"])
    expect(()=>call(name,{})).toThrow();
  for(const key of ["asOf","privateScope","entity","knownAsOf","url","kind","source"])
    expect(()=>call("memory_search",{query:"price", [key]:"other"})).toThrow();
  expect(call("memory_search",{query:"flow"})).toEqual({kind:"memory_search",query:"flow"});
});
