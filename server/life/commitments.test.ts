import { expect, it } from "vitest";
import type { Mandate, Report } from "../../shared/agency.ts";
import { digest } from "./commitments.ts";
import { searchInvestments } from "../agency/records.ts";

it("uses only public labels in group digests, including investment results",()=>{
  const v={id:"v",work:"w",claim:"private claim",change:"private change",next:{kind:"input",reason:"private reason"},
    execution:{status:"private status"},risk:{status:"NO_INTENT"}} as unknown as Report;
  for(const domain of ["investment","work","learning","life"]){
    const m={id:"private-mandate",domain,work:[],views:[v]} as unknown as Mandate;
    const text=digest(m,v,true);
    expect(text).not.toMatch(/private|\/case|调仓|观察测算/);
    expect(text).toContain("已保存");
    expect(digest(m,v,false)).toContain("private claim");
  }
});

it("renders a private Chinese conclusion with a structured next step and keeps internal notes in the original",()=>{
  const v={id:"v",revision:1,work:"w",at:1,claim:"等待确认。",change:"internal change",action:"wait",
    next:{kind:"price",reason:"internal reason",price:10,direction:"above"},risk:{status:"NO_INTENT",blockers:[]},
    execution:{status:"REJECTED",orders:[]}} as unknown as Report;
  const m={id:"m",domain:"investment",work:[{id:"w",revision:1}],views:[v],revisions:[{version:1,profile:{market:{products:[]}}}]} as unknown as Mandate;
  expect(digest(m,v,false)).toContain("价格触发时复核");
  expect(digest(m,v,false)).toContain("执行核验未通过");
  expect(digest(m,v,false)).not.toMatch(/internal|REJECTED/);
  m.work[0].trigger="paper";
  delete v.execution;
  delete v.risk;
  const notice=digest(m,v,false);
  expect(notice).toContain("模拟复盘");
  expect(notice).not.toContain("回复这条消息");
  const result=searchInvestments([m],{kind:"decisions"});
  expect(result.items[0]).toMatchObject({status:"paper",next:"价格触发时复核"});
  expect(v.next.reason).toBe("internal reason");
});
