import {describe,expect,it} from "vitest";
import {loadFrame,decide,prompt,order,validate,positions,type Response} from "./flow.ts";
const wait:Response={choice:"wait",outlook:"up",caseFor:"flow",counter:"range",why:"check buyers",
  side:"none",select:"none",lots:0,trigger:"none",price:0,limit:0,stop:0,take:0,life:0,
  observe:"buyer15",operator:"gt",threshold:.54};

describe("P3.5-06 registered choices, follow-ups and causal isolation",()=>{
  it("interleaves independent pairs without repeating finalized choices",()=>{
    expect(order("flow-1",0)).toEqual(["V0","V2"]);
    expect(order("flow-1",3)).toEqual(["V2","V0"]);
    expect(order("flow-1-v1",1)).toEqual(["V1"]);
    expect(()=>order("flow-1",6)).toThrow();
    expect(positions("flow-1",0,1,new Set(["V2"]))).toEqual(["V2"]);
    expect(positions("flow-1",0,1,new Set())).toEqual([]);
    expect(positions("flow-1",0,0,new Set())).toEqual(["V0","V2"]);
  });
  it("protects dated observations and denies use of another version's menu",()=>{
    const f=loadFrame("development",0,0);
    const late=structuredClone(f);
    late.facts.series[5][1]=f.facts.cutoff*1000+1;
    expect(()=>validate(late,1798043400,0)).toThrow();
    const v0=prompt("V0",f);
    const v1=prompt("V1",f);
    const v2=prompt("V2",f);
    expect(v0.facts).toEqual(v2.facts);
    expect(v0.menu).toBeUndefined();
    expect(v1.menu?.length).toEqual(6);
    expect(v1.reference).toBeUndefined();
    expect(v2.menu?.length).toEqual(8);
    expect(v2.reference?.rows).toEqual(f.method.odds);
    expect(decide("V2",f,undefined,0)).toMatchObject({choice:null,error:"missing",follow:false});
    expect(decide("V0",f,wait,0)).toMatchObject({instruction:null,error:null,follow:true});
    const priced:Response={...wait,select:"long-pull",lots:1,side:"long"};
    expect(decide("V2",f,priced,0)).toMatchObject({alternative:{lots:1},instruction:null,follow:true});
    expect(decide("V2",f,{...priced,lots:999},0).error).toBeTruthy();
    for(const item of f.method.menu){
      const choice:Response={...priced,select:item.id,choice:item.direction==="now"?"act":"commit",
        observe:"none",operator:"none",threshold:0,side:item.side};
      expect(decide("V2",f,choice,0)).toMatchObject({instruction:{lots:1,price:item.price},error:null,follow:false});
      expect(decide("V0",f,choice,0).error).toBeTruthy();
      expect(decide("V2",f,{...choice,limit:1},0).error).toBeTruthy();
      if(item.id.endsWith("tail"))expect(decide("V1",f,choice,0).error).toBeTruthy();
    }
  });
  it("uses only the own frozen follow-up, without granting an extension",()=>{
    const f=loadFrame("development",0,1);
    const task=prompt("V0",f,wait);
    expect(task.previous?.answer).toEqual(wait);
    expect(task.previous?.observed).toEqual(f.facts.features.buyer15);
    expect(task.previous?.met).toEqual(f.facts.features.buyer15>.54);
    expect(decide("V0",f,wait,1).follow).toBe(false);
    expect(decide("V0",f,{...wait,threshold:1.1},0).error).toBeTruthy();
    expect(decide("V0",f,{...wait,choice:"act"},0).error).toBeTruthy();
  });
});
