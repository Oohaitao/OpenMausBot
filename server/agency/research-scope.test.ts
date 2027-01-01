import {expect,it} from "vitest";
import {createHash} from "node:crypto";
import {canUseSkills,eligibleSource,skillDirectory,resolveSkill} from "./research-scope.ts";
import type {ResearchSkill} from "../../shared/agency.ts";

const origin={owner:11,domain:"investment",pool:"alpha",agent:"lead",memory:true} as const;
const source={...origin,available:true,complete:true,root:"live",at:100,verified:true} as const;
const code="study";
const skill:ResearchSkill={name:"test",version:"1",work:"source",question:"What would disprove it?",at:100,usage:0,
  status:"available",code,source:createHash("sha256").update(code).digest("hex")};

it("requires an identified matching origin and a verified source before projecting a method",()=>{
  expect(eligibleSource(origin,source,100)).toBe(true);
  expect(eligibleSource(origin,undefined,101)).toBe(false);
  for(const patch of [{owner:undefined},{owner:12},{pool:"beta"},{domain:"life"},{agent:"another"},
    {pool:undefined},{available:false},{complete:false},{verified:false},{root:"paper"},{root:"reconstructed"},
    {root:"unverified"},{at:101},{at:NaN}])
    expect(eligibleSource(origin,{...source,...patch},100)).toBe(false);
});
it("filters both directory and invocation, refusing duplicate keys, disabled access or changed bytes",()=>{
  expect(canUseSkills(true,{})).toBe(true);
  for(const [enabled,w] of [[false,{}],[true,{trigger:"paper"}],[true,{revisit:true}],[true,{scenario:true}]] as const)
    expect(canUseSkills(enabled,w)).toBe(false);
  expect(skillDirectory(false,[skill])).toEqual([]);
  expect(skillDirectory(true,[skill])[0]).toMatchObject({executable:true,source:"source"});
  expect(resolveSkill(true,[skill],"test","1")).toBe(skill);
  for(const candidates of [[skill,skill],[{...skill,code:"wrong"}],[{...skill,status:"suspended" as const}],[]]){
    expect(skillDirectory(true,candidates)).toEqual([]);
    expect(()=>resolveSkill(true,candidates,"test","1")).toThrow();
  }
  expect(()=>resolveSkill(false,[skill],"test","1")).toThrow();
});

it("keeps a reconstructed study local to the same replay and blocks its use in ordinary work",()=>{
  const frozen={...origin,replay:"current"};
  const reconstructed={...source,root:"reconstructed",replay:"current"};
  expect(eligibleSource(frozen,reconstructed,101)).toBe(true);
  expect(eligibleSource(origin,reconstructed,101)).toBe(false);
  expect(eligibleSource(frozen,source,101)).toBe(false);
  expect(eligibleSource(frozen,{...reconstructed,replay:"unrelated"},101)).toBe(false);
  expect(eligibleSource({...frozen,memory:false},reconstructed,101)).toBe(false);
});
