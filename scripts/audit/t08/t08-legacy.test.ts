import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { programResultMatches } from "../../../server/agency/program-evidence.ts";

import { audit, staticDigest } from "./t08-legacy.ts";
// The parser is the deployment's CPython. A missing interpreter must never count as a rejection.
const withParser=it.runIf(!!process.env.OMB_L4_AUDIT_DB || existsSync("/opt/openmausbot/quant/.venv/bin/python"));
const hash = (s:string)=>createHash("sha256").update(s).digest("hex");
const code = "b=dataset['instruments'][0]['data']['bars']\nresult={'r':[[r['close_at'],r['c'],10*(r['c']/2.5-1)] for i,r in enumerate(b) if r['close_at'] in [5,7]]}";
const bars = [{close_at:5,c:1.875},{close_at:7,c:2.5}];
const bytes = '{"r":[[5,1.875,-2.5],[7,2.5,0.0]]}';
const report = {result:{r:[[5,1.875,-2.5],[7,2.5,0]]},result_hash:hash(bytes)};

withParser("uses just one AST-proven spelling and keeps direct evidence unchanged",()=>{
  const before = JSON.stringify([report,bars]);
  expect(staticDigest(code,report,bars)).toBe(hash(bytes));
  expect(JSON.stringify([report,bars])).toBe(before);
  expect(programResultMatches(report)).toBe(false);
});

withParser("rejects alternate spellings, malformed metadata, and ambiguous rows",()=>{
  for(const change of [{result_float_tokens:{}},{result_float_tokens:{"5":"0.0"}},{result_shape:null},
    {result_hash:hash(bytes.replace("0.0","-0.0"))},{result_hash:hash(bytes.replace("0.0","0"))}]){
    expect(()=>staticDigest(code,{...report,...change},bars)).toThrow();
  }
  for(const rows of [[],[...bars,bars[1]],bars.toReversed(),[bars[0],{close_at:7,c:2.50001}]]){
    expect(()=>staticDigest(code,report,rows)).toThrow();
  }
});

withParser("requires an immutable public path and the exact typed arithmetic",()=>{
  for(const source of [code+")",code+"\nresult=result",code.replace("for i,r","for i,i"),
    code.replace("r['c']/","r['l']/"),code.replace("2.5","2.50001"),code.replace("2.5","2"),
    code.replace("10*","-10*"),code.replace("['data']","['private']"),code.replace("if r","if globals() and r"),
    code.replace("'r':","'r':0,'r':"),code.replace("[0]","[False]")]){
    expect(()=>staticDigest(source,report,bars)).toThrow();
  }
});

withParser("rejects an extra direct field outside the public proof vocabulary",()=>{
  const source = code.replace("r['close_at'],", "r['close_at'],r['private'],");
  const payload = {result:{r:[[5,1,1.875,-2.5],[7,2,2.5,0]]},
    result_hash:hash('{"r":[[5,1,1.875,-2.5],[7,2,2.5,0.0]]}')};
  expect(()=>staticDigest(source,payload,bars)).toThrow();
});

it.runIf(!!process.env.OMB_L4_AUDIT_DB)("agrees with the independent Python pass over every original in the UTC window",()=>{
  expect(audit()).toEqual({programs:43,direct:41,static_positive_zero:2,matched:43});
});

withParser("rejects an unproven second result column",()=>{
  expect(()=>staticDigest(code,{...report,result:{values:[[1,0]],extra:[1]},result_hash:report.result_hash},bars)).toThrow();
});

withParser("does not accept an integer or negative zero from an arbitrary multi-field expression",()=>{
  for(const zero of ["0","-0.0","0.0","1-1"]){
    const raw = '{"a":[0.0],"b":2}';
    expect(()=>staticDigest("b=dataset['instruments'][0]['data']['bars']\nresult={'a':["+zero+"],'b':2}",
      {result:{a:[0],b:2},result_hash:hash(raw)},bars)).toThrow();
  }
});

withParser("proves the suffix and the selected bars against the public inputs, including matching bad digests",()=>{
  const src=code.replace("]}","],'next':sum(v['v'] for v in b[-20:])/20,'lower':sorted([v['l'] for v in b if v['l']<2.5])[-10:]}");
  const data=Array.from({length:20},(_,i)=>({close_at:i+1,c:i===4?1.875:i===6?2.5:3.25,v:1.5,l:i===0?1.75:3.5}));
  const result={...report.result,next:1.5,lower:[1.75]};
  const valid='{"lower":[1.75],"next":1.5,"r":[[5,1.875,-2.5],[7,2.5,0.0]]}';
  expect(staticDigest(src,{result,result_hash:hash(valid)},data)).toBe(hash(valid));
  for(const changed of [src.replace("v['l']<2.5","v['l']<1.5"),src.replace("/20,","/10,"),src.replace("[5,7]","[4,7]"),src.replace("for v in b[-20:]","for v, in b[-20:]")]){
    expect(()=>staticDigest(changed,{result,result_hash:hash(valid)},data)).toThrow();
  }
  expect(()=>staticDigest(src,{result:{...result,next:1.75},result_hash:hash(valid.replace("1.5,","1.75,"))},data)).toThrow();
});
