import {expect,it,vi} from "vitest";
import type {ProfessionalInferenceInput,ProfessionalInferenceResult} from "../professional-task.ts";
import {investmentRuntime} from "./runtime-host.ts";

const pick={instanceId:"gemini",model:"gemini-4-neon",variant:"medium"};
const input:ProfessionalInferenceInput={model:pick.model,actionStep:true,reasoningEffort:"medium",responseSchema:{},
  messages:[{role:"user",content:"Inspect the evidence."}],outputReserveTokens:512,outputTokenParameter:"max_tokens",
  tools:[{name:"fields",description:"Read fields",parameters:{type:"object"}}]};

function runtime(){
  const bot={id:"lead",modelSelection:pick};
  const infer=vi.fn<(request:ProfessionalInferenceInput)=>Promise<ProfessionalInferenceResult>>();
  const engine={instanceId:pick.instanceId,driverKind:"antigravityAgent",enabled:true,professionalExecutionMode:"native",
    professionalInference:infer,models:{options:[{id:pick.model},{id:"gemini-4-carbon"},{id:"image-gen"},
      {id:"blocked",orgBlocked:true},{id:"old",needsCliUpdate:"update"}]}};
  const state={state:"available",authenticated:true};
  const router={unavailable:vi.fn(()=>false)};
  const {host}=investmentRuntime({
    registry:{get:()=>engine,instances:()=>[engine,{...engine,instanceId:"chat-only",professionalInference:undefined}],
      lastSnapshot:()=>state},
    store:{bots:[bot],bot:()=>bot},executionRouterDeps:()=>router,held:()=>false,checkBudget:vi.fn(),bookUsage:vi.fn(),
  } as unknown as Parameters<typeof investmentRuntime>[0]);
  return {host,infer,engine,state,router};
}

it("offers professional native models for both an explicit lock and the lead default",()=>{
  const {host,engine,state,router}=runtime();
  expect(host.models()).toEqual([{instanceId:pick.instanceId,model:pick.model}]);
  expect(host.agents()[0].model).toEqual(pick);
  expect(host.canInfer!("lead",pick)).toBe(true);
  for(const model of ["gemini-4-carbon","image-gen","blocked","old","missing"])
    expect(host.canInfer!("lead",{...pick,model})).toBe(false);
  router.unavailable.mockReturnValueOnce(true);
  expect(host.canInfer!("lead",pick)).toBe(false);
  state.authenticated=false;
  expect(host.agents()[0].model).toBeUndefined();
  engine.enabled=false;
  expect(host.models()).toEqual([]);
});

it("passes native tools as data and returns only an offered request for host validation",async()=>{
  const {host,infer}=runtime();
  infer.mockResolvedValueOnce({text:JSON.stringify({operation:"fields",json:'{"name":"price"}'}),usage:{input:2,output:3}});
  const result=await host.infer("lead",pick,input);
  expect(result.toolCalls).toEqual([{id:expect.any(String),name:"fields",arguments:'{"name":"price"}'}]);
  expect(result.usage?.output).toBe(3);
  const request=infer.mock.calls[0][0];
  expect(request.reasoningEffort).toBe("medium");
  expect(request.messages[0].content).toContain("Read fields");
  expect(request.messages.slice(1)).toEqual(input.messages);
  expect(request.tools).toBeUndefined();
  expect(request.responseSchema).toMatchObject({type:"object",additionalProperties:false});
  for(const text of ['{"operation":"unlisted","json":"{}"}','{"operation":"fields","json":"bad"}','{}']){
    infer.mockResolvedValueOnce({text});
    expect(await host.infer("lead",pick,input)).toMatchObject({text:"",error:"professional_invalid_json"});
  }
});

it("unwraps native answers, keeps model checks, and leaves direct inference unchanged",async()=>{
  const {host,engine,infer}=runtime();
  const text=JSON.stringify({operation:"answer",json:'{"kind":"report"}'});
  infer.mockResolvedValueOnce({text});
  expect((await host.infer("lead",pick,{...input,tools:undefined})).text).toBe('{"kind":"report"}');
  infer.mockResolvedValueOnce({text,actualModel:"other"});
  expect((await host.infer("lead",pick,input)).error).toBe("professional_provider_model_mismatch");
  engine.driverKind="openai-compat";
  engine.professionalExecutionMode="direct";
  infer.mockResolvedValueOnce({text:"direct"});
  expect((await host.infer("lead",pick,input)).text).toBe("direct");
  expect(infer).toHaveBeenLastCalledWith(input);
});
