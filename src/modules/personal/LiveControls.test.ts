import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {afterEach,expect,it,vi} from "vitest";
import type {LiveDeliveryView} from "../../../shared/agency";
import {NoticeSummary} from "./LiveControls";

afterEach(()=>vi.unstubAllGlobals());

function render(notices:LiveDeliveryView){
  vi.stubGlobal("location",{hash:"#home"});
  return renderToStaticMarkup(createElement(NoticeSummary,{notices}));
}

it("shows the outstanding dispatch before any exchange event, independent of delivery or pause",()=>{
  const now=Date.now();
  const dispatch={mandate:"m",work:"original",at:now,pauseConfirmed:false,delivery:"absent" as const};
  const state={checkedAt:now,reconciledAt:now,items:[],unresolved:0,dispatches:[dispatch]};
  const markup=render(state);
  expect(markup).toContain("派单结果待核实");
  expect(markup).toContain("暂停未确认");
  expect(markup).toContain("本人私聊告警未核实");
  expect(markup).toContain("work=original");
  const sent=render({...state,dispatches:[{...dispatch,delivery:"sent"}]});
  expect(sent).toContain("告警已送达");
  expect(sent).toContain("暂停未确认");
  expect(render({...state,dispatches:[]})).toBe("");
});

it("keeps old protection evidence distinct from current reconciliation and dedicated alert delivery",()=>{
  const now=Date.now();
  const html=render({checkedAt:now,reconciledAt:now-120000,unresolved:1,items:[{
    pool:"p",mandate:"m",work:"original",event:7,at:now-120000,business:"RECONCILED",protectionConfirmed:true,
    status:"absent",reason:"historical",
  }]});
  expect(html).toContain("历史回执不能证明当前持仓受保护");
  expect(html).toContain("该回执含止损确认");
  expect(html).toContain("历史事件缺少专用回执，未补发");
  expect(html).not.toContain("本人私聊已送达");
});

it("shows residual protection and unverified fees even when no delivery is pending",()=>{
  const now=Date.now();
  const html=render({checkedAt:now,items:[],unresolved:0,reconciliation:{at:now,scheduled:2,checked:1,
    unresolved:1,remainingProtection:1,pendingFees:1}});
  expect(html).toContain("保护或订单未决 1 项");
  expect(html).toContain("待核费用 1 项");
  expect(html).toContain("剩余条件单 1 项");
  expect(html).not.toContain("专用通知已送达");
});
