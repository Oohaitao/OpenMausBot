import {createHash} from "node:crypto";
import type {Mandate,ResearchSkill} from "../../shared/agency.ts";
import {current} from "./ledger.ts";
import {availableMethod,paperWork} from "./records.ts";
import {evidenceReader} from "./evidence-domain.ts";

export type ResearchScope={owner?:number|string;domain:string;pool?:string;agent:string;memory:boolean;replay?:string};
export type Origin=ResearchScope & {available:boolean;complete:boolean;root:string;at:number;verified:boolean};
export function canUseSkills(memory:boolean,work:{trigger?:string;revisit?:unknown;scenario?:unknown}){
  return !!memory && !work.revisit && !work.scenario && work.trigger!=="paper";
}
export function eligibleSource(target:ResearchScope,source:Origin|undefined,cutoff:number){
  return !!source && target.memory && !!target.owner && !!target.agent && target.domain==="investment" && !!target.pool &&
    source.owner===target.owner && source.domain===target.domain && source.agent===target.agent &&
    source.pool===target.pool && source.available && source.complete && source.verified &&
    (target.replay?source.replay===target.replay && source.root==="reconstructed":!source.replay && source.root==="live") &&
    Number.isSafeInteger(source.at) && source.at>0 && source.at<=cutoff;
}

export function registeredSkills(m:Mandate,books:Mandate[]){
  const p=current(m).profile;
  const target={owner:m.owner,domain:m.domain,pool:p.market?.pool,agent:p.agent,memory:p.memory};
  const now=Date.now();
  return books.flatMap(a=>{
    if(!a.skills?.length || a.owner!==m.owner || a.domain!==m.domain || current(a).profile.market?.pool!==target.pool)
      return [];
    const domain=evidenceReader(a);
    return a.skills.flatMap(skill=>{
      const rows=a.work.filter(w=>w.id===skill.work);
      if(rows.length!==1)return [];
      const w=rows[0],profile=a.revisions.find(r=>r.version===w.revision)?.profile;
      const parent=a.work.find(j=>j.id===w.parent);
      if(!profile || !parent || parent.revision!==w.revision || parent.once || parent.revisit ||
          parent.scenario || paperWork(a,parent.id) || w.once || w.revisit || w.scenario ||
          !w.artifact || !w.snapshot || skill.sample!==w.artifact ||
          (skill.code && (w.stage!=="program" || w.inputs?.code!==skill.code)))return [];
      const view=a.views.find(v=>v.work===parent.id);
      const active=parent.state==="running" || parent.state==="waiting";
      const root=domain({work:w.id,uses:[]});
      const source={owner:a.owner,domain:a.domain,pool:profile.market?.pool,agent:profile.agent,memory:profile.memory,
        root,at:skill.at,available:active || parent.state==="done" && availableMethod(a,w),
        complete:w.state==="done",verified:(!view || domain(view)==="live") && w.inputs?.sourceMode!=="later"};
      return eligibleSource(target,source,now)?[{skill,owner:a}]:[];
    });
  });
}

function selectable(enabled:boolean,skills:ResearchSkill[]){
  if(!enabled)return [];
  const candidates=skills.filter(s=>s.status==="available");
  return candidates.filter(s=>candidates.filter(x=>x.name===s.name && x.version===s.version).length===1 &&
    (!s.code || createHash("sha256").update(s.code).digest("hex")===s.source));
}
export function skillDirectory(enabled:boolean,skills:ResearchSkill[]){
  return selectable(enabled,skills).map(s=>({
    name:s.name,version:s.version,question:s.question,applies:s.params?.applies,invalidIf:s.params?.invalidIf,
    method:s.params?.method,source:s.work,origin:s.params?.origin,executable:!!s.code,inputs:s.inputs,signature:s.signature,format:s.format,
  }));
}
export function resolveSkill(enabled:boolean,skills:ResearchSkill[],name:string,version:string){
  const prior=selectable(enabled,skills).find(s=>s.name===name && s.version===version);
  if(!prior?.code)throw new Error("技能版本或研究来源不可用，请核对后再试。");
  return prior;
}
