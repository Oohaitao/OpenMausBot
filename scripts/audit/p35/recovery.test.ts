import {expect,it} from "vitest";
import {existsSync} from "node:fs";
import {fixedRoute} from "./fixed-route.ts";
import {classification,digestFile,integrity,key} from "./run.ts";
import {read} from "./partition.ts";

const site=it.runIf(process.env.OMB_L4_AUDIT_DB && process.env.GBRAIN_INTERNAL_READ_ONLY==="true" &&
  existsSync(key(0)+".0.result"));
site("retains the first returned ticket as an unusable attempt without evaluating its text",()=>{
  const {b}=fixedRoute();
  const {reply}=read(key(0)+".0.result");
  expect(digestFile(key(0)+".0.result")).toBe("06eb6df48bd1b01739e0719fc4881551b093fb8d91f6b7cb2bf0bafb13c20cc8");
  expect(()=>integrity(reply,b)).toThrow();
  expect(classification(reply,b,"D0")).toBe("multiple_turns_and_cache");
  expect(classification({...reply,turns:1},b,"D0")).toBe("cached_input");
  expect(classification({...reply,usage:{...reply.usage,cachedInput:0}},b,"D0")).toBe("multiple_turns");
  for(const change of [{steps:["tool_call"]},{actualModel:"unmatched"},{selected:"other"},{route:{}},
    {error:"professional_native_tool_or_unknown_step"},{receipt:null},{text:"tampered"}]){
    expect(()=>classification({...reply,...change},b,"D0")).toThrow();
  }
});
