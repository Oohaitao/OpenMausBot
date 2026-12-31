import {it,expect} from "vitest";
import {checkOrder,rollup} from "./receipts.ts";

it("does not charge cache twice, discard retries or turn missing costs into zero",()=>{
  const a={start:4,end:11,usage:{input:10,output:20,cachedInput:5},usd:null,idleMs:3,error:"multiple_turns_and_cache",n:0};
  const timeout={...a,start:21,end:31,usage:null,error:"professional_native_timeout",n:1};
  const b={...a,start:44,end:45,usage:{input:3,output:9,cachedInput:0},error:null,n:2};
  expect(rollup([a,timeout,b])).toMatchObject({calls:3,retries:2,failures:2,unknownUsage:1,knownTokens:42,
    input:13,output:29,reportedCache:5,knownRejectedTokens:30,modelMs:18,idleMs:9,usd:null});
});
it("rejects attempts after success, overlapping times and out-of-order requests",()=>{
  const t={start:100,end:200,n:0,error:null};
  const f={...t,error:"invalid_form"};
  expect(()=>checkOrder([t],101,200)).toThrow();
  expect(()=>checkOrder([t],99,199)).toThrow();
  expect(()=>checkOrder([t,{...t,start:202,end:230,n:1}],99,235)).toThrow();
  expect(()=>checkOrder([f,{...t,start:199,end:230,n:1}],99,235)).toThrow();
  expect(()=>checkOrder([f,{...t,start:201,end:230,n:2}],99,235)).toThrow();
  expect(()=>checkOrder([f,{...t,start:201,end:230,n:1}],99,235)).not.toThrow();
});
