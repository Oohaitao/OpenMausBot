import {expect,it} from "vitest";
import {effectiveStyle,styles} from "../../shared/agency.ts";
import {defaultsSchema,profileSchema} from "./ledger.ts";
import {judgmentGuide,judgmentRequest,verifyJudgment} from "./judgment-request.ts";
import {styleGuide} from "./reasoning.ts";
import {professionalBody} from "../drivers/openai-professional.ts";
import type {Turn} from "./review-evidence.ts";

const base={goal:"Review the mandate",constraints:"Observe",agent:"chief",timezone:"UTC",memory:false};
const identity={botId:base.agent,version:"v1",soul:"Keep the original scope."};
const pick={instanceId:"test",model:"gpt-6.3-astra",effort:"high" as const};
const tools=[{name:"read",description:"Read visible evidence.",parameters:{type:"object"}}];
const data={domain:"investment",identity:{botId:base.agent,version:"v1"},goal:base.goal,limits:base.constraints,
  scope:{products:["BTC"]},tradeList:["BTC"],available:[],shown:{},results:[],now:100};
const check={profile:base,identity,selection:pick,tools,scope:data.scope,tradeList:data.tradeList};
const first=(guide:string):Turn[]=>[{role:"system",content:guide},{role:"user",content:JSON.stringify(data)}];

it("uses the page's explicit, default and final aggressive precedence at the driver boundary",()=>{
  for(const explicit of [...styles,null,undefined])for(const fallback of [...styles,null,undefined]){
    const profile=profileSchema.parse({...base,style:explicit});
    const saved=defaultsSchema.parse({agent:base.agent,style:fallback,model:pick});
    const expected=explicit??fallback??"aggressive";
    expect(effectiveStyle(profile.style,saved.style)).toBe(expected);
    const guide=judgmentGuide(profile,saved,identity);
    const request=judgmentRequest(pick,tools,first(guide));
    verifyJudgment(request,{...check,profile,saved});
    const body=professionalBody(request,{reasoning_effort:"high"});
    expect(body.messages[0].content).toContain("Style: "+styleGuide[expected]);
    expect(body.messages[0].content.match(/\nStyle: /g)).toHaveLength(1);
    for(const style of styles)if(style!==expected)expect(body.messages[0].content).not.toContain(styleGuide[style]);
    expect(body).toMatchObject({model:pick.model,reasoning_effort:"high",tools:[{function:tools[0]}]});
  }
});

it("refuses a stale guide, transcript, route, tools or identity before dispatch",()=>{
  const saved={agent:"chief",style:"balanced" as const};
  const guide=judgmentGuide(base,saved,identity);
  const begun=first(guide);
  const next:Turn[]=[...begun,{role:"assistant",content:"Review."},{role:"user",content:'{"delta":true,"now":101}'}];
  const request=judgmentRequest(pick,tools,next);
  verifyJudgment(request,{...check,saved});
  expect(()=>verifyJudgment(request,{...check,saved:{...saved,style:"steady"}})).toThrow();
  for(const header of [guide.replace("Style: "+styleGuide.balanced,""),guide+"\nStyle: "+styleGuide.steady,
    guide.replace(identity.soul,"wrong")]){
    expect(()=>verifyJudgment(judgmentRequest(pick,tools,first(header)),{...check,saved})).toThrow();
  }
  for(const changed of [{identity:{}},{limits:"unsafe"},{goal:"altered"},{tradeList:[]},{scope:{products:[]}}]){
    const messages:Turn[]=[...next.slice(0,-1),{role:"user",content:JSON.stringify({delta:true,...changed})}];
    expect(()=>verifyJudgment(judgmentRequest(pick,tools,messages),{...check,saved})).toThrow();
  }
  for(const changed of [{tools:[]},{model:"other"},{reasoningEffort:undefined},{actionStep:false}]){
    expect(()=>verifyJudgment({...request,...changed},{...check,saved})).toThrow();
  }
  for(const extra of [{role:"system",content:guide},{role:"assistant",content:"Style: "+styleGuide.steady}] as Turn[]){
    expect(()=>verifyJudgment(judgmentRequest(pick,tools,[...begun,extra,next.at(-1)!]),{...check,saved})).toThrow();
  }
});
