// Distinguish "tool available" from "this particular method was offered" on real requests.
import {expect,it} from "vitest";
import {paperWork,availableMethod} from "../../../server/agency/records.ts";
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
