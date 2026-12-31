import {describe,it,expect} from "vitest";
import {loadPrefix,offers,normalize,task,checkFrame,roster,turns,armAllowed,summary,rank} from "./contest.ts";
import {path,read} from "./partition.ts";
import {existsSync} from "node:fs";
describe("P3.5-06 prospective guards",()=>{
  it("protects all 12 old windows and refuses unregistered access",()=>{
    expect(roster.length).toBe(12);
    expect(roster.every((x,i)=>!i||x-roster[i-1]>430*60)).toBe(true);
    expect(()=>loadPrefix(-1,"reserve-1")).toThrow();
    expect(()=>loadPrefix(12,"reserve-1")).toThrow();
    expect(turns("reserve-1",0)).toEqual(["V0","V2"]);
    expect(turns("reserve-1",1)).toEqual(["V2","V0"]);
    expect(turns("reserve-1-v1",1)).toEqual(["V1"]);
    expect(()=>turns("other",0)).toThrow();
    expect(armAllowed("V0","commit")).toBe(false);
    expect(armAllowed("V2","commit")).toBe(true);
    expect(rank(7,3)).toBe(1);
  });
  it("carries forward rejected attempt counts without turning a missing answer into a wait",()=>{
    const attempts=[{error:"cached_input",usage:{input:12,output:5,cachedInput:6},elapsedMs:12,wait:2},
                    {error:"professional_native_timeout",usage:null,elapsedMs:125000,wait:0}];
    expect(summary([{attempts,decision:null}])).toMatchObject({requests:2,retries:1,failed:2,absent:1,
      knownTokens:17,cached:6,unknown:1,inferenceMs:125012,hostMs:2});
  });
  it("checks original development data without opening a reserve slot",()=>{
    const f=loadPrefix(0,"development");
    checkFrame(f,f.evidence.asOf);
    const cutoff=f.evidence.asOf;
    expect(()=>checkFrame(f,cutoff-1)).toThrow();
    const late=structuredClone(f);
    late.evidence.quote.availableMs=cutoff*1000+1;
    expect(()=>checkFrame(late,cutoff)).toThrow();
    const q=offers(f,true);
    expect(q.length).toBe(8);
    expect(offers(f,false).length).toBe(6);
    const base=task("V0",f),next=task("V2",f),middle=task("V1",f);
    expect(base.evidence).toEqual(next.evidence);
    expect(base.budget).toEqual(next.budget);
    expect(base.calculator).toBeUndefined();
    expect(middle.reference).toBeUndefined();
    expect(next.reference).toHaveProperty("n");
    expect(JSON.stringify(next)).not.toMatch(/W03|development|attribution|originalAnswer|2026-12-31/);
    const a={choice:"commit",select:"long-history",lots:1,side:"long",counter:"chop",caseFor:"relative value",
      trigger:"now",price:0,limit:0,stop:0,take:0,life:0,why:"earlier distribution",outlook:"up"} as const;
    expect(normalize("V2",f,a).affected).toBe(true);
    expect(normalize("V2",f,{...a,choice:"wait"}).instruction).toBeNull();
    expect(normalize("V2",f,{...a,choice:"wait"}).affected).toBe(false);
    expect(normalize("V2",f,{...a,lots:500}).error).toBeTruthy();
    expect(normalize("V2",f,{...a,price:1500}).error).toBeTruthy();
    expect(normalize("V1",f,a).error).toBeTruthy();
    expect(normalize("V0",f,a).error).toBeTruthy();
    expect(normalize("V2",f,undefined).choice).toBeNull();
    for(const row of q){
      const result=normalize("V2",f,{...a,side:row.side,choice:row.direction==="now"?"act":"commit",
        select:row.id,lots:row.maxLots});
      expect(result.error).toBeNull();
      expect(result.instruction?.limit).toBe(row.limit);
    }
  });
  it("pins the independent standard",()=>{
    expect(read(path("promotion.json")).minimumExperienceShare).toBe(.2);
    if(existsSync(path("reserve-1.json")))expect(read(path("reserve-1.json")).starts).toEqual(roster);
  });
});
