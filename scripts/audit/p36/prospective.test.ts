import {it,expect} from "vitest";
import {join} from "node:path";
import {existsSync} from "node:fs";
import {local,read,root} from "./site.ts";
import {drainPair,checkOpen,calibrate,claimStatus} from "./prospective.ts";

it("waits for in-flight receipts when one side hits its cap, without continuing the peer",async()=>{
  const log:string[]=[];
  let released!:()=>void;
  const returned=new Promise<void>(resolve=>{released=resolve;});
  let complete=false;
  const result=drainPair(async(side,signal)=>{
    if(side==="v0"){
      await Promise.resolve();
      throw Error("Budget exhausted");
    }
    await returned;
    log.push("persisted");
    checkOpen(signal);
    log.push("extra request");
    return side;
  }).finally(()=>{complete=true;});
  await new Promise(resolve=>setImmediate(resolve));
  expect(complete).toBe(false);
  released();
  await expect(result).rejects.toThrow("Budget exhausted");
  expect(log).toEqual(["persisted"]);
});
it("keeps the two results in arm order and aborts on either failure",async()=>{
  expect(await drainPair(async side=>side)).toEqual(["v0","v2"]);
  await expect(drainPair(async side=>{if(side==="v2")throw new Error("Rejected");return 1;})).rejects.toThrow("Rejected");
});
it("reconstructs the actual missing receipt without resubmitting or labeling it complete",()=>{
  const path=join(local,"learning-pair-1-5-v2");
  const status=claimStatus(path);
  const partial=read(join(root,"learning-pair-1-5-prefix.json"));
  expect(status).toEqual({requests:36,confirmed:35,unknown:[partial.v2.unknown.request],unverified:[]});
  expect(existsSync(join(local,"learning-pair-1-6-v0"))).toBe(false);
  expect(claimStatus(join(local,"learning-pair-1-5-v0")).confirmed).toBe(36);
});
it("budgets include tool continuations and the observed peak over a full trading horizon",()=>{
  const cost=calibrate();
  expect(cost.peak15).toBe(9);
  expect(cost.peak60).toBe(26);
  expect(cost.trade.calls).toBeGreaterThanOrEqual(cost.peak15*12);
  expect(cost.trade.tokens).toBeGreaterThan(cost.trade.calls*cost.peakTokens);
});
import {reserve,direct,review} from "./formation.ts";
it("restricts new formation to the reserve and never borrows the abandoned pair",()=>{
  expect(reserve(1)).toBe("formation-2");
  for(const i of [0,2,3,4,5,6])expect(()=>reserve(i)).toThrow();
  expect(()=>reserve(2,{review:{version:"candidate"},holdoutAuthorized:false})).toThrow();
  expect(reserve(2,{review:{version:null},holdoutAuthorized:false})).toBe("formation-3");
  expect(direct).toContain("development_trade");
  expect(review).toContain("development_review");
  expect(direct).not.toContain("Choose your own research question");
});
