import { expect, it } from "vitest";
import { auditSource } from "./audit-source.ts";
import { delegateAudit, promptAudit } from "./prompt-audit.ts";
import { nativeFailure } from "./native.ts";
import { assertToolScopeSupported, nonInteractiveToolScope } from "../../shared/tool-scope-support.ts";

it("keeps untrusted native error details in the originating conversation",()=>{
  for(const [source,code] of [["native tool selection is not supported by this engine","native_scope_unsupported"],
    ["429","rate_limited"],["Permission denied","access_denied"],["ETIMEDOUT","timeout"]]){
    const classified=nativeFailure(source+" Bearer sensitive-value secret-thread");
    expect(classified).toContain(code);
    expect(classified).not.toMatch(/sensitive|thread|Bearer/);
  }
  expect(nativeFailure("a private message")).not.toContain("private");
  const scope=nonInteractiveToolScope(undefined,"antigravityAgent",true);
  expect(assertToolScopeSupported("antigravityAgent",scope)).toEqual({deny:["mcp:ogb:ask_user"]});
});

const db=process.env.OMB_L4_AUDIT_DB;
it.runIf(db)("compares original schema hashes, prefixes, usage and deferral in the agreed production window",()=>{
  const source=auditSource(db!);
  const from=Date.parse("2026-12-26T15:39:26Z"),until=Date.parse("2026-12-26T17:49:08Z");
  const rows=promptAudit(source,from,until);
  expect(rows).toHaveLength(15);
  expect(rows.every(r=>r.bytesMatch)).toBe(true);
  expect(rows.filter(r=>r.phase==="first").map(r=>r.toolBytes)).toEqual([2468,6641,2468]);
  const subsequent=rows.filter(r=>r.phase==="same");
  expect(subsequent).toHaveLength(12);
  expect(subsequent.every(r=>r.stable && r.prefix && r.cachedInput!=null && r.cachedInput>0)).toBe(true);
  expect(subsequent.filter(r=>r.evidence)).toHaveLength(7);
  expect(subsequent.reduce((n,r)=>n+(r.cachedInput??0),0)).toBe(158753);
  expect(subsequent.reduce((n,r)=>n+(r.input??0),0)).toBe(185786);
  expect(rows.find(r=>r.discovery)?.discovery).toEqual({full:11754,sent:2923,readable:true,headlines:true});
  const old=source.mandate.work.find(w=>w.at<from && w.stage==="delegate" && w.native?.botId.startsWith("5b86b511"));
  expect(!!old).toBe(true);
  const chief=old!.native!.botId;
  expect(delegateAudit(source,old!.at,from,chief).some(d=>d.status==="failed" && !d.verified)).toBe(true);
  expect(delegateAudit(source,from,until,chief)).toEqual([]);
});
