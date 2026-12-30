import {expect,it} from "vitest";
import {auditSite,issueCounts,installedInterfaces,matchingNotices} from "./v2-site.ts";

it("never infers delivery from business execution or an unresolved inventory",()=>{
  expect(issueCounts({items:[],unresolved:0,incomplete:true})).toEqual({events:0,unresolved:0,sent:0,allMarkedSent:false});
  expect(()=>issueCounts({items:[],unresolved:1,incomplete:false})).toThrow();
});

it("requires both live interfaces, the exact committed inventory and every page",()=>{
  const ok={timelineStatus:200,noticesStatus:200,timelineVerified:true,noticesMatch:true,seen:30,expected:30};
  expect(installedInterfaces(ok)).toBe(true);
  for(const change of [{timelineStatus:404},{noticesStatus:404},{timelineVerified:false},{noticesMatch:false},
    {seen:29},{seen:0,expected:0}])expect(installedInterfaces({...ok,...change})).toBe(false);
  const event={mandate:"x",work:"w",event:1,at:12,business:"EXECUTED",status:"absent",pool:"p"} as const;
  expect(matchingNotices([event],[event])).toBe(true);
  expect(matchingNotices([event],[{...event,status:"sent"}])).toBe(false);
  expect(matchingNotices([event],[event,{...event,event:2}])).toBe(false);
  expect(matchingNotices([event],[{...event,work:"another"}])).toBe(false);
});

it.runIf(!!process.env.OMB_L4_AUDIT_DB)("reads the real service baseline or the matching installed timeline without disclosing identifiers",async()=>{
  const result=await auditSite();
  expect(result.projection.roles).toMatchObject({bound:5,writers:1,expectedLead:true,selectedDenied:0});
  expect(result.projection.legacyIntents).toEqual({reverseRejected:true,closeOnly:true,feesRecorded:true});
  expect(result.history.views).toBeGreaterThanOrEqual(432);
  if(result.version===6571){
    expect(result.history).toMatchObject({timelineStatus:404,noticesStatus:404,timelineVerified:false});
    expect(result.committed.events).toBe(5);
    expect(result.interfacesReady).toBe(false);
  }else{
    expect(result.interfacesReady).toBe(true);
    expect(result.history.notices).not.toBeNull();
  }
  expect(JSON.stringify(result)).not.toMatch(/[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-|@[a-z]+\./i);
},90000);
