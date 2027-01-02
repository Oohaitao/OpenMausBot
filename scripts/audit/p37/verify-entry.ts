/** No inference or memory writes. Verify every private request, tool continuation and model receipt. */
import {join} from "node:path";
import {readFileSync,readdirSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {memoryEpoch} from "../../../server/memory-epoch.ts";
import {modelAction} from "../../../server/agency/reasoning.ts";
import {createSharedMemory} from "../../../server/shared-memory.ts";
import {trainingProof,lessonText} from "../../../server/agency/training-experience.ts";
import {ensure,hash,read,sha,store} from "../p36/site.ts";
import {lock} from "../p36/receipt.ts";
import {access,allowedTools,directory,root,setup,start} from "./entry.ts";
import {data,lead,readExperience} from "./memory.ts";

const plan=read(join(root,"admission-1.json")),out=read(join(root,"admission-1-result.json"));
const receipt=read(join(directory("admission-1-repaired"),"lesson.json"));
const p=trainingProof(data,receipt.source);
ensure(p && p.response===out.steps[1].at(-1).response && p.request===out.steps[1].at(-1).request &&
  p.original===out.source && p.version===out.revision && hash(receipt)===out.receipt &&
  out.registration===sha(join(root,"admission-1.json")) && out.verifier===sha(join(root,"admit.ts")),"Invalid source");
const bot=readExperience(),c=createSharedMemory({...process.env,GBRAIN_INTERNAL_READ_ONLY:"true"});
const entity="openmausbot-self-"+hash(memoryEpoch+":"+lead).slice(0,28);
const shards=await c.personalShards(entity);
const ids=await Promise.all(shards.map(async key=>{
  const h=hash(receipt.ref),id=[h.slice(0,8),h.slice(8,12),"5"+h.slice(13,16),"8"+h.slice(17,20),h.slice(20,32)].join("-");
  const records=await c.personalFacts(key,Date.now(),true);
  const anchor=records.find(f=>f.provenance==="omb-self/"+receipt.ref+"/"+receipt.source);
  if(!anchor)return;
  const ack=await c.factReceipt(id,key);
  ensure(ack?.id===anchor.id && !ack.conflictProposalRef && anchor.visibility==="private" &&
    Date.parse(anchor.ingestedAt!)===receipt.confirmedAt && anchor.entity===key &&
    hash(ack.id)===read(join(directory("admission-1-repaired"),"lesson-ack.json")).remote,"Fact mismatch");
  return hash(ack.id);
}));
ensure(ids.filter(Boolean).length===1,"Missing or duplicate memory");
const opened=await bot.read(lead,1200,{query:"BTCUSDT scan",ambient:true});
const visible=opened.items.find(i=>i.ref===receipt.ref);
ensure(visible && visible.source===receipt.source && hash(visible.text)===p.version &&
  !(await bot.read(lead,1200,{refs:[receipt.ref],cutoff:plan.observedAt*1000})).items.length,"Ordinary read mismatch");
const consultations:string[]=[];
let calls=0,tokens=0,tools=0,elapsed=0;
const summaries=[];
for(const [i,name] of ["before","review","after"].entries()){
  const dir=directory("admission-1-"+name),steps=out.steps[i];
  const cutoff=i===1?plan.cutoff:plan.observedAt;
  const frame=access({kind:"frame",now:cutoff});
  ensure(frame.market.asOf===cutoff && lock(setup(frame))===plan.lock && frame.proof===plan.proofs[Number(i===1)],
    "Changed evidence");
  ensure(steps.length===readdirSync(dir).filter(f=>f.endsWith(".request")).length &&
    steps.length===readdirSync(dir).filter(f=>f.endsWith(".response")).length,"Unaccounted attempt");
  let previous:unknown[]=[];
  for(const [n,step] of steps.entries()){
    const file=join(dir,"call-"+n);
    const req=read(file+".request"),res=read(file+".response"),r=res.reply,body=req.body;
    const packet=JSON.parse(body.messages[1].content);
    ensure(req.request===hash(body) && req.request===step.request && req.lock===plan.lock &&
      hash(r)===step.response && hash(r.requestId)===step.provider && r.actualModel===plan.route.model &&
      res.received>=req.started && res.elapsed===res.received-req.started &&
      body.model===plan.route.model && same(body.tools.map((t:{function:{name:string}})=>t.function.name),allowedTools.map(t=>t.name)) &&
      same(body.messages.slice(0,previous.length),previous) && body.messages.length===Math.max(2,previous.length) &&
      same(packet.market,frame.market) && packet.identity.botId===lead && !packet.liveMode.enabled &&
      packet.liveMode.authority==="none" && packet.observedAt===cutoff && !!packet.record===(i===1) &&
      !packet.account && !packet.orders && !packet.portfolio && !packet.memory,"Wire mismatch");
    if(!n)ensure(step.request===(i===1?plan.review:plan.ordinary.observation),"Not the same input");
    previous=[...body.messages];
    if(r.toolCalls?.length){
      previous.push({role:"assistant",content:r.text,tool_calls:r.toolCalls.map((t:{id:string;name:string;arguments:string})=>
        ({id:t.id,type:"function",function:{name:t.name,arguments:t.arguments}}))});
      for(const [j,t] of r.toolCalls.entries()){
        const tool=read(file+"-tool-"+j+".json");
        ensure(tool.cutoff===cutoff && tool.job.kind===t.name && typeof t.id==="string","Clock mismatch");
        if(t.name==="memory_search"){
          ensure(i!==1 && tool.result.length===(i===2?1:0),"Recall exposure");
          if(i===2){
            const item=tool.result[0];
            ensure(item.text===visible.text && same(Object.keys(item).sort(),["ref","text"]) &&
              out.consulted[item.ref]===p.version,"Unverified memory projection");
            consultations.push(item.ref);
          }
        }else{
          ensure(["fields","evidence"].includes(t.name) && tool.result.as_of===cutoff &&
            [...tool.result.rows??[],...tool.result.bars??[]].every(row=>row.close_at<=cutoff &&
              row.available_at<=cutoff && row.t>=start+16*3600),"Future field");
        }
        previous.push({role:"tool",tool_call_id:t.id,content:JSON.stringify(tool.result)});
        tools++;
      }
    }else{
      const action=modelAction(r,"investment");
      ensure(n===steps.length-1 && action.kind==="report" && action.action==="wait" && !action.targets.length &&
        !action.monitors.length && !action.notify,"Unexpected effect");
      if(i===1){
        ensure(action.experience,"No lesson");
        const {before,after,boundary,invalidIf}=action.experience;
        ensure(lessonText({before,after,boundary,invalidIf})===visible.text,"Changed projection");
      }
      if(i===2)ensure(action.uses.some(u=>consultations.includes(u.ref) && u.use==="adopt" && u.reason.trim()),
        "No autonomous retrieval");
      summaries.push({phase:name,action:action.action,used:action.uses.length});
    }
    calls++;elapsed+=res.elapsed;tokens+=r.usage.input+r.usage.output;
  }
}
ensure(calls===out.spent.calls && tokens===out.spent.tokens && tools===out.spent.tools &&
  elapsed===out.spent.elapsedMs && calls<=plan.budget.calls && tokens<=plan.budget.tokens,"Usage mismatch");
const deployment=readFileSync(join(root,"../../../native/release/.deployed-git-sha"),"utf8").trim();
ensure(deployment==="cbecd7d9134b5a30053acfb16f1c6aa215db4ea9","Wrong host version");
store(join(root,"admission-1-check.json"),{row:"P3.7-01",input:sha(join(root,"admission-1-result.json")),
  calls,tokens,tools,elapsed,summaries,deployment,confirmedPrivateRevisions:1,automaticRecall:true,
  independent:false,actionChanged:false,exposure:false,fullDays:0,priorFailures:out.recovered.length});
console.log("Verified admission",calls,tokens,tools,summaries);
