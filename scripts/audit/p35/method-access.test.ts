// Distinguish "tool available" from "this particular method was offered" on real requests.
import {expect,it} from "vitest";
import {paperWork,availableMethod} from "../../../server/agency/records.ts";
import {reviewBasis,reviewTarget} from "../../../server/agency/feedback.ts";
import {styleGuide} from "../../../server/agency/reasoning.ts";
import {sha} from "../p3/register.ts";
import {fixedRoute} from "./fixed-route.ts";
import {horizon} from "./partition.ts";

const {book:{bot,m,source},b}=fixedRoute();
const before=horizon*1000;
const v=m.views[361];
const parent=m.work.find(w=>w.id===v.work)!;
const skills=m.skills!.filter(s=>s.at<before);
const skill=skills[0],program=m.work.find(w=>w.id===skill.work)!;

it("keeps a mixed-origin skill out of the current ordinary catalogue without marking it deleted",()=>{
  expect(v.at).toBeLessThan(before);
  expect(skills).toHaveLength(1);
  expect(skill.status).toBe("available");
  expect(program.parent).toBe(parent.id);
  expect(program.state).toBe("done");
  expect(parent.state).toBe("done");
  const sim=m.work.filter(w=>w.parent===parent.id&&w.stage==="nautilus_sim"&&w.finished!<before);
  expect(sim.map(w=>(w.inputs?.request as {action:string}).action).sort()).toEqual(["fills","state"]);
  expect(paperWork(m,parent.id)).toBe(true);
  expect(availableMethod(m,program)).toBe(false);
  const done=m.work.filter(w=>w.stage==="program"&&w.state==="done"&&w.finished!<before);
  const mixed=done.filter(w=>paperWork(m,w.parent!));
  expect(mixed).toHaveLength(57);
  expect(mixed.every(w=>!availableMethod(m,w))).toBe(true);
  expect(done.filter(w=>availableMethod(m,w))).toHaveLength(172);
  const freezes=m.receipts.filter(r=>r.at<before&&r.action==="冻结研究方法");
  expect(freezes).toHaveLength(43);
  expect(freezes.filter(r=>paperWork(m,r.work))).toHaveLength(40);
});

type Request={tools:{name:string}[];messages:{content:string}[]};
type Packet={capabilities:{skills?:{name:string;version:string}[];simulation?:unknown;experiment?:unknown};
  methods:{operations:string[]}[]};
function firstInputs(){
  const seen=new Set<string>();
  const calls=m.receipts.filter(r=>r.kind==="model"&&r.source==="api"&&r.trigger!=="intake"&&
    r.input&&!r.recallSuppressed&&r.at>parent.finished!&&r.at+(r.elapsedMs??0)<before);
  return calls.filter(r=>{
    if(seen.has(r.work))return false;
    seen.add(r.work);
    return true;
  }).map(r=>{
    const q=source.original<Request>(r.input!);
    const p:Packet=JSON.parse(q.messages[1].content);
    return {registered:r.agent===bot&&r.model?.model===b.route.model&&sha(r.model.instanceId)===b.route.instance&&
      (r.model.effort??r.model.variant)===b.route.effort,
      tools:q.tools.map(t=>t.name),simulation:!!p.capabilities.simulation,experiment:!!p.capabilities.experiment,
      listed:p.capabilities.skills?.some(s=>s.name===skill.name&&s.version===skill.version)??false,
      size:p.capabilities.skills?.length,methods:p.methods,
      styleOverride:Object.values(styleGuide).some(x=>q.messages[0].content.includes(x))};
  });
}

it("separates historical visibility from the present source filter",()=>{
  const entries=firstInputs();
  expect(entries).toHaveLength(107);
  expect(entries.filter(x=>x.listed)).toHaveLength(72);
  expect(entries.filter(x=>x.listed&&!x.simulation)).toHaveLength(0);
  const current=entries.filter(x=>x.registered);
  expect(current).toHaveLength(27);
  expect(current.every(x=>["program","study","skill"].every(name=>x.tools.includes(name)))).toBe(true);
  expect(current.every(x=>!x.listed&&x.size===0&&!x.simulation&&!x.styleOverride)).toBe(true);
  expect(current.filter(x=>x.experiment)).toHaveLength(24);
  expect(current.every(x=>x.methods.length===5)).toBe(true);
  expect([...new Set(current.flatMap(x=>x.methods.flatMap(y=>y.operations)))].sort()).toEqual(["max","min","sum"]);
});

it("traces refuted waiting theses to the actual next action, without scoring abstention as a loss",()=>{
  const history=m.views.filter(x=>x.at<before&&!x.withdrawn&&!x.scenario);
  const waits=history.filter(x=>x.action==="wait");
  expect(waits).toHaveLength(393);
  expect(waits.filter(x=>x.outcome?.status==="MARKET_ONLY"&&x.outcome.assessedAt<before)).toHaveLength(335);
  const reviews=history.flatMap(later=>(later.assessments??[]).flatMap(a=>{
    const prior=reviewTarget(m,a.ref);
    return prior?.action==="wait"&&prior.at<later.at?[{prior,later,a}]:[];
  }));
  expect(reviews.every(x=>x.prior.outcome?.status==="MARKET_ONLY"&&
      x.prior.outcome.assessedAt<=x.later.at)).toBe(true);
  expect(new Set(reviews.map(x=>x.prior.id)).size).toBe(296);
  expect(["supported","refuted","inconclusive"].map(key=>reviews.filter(x=>x.a.result===key).length))
    .toEqual([120,32,148]);
  const negative=reviews.filter(x=>x.a.result==="refuted");
  const linked=negative.filter(x=>reviewBasis(x.prior,source.original(x.later.snapshot!))?.kind==="market");
  expect(linked).toHaveLength(30);
  expect(negative.filter(x=>!linked.includes(x)).map(x=>m.views.indexOf(x.later)+1)).toEqual([120,121]);
  const cases=[...new Set(negative.map(x=>x.later))];
  expect(cases).toHaveLength(31);
  expect(cases.filter(x=>x.action==="wait")).toHaveLength(30);
  expect(cases.filter(x=>x.action==="hold")).toHaveLength(1);
  const parents=new Set(cases.map(x=>x.work));
  const children=m.work.filter(w=>w.at<before&&w.parent&&parents.has(w.parent));
  expect(children.some(w=>w.stage==="skill"||w.stage==="research"||
    (w.stage==="nautilus_sim"&&((w.inputs?.request as {action:string}).action==="backtest")))).toBe(false);
  const completed=children.filter(w=>w.stage==="program"&&w.state==="done"&&w.finished!<before);
  expect(completed).toHaveLength(15);
  expect(completed.every(w=>source.original<{independent_validation:boolean}>(w.artifact!).independent_validation===false)).toBe(true);
  const frozen=m.receipts.filter(r=>r.at<before&&parents.has(r.work)&&r.action==="冻结研究方法");
  expect(frozen).toHaveLength(7);
  expect(frozen.every(r=>source.original<{criterion:string}>(r.result!).criterion==="recomputable_output_only_v1")).toBe(true);
});
