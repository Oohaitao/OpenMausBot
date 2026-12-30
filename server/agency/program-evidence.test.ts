import {createHash} from "node:crypto";
import {expect,it} from "vitest";
import {auditSource} from "./audit-source.ts";
import {methodAudit} from "./method-audit.ts";
import {programResultMatches,programEvidence,programDataset} from "./program-evidence.ts";
import {digestResult} from "./packet.ts";
import type {Observation,SkillInput} from "../../shared/agency.ts";

const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const db=process.env.OMB_L4_AUDIT_DB;
const from=Date.parse("2026-12-20T00:00:00Z"),until=Date.parse("2026-12-29T00:00:00Z");

it("verifies Python JSON in Unicode order and requires explicit evidence for integral floats",()=>{
  const result={"😀":2,"中":[true,1e-7,2,0,null],"\ue000":"a\n","10":1e-5,"2":1};
  const plain='{"10":1e-05,"2":1,"中":[true,1e-07,2,0,null],"\ue000":"a\\n","😀":2}';
  const tagged=plain.replace(",2,0,null",",2.0,-0.0,null");
  const valid={result,result_hash:hash(tagged),result_float_tokens:{"3":"2.0","4":"-0.0"}};
  expect(programResultMatches({result,result_hash:hash(plain)})).toBe(true);
  expect(programResultMatches(valid)).toBe(true);
  for(const result_float_tokens of [undefined,null,[],{},{"3":"2.0"},{"3":"2.0","4":"0.0"},
    {"3":"2.0","4":"-0.0","6":"3.0"},{"03":"2.0","4":"-0.0"},{"3":"2.00","4":"-0.0"}])
    expect(programResultMatches({...valid,result_float_tokens})).toBe(false);
  for(const n of [NaN,Infinity,Number.MAX_SAFE_INTEGER+1])
    expect(programResultMatches({result:{n},result_hash:hash(JSON.stringify({n}))})).toBe(false);
  expect(programResultMatches({...valid,result:{...result,"😀":3}})).toBe(false);
  expect(digestResult(valid)).toEqual({result,result_hash:hash(tagged)});
  expect(valid.result_float_tokens).toEqual({"3":"2.0","4":"-0.0"});
});

it("projects only declared public fields and enforces cutoff, flow receipt, units and minimum bars",()=>{
  const item={product:{id:"asset",venue:"test"},units:{time:"s",price:"USD",volume:"lot"},
    data:{bars:[{t:0,close_at:60,available_at:61,c:2,v:8,flow_available_at:62,taker_buy_volume:5},
      {t:60,close_at:120,available_at:121,c:4}]}};
  const obs={scope:{interval:60,include:["bars"],products:["asset"]},as_of:61,instruments:[item]} as unknown as Observation;
  const args:SkillInput={inputMode:"single",requiredFields:["bars.c"],minimumBars:1,intervalMode:"fixed"};
  const expected='{"as_of":61,"feeBps":null,"instruments":[{"data":{"bars":[{"available_at":61,"c":2,"close_at":60,"t":0}]},"missing":[],"product":{"id":"asset","venue":"test"},"units":{"price":"USD","time":"s"}}],"interval":60,"schema_version":"program/1","slippageBps":null}';
  expect(programDataset(obs,args,"asset").digest).toBe(hash(expected));
  expect(()=>programDataset(obs,{...args,minimumBars:2})).toThrow();
  expect(()=>programDataset(obs,{...args,requiredFields:["bars.taker_buy_volume"]})).toThrow();
  expect(()=>programDataset(obs,args,"other")).toThrow();
  expect(()=>programDataset(obs,{...args,inputMode:"basket"})).toThrow();
  expect(programDataset({...obs,as_of:62},{...args,requiredFields:["bars.taker_buy_volume"]})).toBeDefined();
  item.units.price="";
  expect(()=>programDataset(obs,args)).toThrow();
});

it.runIf(db)("preserves all frozen program receipts and isolates two unverified historical outputs",()=>{
  const source=auditSource(db!);
  const result=methodAudit(source,until,from);
  expect(result.programs).toMatchObject({total:43,bound:43,datasets:43,results:41,verified:41});
  expect(result.unverified).toBe(true);
  expect(result.pairs).toHaveLength(0);
  const m=source.mandate;
  const row=m.receipts.find(r=>r.action==="冻结研究方法" && r.at>=from && r.at<until)!;
  const tool=m.receipts.find(r=>r.work===row.ref && r.kind==="tool" && r.status==="returned")!;
  const check=(receipts:typeof m.receipts)=>programEvidence({...m,receipts},row,source.original);
  expect(check(m.receipts).bound).toBe(true);
  const rest=m.receipts.filter(r=>r!==tool);
  for(const extra of [[],[tool,tool],[{...tool,elapsedMs:-1}],[{...tool,at:row.at+1}],[{...tool,result:row.result}],
    [{...tool,input:row.input}],[{...tool,action:"study"}]])
    expect(check([...rest,...extra]).bound).toBe(false);
});
