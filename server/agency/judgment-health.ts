import {currentMarketWatch} from "./monitor-policy.ts";
import {createHash} from "node:crypto";
import {uncertainInference,isReserveReview,judgmentText,type Mandate,type Work,type Receipt,type JudgmentHealth} from "../../shared/agency.ts";
import type {ModelSelection} from "../../shared/wire.ts";

type Evidence=Pick<Mandate,"work"|"views"|"receipts"|"topics">;
type Event=Omit<Receipt,"id"|"at">;
const isLead=(r:Receipt)=>r.kind==="model" && r.source!=="cli" &&
  !["intake","triage","scout","delegate","repair"].includes(r.trigger??"");
export {uncertainInference};

// Clock-only changes do not fix a provider request. Do not persist the body here.
export function requestSignature<T extends {messages:readonly {role:string;content:string}[]}>(selection:ModelSelection,request:T){
  const messages=request.messages.map(m=>{
    if(m.role!=="user")return m;
    try{
      const value=JSON.parse(m.content);
      delete value.now;
      return {...m,content:JSON.stringify(value)};
    }catch{return m;}
  });
  return createHash("sha256").update(JSON.stringify([selection,{...request,messages}])).digest("hex");
}

export function requestBarrier(rows:Receipt[],w:Work,signature?:string,contract?:string){
  let rejected=0;
  const failed=new Set(rows.filter(r=>r.kind==="event" && ["correcting","blocked","queued"].includes(r.status)).map(r=>r.ref));
  for(const r of rows){
    if(!isLead(r))continue;
    if((r.work===w.id || signature && signature===r.signature) && uncertainInference(r.status))return "unknown";
    if(contract && contract===r.requestContract){
      if(r.status==="professional_provider_http_400")rejected++;
      else if(r.status==="received")rejected=0;
    }
    if(!signature || signature!==r.signature)continue;
    if(r.status==="professional_provider_http_400")return "rejected";
    if(r.work===w.id && r.status==="received" && failed.has(r.id))return "invalid";
  }
  if(rejected>=2)return "rejected";
}

export function judgmentAvailable(tracking:string,j?:JudgmentHealth){
  return tracking==="持续巡查中" && j?.accepted!=null && (j.state==="current" || j.state==="waiting");
}

function project(input:Evidence,version:number,now:number){
  const work=input.work.filter(w=>w.revision===version && !w.parent && !w.stage && !w.revisit && !w.once && !w.scenario &&
    w.trigger!=="paper" && !isReserveReview(w) && w.state!=="cancelled");
  const models=new Map<string,Receipt>(),last=new Map<string,Receipt>(),invalid=new Set<string>(),merged=new Set<string>();
  for(const r of input.receipts){
    if(isLead(r))models.set(r.work,r);
    if(r.kind!=="event")continue;
    if(r.status==="reused" && r.ref)merged.add(r.work);
    if(r.judgment)last.set(r.work,r);
    if(r.ref && ["correcting","blocked","queued"].includes(r.status))invalid.add(r.ref);
  }
  const views=new Map(input.views.filter(v=>v.revision===version && !v.withdrawn && !v.scenario).map(v=>[v.work,v]));
  const blocked:JudgmentHealth[]=[],events:Event[]=[];
  let accepted:number|undefined,waiting=false;
  for(const w of work){
    const previous=last.get(w.id),model=models.get(w.id),view=views.get(w.id);
    if(view && w.state==="done"){
      accepted=Math.max(accepted??0,view.at);
      if(previous?.status==="judgment_blocked"){
        events.push({work:w.id,kind:"event",status:"judgment_recovered",action:"原问题已形成有效判断",ref:view.id,
          judgment:{work:w.id,state:"current",inference:"accepted",accepted:view.at}});
      }
      continue;
    }
    if(w.state==="done" && merged.has(w.id) || w.state==="waiting" && !currentMarketWatch(input.topics,w))continue;
    const due=Math.min(w.wake?.kind==="time"?w.wake.at??Infinity:Infinity,w.wake?.deadline??Infinity);
    const inference:JudgmentHealth["inference"]=!model?"idle":
      model.status==="received"?invalid.has(model.id)?"invalid":"received":
      model.status==="requested" && w.state==="running"?"requested":
      uncertainInference(model.status)?"unknown":model.status==="professional_provider_http_400"?"rejected":"failed";
    if(due<=now || w.wakeCause || w.state==="blocked" || w.state==="unknown" || previous?.status==="judgment_blocked" ||
        ["invalid","unknown","rejected","failed"].includes(inference)){
      const j:JudgmentHealth={state:"blocked",inference,work:w.id,due:due<=now?due:undefined};
      blocked.push(j);
      if(previous?.status!=="judgment_blocked" || previous.judgment?.inference!==inference){
        events.push({work:w.id,kind:"event",status:"judgment_blocked",action:judgmentText(j),ref:model?.id??w.original,judgment:j});
      }
    }else if(w.state==="waiting" && w.wake && !w.dependencies?.length && !w.dependency)waiting=true;
  }
  const status:JudgmentHealth=blocked.length?{...blocked[0],accepted}:
    {state:waiting?"waiting":accepted?"current":"pending",inference:accepted?"accepted":"idle",accepted};
  return {events,status};
}
export const judgmentHealth=(input:Evidence,version:number,now:number)=>project(input,version,now).status;
export const judgmentTransitions=(input:Evidence,version:number,now:number)=>project(input,version,now).events;
