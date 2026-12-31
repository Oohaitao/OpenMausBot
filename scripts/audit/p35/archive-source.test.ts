import {expect,it} from "vitest";
import {archive,path,read} from "./partition.ts";
import {verifyArchive} from "./archive-source.ts";

it.runIf(!!process.env.OMB_L4_AUDIT_DB)("verifies the exact archived blobs for an offline replay after a host upgrade",()=>{
  const spec=read(path("commitment-1.json"));
  const {commit}=read(archive(spec.name+"-start.json"));
  expect(()=>verifyArchive(commit,spec.files)).not.toThrow();
  expect(()=>verifyArchive(commit,{...spec.files,"blind-attempt.ts":"0".repeat(64)})).toThrow();
  expect(()=>verifyArchive("main",spec.files)).toThrow();
  expect(()=>verifyArchive(commit,{"../../../../evil":"0".repeat(64)})).toThrow();
});
