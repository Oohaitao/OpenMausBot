/** Engineering only: constant true/false checks, no recommendation or input to the lead. */
import {ensure,hash,setup,root,store} from "./site.ts";
import {closedData,library,tools} from "./research_tools.ts";
import {pairedFields,pairedPrefix,pairedProgram} from "../../../server/agency/paired-research.ts";
import {join} from "node:path";

const initial=setup(3,60),d=closedData(initial),lib=library(),obs=d.observation;
ensure(tools.length===2 && !lib.menu(d).length,"Unexpected initial catalogue");
const measure={bars:1,lag:0,op:"gte",value:0};
const code=pairedPrefix+JSON.stringify({horizon:1,long:[{...measure,feature:"rangeBps"},{...measure,feature:"buy"}],short:[]});
const inputs={inputMode:"single" as const,intervalMode:"fixed" as const,minimumBars:2,requiredFields:pairedFields};
const question="Are both fields present on every completed row?";
const saveAs={name:"control",version:"1",applies:"Completeness checks only.",inputs};
const source={name:"program",arguments:JSON.stringify({code,question,saveAs}),id:"check"};
const key=hash(source);
const program=lib.run(d,source,key,true);
const call={name:"skill",arguments:JSON.stringify({question,name:"control",version:"1"}),id:"repeat"};
const repeated=lib.run(d,call,hash(call),false);
ensure(repeated===lib.run(d,call,hash(call),false) && hash(program)===hash(repeated) &&
  lib.entries[0].skill.usage===1 && repeated.result.events===29 && repeated.result.latest.at===obs.as_of &&
  repeated.result.examples.every((x,i)=>x.at===x.entryAt && x.exitAt===x.entryAt+60 &&
     x.exitAt<obs.as_of && x.at===obs.as_of-3540+120*i),"Repeat or timing");
const isolation=lib.isolation(d);
let rejects=0;
const deny=(check:()=>unknown)=>{
  try{check();}catch{rejects++;return;}
  throw Error("Accepted a negative control");
};
const rows=obs.instruments[0].data.bars!;
const last=rows.at(-1)!;
for(const part of [{available_at:obs.as_of+1},{t:last.t-60},{flow_available_at:obs.as_of+1},
  {taker_buy_volume:undefined},{taker_sell_volume:-1},{v:0}]){
  const data={bars:[...rows.slice(0,-1),{...last,...part}]};
  deny(()=>pairedProgram({...obs,instruments:[{...obs.instruments[0],data}]},code,question,inputs));
}
deny(()=>lib.run(d,{...call,id:"changed"},hash(call),false));
for(const patch of [{source:"other"},{sourceMode:"later"},{product:"other"},{version:"2"},{refs:["paper/change"]}]){
  const altered={...call,arguments:JSON.stringify({...JSON.parse(call.arguments),...patch})};
  deny(()=>lib.run(d,altered,hash(altered),false));
}
deny(()=>pairedProgram(obs,code,question,inputs,undefined,{interval:900}));
ensure(lib.entries[0].skill.usage===1,"Rejected invocation counted");
lib.entries[0].skill.status="suspended";
ensure(!lib.menu(d).length,"Suspension ignored");
deny(()=>lib.run(d,call,hash([call,"suspended"]),false));
const evidence={source:hash(source),input:program.dataset_hash,definition:program.code_hash,result:program.result_hash,
  asOf:obs.as_of,samples:program.result.events,tools:tools.map(t=>t.name),isolation,rejects,usage:1};
store(join(root,"research-controls.json"),evidence);
console.log(evidence);
