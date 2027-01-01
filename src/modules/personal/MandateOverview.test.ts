import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { DecisionTimeline, Summary } from "../../../shared/agency";
import { needsFullMandate, overviewRefresh, OverviewStatus, TimelineRows } from "./MandateOverview";

const summary={
  id:"m",updated:1600000000000,domain:"investment",status:"paused",questions:3,tasks:8,
  current:{version:4,profile:{goal:"观察条件变化",market:{pool:"p"},constraints:""}},
  operation:{tracking:"已暂停",protection:"最近回执含止损单",delivery:"送达未知",unknown:1},
  inference:{pending:1},latest:{id:"view",claim:"等待核实",at:1599999999000,next:{kind:"time",reason:"Review again.",at:1600000001000}},
} as unknown as Summary;

it("keeps the landing page and list filters off the unbounded detail route",()=>{
  expect(needsFullMandate("m")).toBe(false);
  expect(needsFullMandate("m?from=records")).toBe(false);
  for(const route of ["m/view","m?tab=report","m?tab=memory","m?work=old","m?topic=old","m?edit=1"])
    expect(needsFullMandate(route)).toBe(true);
});

it("keeps incidental updates light and discards old originals after permission, scope or list changes",()=>{
  const prior={...summary,history:{access:"allowed",results:"first",settings:"one"}};
  expect(overviewRefresh(prior,{...prior,updated:prior.updated+1})).toBe("brief");
  expect(overviewRefresh(prior,{...prior,history:{...prior.history,results:"new"}})).toBe("brief");
  expect(overviewRefresh(prior,{...prior,history:{...prior.history,settings:"two"}})).toBe("reset");
  expect(overviewRefresh(prior,{...prior,history:{...prior.history,access:"withdrawn"}})).toBe("reset");
  expect(overviewRefresh(prior,{...prior,current:{...prior.current,version:5}})).toBe("reset");
  expect(overviewRefresh(prior,{...prior,id:"other"})).toBe("reject");
  expect(overviewRefresh(prior,{...prior,domain:"work"})).toBe("reject");
});

it("shows unresolved work, current protection and paused monitoring before recent claims",()=>{
  const html=renderToStaticMarkup(createElement(OverviewStatus,{summary}));
  expect(html).toContain("已暂停");
  expect(html).toContain("最近回执含止损单");
  expect(html).toContain("送达未知");
  expect(html).toContain("实盘授权待核实");
  expect(html.indexOf("需要处理")).toBeLessThan(html.indexOf("最近回执含止损单"));
  expect(html.indexOf("最近回执含止损单")).toBeLessThan(html.indexOf("等待核实"));
  expect(html).not.toContain("Review again.");
  expect(html).not.toContain("已经成交");
});

it("identifies an uncommitted update separately from the last saved judgment",()=>{
  const data={...summary,operation:{...summary.operation!,pendingCommit:true,tracking:"保存待核实"}};
  const html=renderToStaticMarkup(createElement(OverviewStatus,{summary:data}));
  expect(html).toContain("尚有未确认保存的变化");
  expect(html.indexOf("尚有未确认保存的变化")).toBeLessThan(html.indexOf("最近判断"));
  expect(html).toContain("最近回执含止损单");
});

it("retains original positions and marks paper results without claiming a live execution",()=>{
  const page:DecisionTimeline={mandate:"m",revision:1,watermark:1,total:1,
    items:[{id:"v",sequence:7,revision:1,at:1600000000000,kind:"paper",claim:"核对结果",action:"wait",next:"scan"}]};
  const html=renderToStaticMarkup(createElement(TimelineRows,{page}));
  expect(html).toContain("第 7 版");
  expect(html).toContain("模拟复盘");
  expect(html).toContain("#m/v");
  expect(html).not.toContain("实盘成交");
});

it("only promotes an unexpired waiting commitment for the current mandate revision",()=>{
  const now=Date.now(),wake={kind:"input" as const,reason:"More information.",deadline:now+10_000};
  const active={...summary,status:"active",latest:{...summary.latest,revision:4,next:wake},
    active:{revision:4,state:"waiting",wake,original:"view"}} as unknown as Summary;
  const render=(m:Summary)=>renderToStaticMarkup(createElement(OverviewStatus,{summary:m}));
  expect(render(active)).toContain("打开原判断回复");
  for(const row of [
    {...active,status:"paused" as const},
    {...active,status:"closed" as const},
    {...active,current:{...active.current,profile:{...active.current.profile,until:now-1}}},
    {...active,active:undefined},
    {...active,latest:{...active.latest!,revision:3}},
    {...active,active:{...active.active!,revision:3}},
    {...active,active:{...active.active!,state:"cancelled" as const}},
    {...active,active:{...active.active!,wake:{...wake,deadline:now-1}}},
  ]){
    const html=render(row);
    expect(html).not.toContain("打开原判断回复");
    expect(html).toContain("历史建议");
    expect(html).toContain("最近回执含止损单");
    expect(html).not.toContain("More information.");
  }
});

it("shows a missed decision independently of scanning and links the original work",()=>{
  for(const [inference,message] of [["rejected","HTTP 400"],["unknown","禁止重送"],["invalid","答复校验未通过"]] as const){
    const html=renderToStaticMarkup(createElement(OverviewStatus,{summary:{...summary,status:"active",operation:{
      ...summary.operation!,healthy:false,tracking:"持续巡查中",judgment:{state:"blocked",inference,work:"original"}}}}));
    for(const value of ["判断受阻",message,"持续巡查中","work=original","最近回执含止损单"])expect(html).toContain(value);
  }
});
