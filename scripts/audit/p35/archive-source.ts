import {execFileSync} from "node:child_process";
import {relative} from "node:path";
import {sha} from "../p3/register.ts";
import {requireProof as check} from "../p3/native.ts";
import {path} from "./partition.ts";

// Read-only audit after deployment: verify each exact pre-inference blob, never a moving branch.
// The caller must also regenerate all input hashes, choices, versions, receipts and the final seal.
export function verifyArchive(commit:string,files:Record<string,string>){
  check(/^[a-f0-9]{40}$/.test(commit)&&Object.keys(files).length,"missing fixed revision");
  for(const [name,expected] of Object.entries(files)){
    const source=relative(process.cwd(),path(name));
    check(/^(?:scripts\/audit\/|server\/|shared\/|quant\/)[a-zA-Z0-9._/-]+$/.test(source)&&
      /^[a-f0-9]{64}$/.test(expected),"bad archive path or signature");
    const bytes=execFileSync("git",["cat-file","blob",commit+":"+source],{maxBuffer:30_000_000});
    check(sha(bytes)===expected,"changed archived file "+name);
  }
}
