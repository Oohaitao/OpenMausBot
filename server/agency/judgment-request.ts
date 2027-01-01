import {isDeepStrictEqual} from "node:util";
import {effectiveStyle, type InvestmentDefaults, type Profile} from "../../shared/agency.ts";
import type {ModelSelection} from "../../shared/wire.ts";
import {soulSystemPrompt, type standingIdentity} from "../bot-folder.ts";
import type {ProfessionalInferenceInput} from "../professional-task.ts";
import {assertModelAllowed} from "./model-policy.ts";
import {instructions,investmentGuide,styleGuide} from "./reasoning.ts";
import {packetSnapshot,type Turn} from "./review-evidence.ts";

type Identity=ReturnType<typeof standingIdentity>;
type Tools=ProfessionalInferenceInput["tools"];
type Binding={
  profile:Pick<Profile,"agent"|"style"|"goal"|"constraints">;
  saved?:InvestmentDefaults;
  identity?:Identity;
  selection:ModelSelection;
  tools:Tools;
  scope:unknown;
  tradeList:unknown;
  replayGuide?:string;
};

export function judgmentSelection(agent:{id:string;model?:ModelSelection},saved?:InvestmentDefaults,override?:ModelSelection){
  return override ?? (saved?.agent===agent.id?saved.model:undefined) ?? agent.model;
}

export function judgmentGuide(profile:Binding["profile"],saved?:InvestmentDefaults,identity?:Identity,replayGuide?:string){
  const style=effectiveStyle(profile.style,saved?.style);
  return (replayGuide??instructions+investmentGuide)+"\nStyle: "+styleGuide[style]+soulSystemPrompt(identity?.soul??"");
}

export function judgmentRequest(selection:ModelSelection,tools:Tools,turns:Turn[],outputReserveTokens=6000):ProfessionalInferenceInput{
  assertModelAllowed(selection.model);
  return {model:selection.model,actionStep:true,responseSchema:{},outputReserveTokens,tools,
    outputTokenParameter:"max_completion_tokens",reasoningEffort:selection.effort??selection.variant,
    messages:turns as ProfessionalInferenceInput["messages"]};
}

// Check both the original envelope and all deltas. A later patch cannot unsend a stale instruction.
export function verifyJudgment(request:ProfessionalInferenceInput,binding:Binding){
  const {profile,saved,identity,selection,scope,tradeList,tools,replayGuide}=binding;
  const expected=judgmentGuide(profile,saved,identity,replayGuide);
  const turns=request.messages as Turn[];
  const reject=()=>{throw new Error("投资判断请求与当前配置不一致，已停止发送。");};
  if(request.model!==selection.model || request.reasoningEffort!==(selection.effort??selection.variant) ||
      request.actionStep!==true || !isDeepStrictEqual(request.tools,tools) ||
      turns[0]?.role!=="system" || turns[0].content!==expected ||
      turns[1]?.role!=="user" || (expected.match(/^Style: /gm)??[]).length!==1 ||
      identity && identity.botId!==profile.agent || saved && saved.agent!==profile.agent)reject();
  const stable={domain:"investment",goal:profile.goal,limits:profile.constraints,scope,tradeList,
    identity:identity && {botId:identity.botId,version:identity.version}};
  const normalized=JSON.parse(JSON.stringify(stable)) as Record<string,unknown>;
  for(const [i,turn] of turns.entries()){
    if(!i)continue;
    if(turn.role==="system" || Object.values(styleGuide).some(s=>turn.content.includes("Style: "+s)))reject();
    if(turn.role!=="user")continue;
    const row=JSON.parse(turn.content);
    if(i===1 ? row.delta===true : row.delta!==true)reject();
    for(const key of Object.keys(stable)){
      if((i===1 || Object.hasOwn(row,key)) && !isDeepStrictEqual(row[key],normalized[key]) ||
        Array.isArray(row.clear) && row.clear.includes(key))reject();
    }
  }
  const snapshot=packetSnapshot(turns);
  if(!Object.keys(stable).every(k=>isDeepStrictEqual(snapshot[k],normalized[k])))reject();
}
