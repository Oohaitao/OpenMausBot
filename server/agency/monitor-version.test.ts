import {expect,it} from "vitest";
import type {ResearchTopic,Work} from "../../shared/agency.ts";
import {currentMarketWatch} from "./monitor-policy.ts";
import {monitorNotice,monitorVersionIssue,monitorOptions} from "./planning.ts";
import {diagnose} from "./correction.ts";

const old:Work={id:"ref",event:"follow",task:"Check",at:10,revision:3,state:"waiting",
  topic:"focus",question:"q1",topicVersion:1,wake:{kind:"bar",reason:"Review"}};
const topic:ResearchTopic={id:"focus",asset:"CRYPTO/BTC",status:"active",question:"Review?",questionId:"q1",version:1,
  updated:10,work:"opening",refs:[],reason:"Test"};
const revised={...topic,version:2,questionId:"q2"};

it("retains a progress-only watch and prevents stale market wakeups without dropping independent reviews",()=>{
  expect(currentMarketWatch([topic],old)).toBe(true);
  expect(currentMarketWatch([revised],old)).toBe(false);
  expect(currentMarketWatch([{...topic,questionId:"other"}],old)).toBe(false);
  expect(currentMarketWatch([revised],{...old,topic:undefined})).toBe(true);
  expect(currentMarketWatch([revised],{...old,wake:{kind:"time",at:100,reason:"Review"}})).toBe(true);
  expect(currentMarketWatch([revised],{...old,topicVersion:2,question:"q2"})).toBe(true);
  expect(currentMarketWatch([{...topic,status:"closed"}],old)).toBe(false);
});

it("rejects a sole stale reference and gives options scoped to the submitted revision",()=>{
  const issue=monitorVersionIssue(old,revised);
  expect(issue.message).toMatch(/v1.*v2/);
  expect(issue).toMatchObject({field:"next.ref",code:"monitor_condition"});
  const diagnosis=diagnose(issue,"plan");
  expect(diagnosis.monitorConflict).toEqual({topic:"focus",ref:"ref",from:1,to:2});
  const access={nextRefs:["ref"],editIds:["ref"]};
  expect(monitorOptions([old],access)).toEqual(access);
  const options=monitorOptions([old],access,diagnosis.monitorConflict);
  expect(options.nextRefs).toEqual([]);
  expect(options.editIds).toEqual(["ref"]);
  expect(issue.message).toMatch(/new.*condition/);
  expect(issue.message).toMatch(/end/);
  expect(access.nextRefs).toEqual(["ref"]);
});

it("does not expose hidden IDs or remove unrelated options during correction",()=>{
  const rows=[old,{...old,id:"sibling"},{...old,id:"other",topic:"independent"},{...old,id:"hidden",topic:"independent"}];
  const options=monitorOptions(rows,{nextRefs:["other","ref","sibling"],editIds:[]},monitorVersionIssue(old,revised).monitorConflict);
  expect(options.nextRefs).toEqual(["other"]);
  expect(options.editIds).toEqual([]);
});

it("provides the same version conflict after a separate plan change as after rejecting a combined report",()=>{
  const conflict=monitorVersionIssue(old,revised).monitorConflict!;
  expect(monitorNotice([conflict])).toMatchObject([{topic:"focus",ref:"ref",from:1,to:2,
    reason:expect.stringMatching(/v1.*v2.*new market condition/)}]);
  expect(monitorNotice([])).toBeUndefined();
});
