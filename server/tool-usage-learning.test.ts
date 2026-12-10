import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {observeToolRepair,recordSharedToolRepair,confirmSharedToolRepair,sharedToolHints} from "./tool-usage-learning.ts";
it("learns from actual-shaped receipts, confirms independent successful parameter shapes, and replaces a changed version",()=>{
  const dir=mkdtempSync(join(tmpdir(),"tool-lesson-"));const file=join(dir,"repairs.json");
  try{
    const path="/api/internal/quant/memory",bad={action:"history",account_id:11,symbol:"BTC"},good={action:"history",account_id:11,limit:3,offset:0};
    const state=new Map<string,string>();
    expect(observeToolRepair(state,path,bad,403,{error:"denied"})).toBeUndefined();
    expect(state.size).toBe(0);
    observeToolRepair(state,path,bad,400,{error:"Invalid quant memory arguments: symbol"});
    const repair=observeToolRepair(state,path,good,200,{items:[{}]})!;
    expect(recordSharedToolRepair(file,repair,"source")).toBe(true);
    expect(confirmSharedToolRepair(file,path,good,200,{items:[]},"source")).toBe(false);
    expect(confirmSharedToolRepair(file,path,good,200,{items:[],status:"BUDGET_EXHAUSTED"},"other")).toBe(false);
    expect(confirmSharedToolRepair(file,path,good,200,{items:[]},"other")).toBe(true);
    expect(confirmSharedToolRepair(file,path,good,200,{items:[]},"other")).toBe(false);
    expect(confirmSharedToolRepair(file,path,good,200,{items:[]},"third")).toBe(true);
    expect(sharedToolHints(file,"memory history","")).toContain("Confirmed in independent tasks");
    const raw=readFileSync(file,"utf8");expect(raw).not.toContain("BTC");expect(raw).not.toContain('"source"');expect(raw).not.toContain('"other"');
    expect(recordSharedToolRepair(file,{...repair,after:"account_id:number"},"fourth")).toBe(true);
    expect(sharedToolHints(file,"memory history","")).toContain("Observed repair");
  }finally{rmSync(dir,{recursive:true,force:true});}
});
