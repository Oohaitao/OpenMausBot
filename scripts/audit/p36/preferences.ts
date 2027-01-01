import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {effectiveStyle} from "../../../shared/agency.ts";
import {verifyJudgment} from "../../../server/agency/judgment-request.ts";
import {ensure,hash,prepare,privateFolder,replayRules,root,setup,sha,store,type Setup} from "./site.ts";

// Independent page contract. Do not derive expected text from the server's style map.
const expected={
  aggressive:"Favor small probes on clear catalysts, favorable net odds and defined stops. Add on strength. No ritual waits for one more bar. State measurable reasons to pass.",
  balanced:"Balance catalyst, payoff and exposure. Trim fading signals.",
  steady:"Protect cash. Size small on independent confirmation.",
} as const;
type Style=keyof typeof expected;
const values:(Style|undefined|null)[]=["steady","balanced","aggressive",null,undefined];

function verify(s:Setup,r:ReturnType<typeof prepare>,style:Style,replay:boolean){
  const {body}=r;
  const {raw,identity}=s.site;
  ensure(body.model===raw.model.model && !body.stream && !("reasoning_effort" in body) &&
    !("reasoning" in body) && !raw.model.effort && !raw.model.variant,"Unexpected route or effort");
  const system=body.messages[0].content;
  ensure(body.messages.filter((m:{role:string})=>m.role==="system").length===1 &&
    system.includes(identity.soul) && system.split("\n").filter((t:string)=>t.startsWith("Style: ")).join("")==="Style: "+expected[style],
    "Guide mismatch");
  for(const [tag,text] of Object.entries(expected)){
    ensure(JSON.stringify(body.messages).split(text).length === (tag===style?2:1),"Stale or repeated style");
  }
  const packet=JSON.parse(body.messages[1].content);
  ensure(packet.identity.botId===s.frame.profile.agent && packet.identity.version===identity.version &&
    packet.goal===s.frame.profile.goal && packet.limits===s.frame.profile.constraints &&
    packet.liveMode.enabled===false && packet.liveMode.authority==="none" &&
    same(packet.tradeList,raw.tradeList) && same(packet.scope.products,raw.tradeList) &&
    packet.observedAt===s.frame.market.asOf && same(packet.market,s.frame.market),"Projection mismatch");
  for(const [k,v] of Object.entries(s.frame.risk)){
    const shown=packet.capital.limits[k];
    ensure((k==="max_leverage"||k==="min_leverage")?v===shown:typeof shown==="string" && shown.endsWith("%") &&
      Math.abs(Number(shown.slice(0,-1)) - Number(v)*100)<1e-12,"Unit mismatch");
  }
  ensure(Object.keys(packet.capital.limits).length===7 && body.tools.every((t:{type:string})=>t.type==="function") &&
    same(body.tools.map((t:{function:{name:string}})=>t.function.name),replay?["read_minutes"]:
      ["evidence","discover","fields","study","measure","program"]),"Capability leakage");
  ensure(!/\b(account_id|execution_account_id|wallet|receipt|ingested_at|snapshot_id|apiKey|requestId)\b/.test(
    JSON.stringify(packet)),"Unexpected live data");
}

function mustReject(fn:()=>unknown){
  try{fn();}catch{return;}
  throw Error("Missing dispatch guard");
}

export function matrix(){
  const s=setup(0,60);
  const dir=privateFolder("preferences");
  const results=[],probes=[];
  for(const explicit of values)for(const fallback of values){
    const style=explicit??fallback??"aggressive";
    ensure(effectiveStyle(explicit,fallback)===style,"Page resolution mismatch");
    for(const replay of [false,true]){
      const o={guide:replay?replayRules:undefined,projection:{explicit,fallback}};
      const a=prepare(s,o),b=prepare(s,{...o,continuation:a.messages});
      for(const r of [a,b])verify(s,r,style,replay);
      ensure(b.messages.length===4 && b.messages[2].role==="assistant","Continuation was lost");
      const index=results.length;
      const path=join(dir,"projection-"+index+".json");
      store(path,[a.body,b.body]);
      results.push({explicit:explicit===undefined?"absent":explicit,fallback:fallback===undefined?"absent":fallback,
        style,entry:replay?"replay":"ordinary",initial:hash(a.body),continued:hash(b.body),archive:sha(path)});
      for(const x of [a,b]){
        const copy=structuredClone(x.input);
        copy.messages[0].content=copy.messages[0].content.replace("Style: "+expected[style],"");
        mustReject(()=>verifyJudgment(copy,x.binding));
        mustReject(()=>verifyJudgment({...x.input,tools:[]},x.binding));
        mustReject(()=>verifyJudgment({...x.input,model:"different"},x.binding));
        mustReject(()=>verifyJudgment({...x.input,reasoningEffort:"high"},x.binding));
      }
    }
  }
  for(const replay of [false,true])for(const initial of values.slice(0,3))for(const changed of values.slice(0,3)){
    if(initial===changed)continue;
    const guide=replay?replayRules:undefined;
    const old=prepare(s,{guide,projection:{explicit:undefined,fallback:initial}});
    const projection={explicit:undefined,fallback:changed};
    const fresh=prepare(s,{guide,projection,continuation:old.messages});
    ensure(fresh.messages.length===2,"Stale session retained");
    verify(s,fresh,changed!,replay);
    mustReject(()=>prepare(s,{guide,projection,previous:old.messages}));
    probes.push({replay,initial,changed,old:hash(old.body),fresh:hash(fresh.body)});
  }
  const last=setup(0,60);
  ensure(same(s.frame,last.frame) && same(s.site.route,last.site.route),"Business or route drift");
  const record={row:"P3.6-03",route:s.site.route,profile:hash(s.frame.profile),policyVersion:s.frame.version,
    inputs:hash(s.frame.market),cases:results.length,requests:results.length*2,swaps:probes.length,
    refused:results.length*8+probes.length,results,probes};
  store(join(root,"preference-matrix.json"),record);
  console.log("Verified projections",record.cases,record.requests,record.swaps,record.refused,hash(record));
}
if(import.meta.main)matrix();
