/** Replay-local registration. Tool choice, schema, resolution, inputs, and arithmetic use the ordinary path. */
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,repo,root,type Setup} from "./site.ts";
import {judgmentTools} from "../../../server/agency/packet.ts";
import {toolJob} from "../../../server/agency/reasoning.ts";
import {pairedDefinition,pairedFields,runPairedProgram} from "../../../server/agency/paired-research.ts";
import {programResultMatches} from "../../../server/agency/program-evidence.ts";
import {canUseSkills,eligibleSource,skillDirectory,resolveSkill,type Origin,type ResearchScope} from "../../../server/agency/research-scope.ts";
import type {Observation,ResearchSkill} from "../../../shared/agency.ts";

export function closedData(s:Setup){
  const data=JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",[join(root,"research_data.py")],{
    cwd:repo,env:{...process.env,PYTHONDONTWRITEBYTECODE:"1",PYTHONPATH:"quant"},timeout:30000,
    stdio:["pipe","pipe","pipe"],input:JSON.stringify({index:s.index,n:s.n}),encoding:"utf8"})) as {
      observation:Observation;scope:ResearchScope;version:string};
  const {observation:obs,scope}=data;
  ensure(data.version===s.frame.version && scope.agent===s.site.identity.botId && scope.pool===obs.scope.pool &&
    scope.memory && scope.replay && obs.as_of===s.frame.market.asOf && obs.instruments[0].data.bars?.length===s.n &&
    obs.instruments[0].data.bars.at(-1)?.c===Number(s.frame.market.last.close) &&
    obs.instruments[0].data.bars[0].t===s.frame.market.start && same(obs.scope.products,s.site.saved.tradeList),"Bad paired data");
  return data;
}
export type Data=ReturnType<typeof closedData>;
export type Call={name:string;arguments:string;id:string};
export const tools=judgmentTools({skills:true,canReadMemory:false,news:false,cli:false,collaborators:false,remember:false})
  .filter(x=>x.name==="program" || x.name==="skill");
const english=(text:string)=>/[a-zA-Z]/.test(text) && !/[\u3400-\u9fff]/.test(text);
export function library(){
  const entries:{scope:Origin;skill:ResearchSkill}[]=[];
  const receipts=new Map<string,{input:string;out:ReturnType<typeof runPairedProgram>}>();
  function visible(d:Data){
    return entries.filter(x=>eligibleSource(d.scope,x.scope,d.observation.as_of*1000)).map(x=>x.skill);
  }
  function menu(d:Data){
    return skillDirectory(canUseSkills(d.scope.memory,{}),visible(d));
  }
  function run(d:Data,call:Call,ref:string,allowNew:boolean){
    const {observation:obs,scope}=d;
    const raw=JSON.parse(call.arguments);
    const job=toolJob(call);
    ensure(job.kind==="program" || job.kind==="skill","Unexpected tool");
    ensure(Object.keys(raw).every(k=>Object.hasOwn(job,k)) && !job.source && !job.sourceMode &&
      (!job.product || job.product===obs.scope.products[0]) && english(job.question),"Invalid source");
    const input=hash([obs.id,scope,call]);
    const existing=receipts.get(ref);
    if(existing){
      ensure(existing.input===input,"Conflicting receipt");
      return existing.out;
    }
    const prior=job.kind==="skill"?resolveSkill(canUseSkills(scope.memory,{}),visible(d),job.name,job.version):undefined;
    const save=job.kind==="program"?job.saveAs:undefined;
    if(job.kind==="skill")ensure(!job.refs.length && !!prior,"Foreign skill references");
    else ensure(allowNew && !job.fromMethod && job.code && save && english(save.applies) &&
      [save.name,save.version].every(x=>/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(x)) &&
      !entries.some(x=>x.skill.name===save.name),"Invalid or duplicate method");
    const code=job.kind==="program"?job.code:prior?.code;
    const inputs=save?.inputs??prior?.inputs;
    ensure(code && inputs && inputs.minimumBars>=1 && inputs.minimumBars<=60 && same(inputs.requiredFields.toSorted(),
      pairedFields.toSorted()),"Invalid method input");
    const spec=pairedDefinition(code);
    ensure(spec.horizon<60 && [...spec.long,...spec.short].every(test=>test.lag+test.bars*(test.feature==="volumeRatio"?2:1)<=60),
      "Insufficient warmup for method");
    const result=runPairedProgram(obs,{code,inputs,product:job.product,question:job.question,expected:prior?.signature});
    ensure(programResultMatches(result) && result.code_hash===hash(code) && result.input===obs.id && !result.orders_sent &&
      !result.orders_authorized && result.as_of===obs.as_of && !result.nonfinite_values,"Unverified program");
    const outputFields=Object.keys(result.result).sort();
    if(prior){
      ensure(result.code_hash===prior.source && prior.runtime===hash(result.runtime) && prior.dependsOn===result.version &&
        same(prior.outputFields,outputFields) && same(prior.signature,result.signature),"Skill result drift");
      prior.usage++;
    }else if(save){
      const at=obs.as_of*1000;
      const skill:ResearchSkill={name:save.name,version:save.version,question:job.question,work:ref,source:result.code_hash,
        status:"available",at,usage:0,params:{applies:save.applies},outputFields,runtime:hash(result.runtime),
        code,inputs,signature:result.signature,sample:hash(result),dependsOn:result.version};
      entries.push({skill,scope:{...scope,root:"reconstructed",at,verified:true,complete:true,available:true}});
      ensure(menu(d).some(x=>x.executable && x.source===ref),"Not executable");
    }
    receipts.set(ref,{input,out:result});
    return result;
  }
  function isolation(d:Data){
    const count=menu(d).length;
    ensure(count>0,"No methods to test");
    const blocked=[{domain:"life"},{agent:"market-scout"},{memory:false},{pool:"sim-nautilus-account-1"},
      {owner:undefined},{pool:undefined},{replay:undefined},{replay:"other"}];
    for(const p of blocked){
      const other={...d,scope:{...d.scope,...p}};
      ensure(!menu(other).length && !visible(other).length,"Leaked method");
      for(const {skill} of entries){
        let denied=false;
        try{resolveSkill(true,visible(other),skill.name,skill.version);}catch{denied=true;}
        ensure(denied,"Cross-scope invocation");
      }
    }
    return {blockedContexts:blocked.length,callsDenied:blocked.length*entries.length,visible:count};
  }
  return {menu,run,entries,isolation};
}
export type Library=ReturnType<typeof library>;
