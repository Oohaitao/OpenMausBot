// Current-capability experiment only. Historical reproduction still uses the original mandate at T.
import {dirname,join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {standingIdentity,soulSystemPrompt} from "../../../server/bot-folder.ts";
import {auditSource} from "../../../server/agency/audit-source.ts";
import {ROLE_IDS} from "../../../server/agency/role-bindings.ts";
import {instructions,investmentGuide,styleGuide} from "../../../server/agency/reasoning.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {assertModelAllowed} from "../../../server/agency/model-policy.ts";
import {requireProof as check} from "../p3/native.ts";
import {sha} from "../p3/register.ts";
import {read} from "./partition.ts";
import {fixedGuide} from "./context.ts";

// Only the reviewed static terms. A later edit must be screened for outcome content before re-registration.
const reviewed="1afcfe8108f6504e32ae5415e6063d0ac02c5f21db9e95b989ff76a4e2c5349c";

export function freezeLead(){
  const file=process.env.OMB_L4_AUDIT_DB;
  check(file&&process.env.GBRAIN_INTERNAL_READ_ONLY==="true","read-only environment required");
  const base=dirname(dirname(file)),botId=ROLE_IDS.investChief;
  const saved=read(join(base,"mandate-settings.json"));
  const bot=read(join(base,"bots.json")).find((b:{id:string})=>b.id===botId);
  const v=auditSource(file).mandate.revisions.at(-1);
  check(v&&v.profile.agent===botId&&saved.agent===botId&&bot&&!bot.hidden&&!bot.movedTo&&!bot.soulDrift,
        "unverified lead");
  const {version,soul}=standingIdentity(bot),identity={botId,version};
  const selection=saved.model??bot.modelSelection;
  const provider=read(join(base,"config.json")).instances[selection.instanceId];
  assertModelAllowed(selection.model);
  check(bot.soulHash===version&&provider?.driver&&provider.config?.url,"unknown provider or identity");
  const route={model:String(selection.model),driver:String(provider.driver),
    effort:(selection.effort??selection.variant??null) as string|null,
    instance:sha(selection.instanceId),endpoint:sha(provider.config.url)};
  // The actual work packet takes style from this mandate revision, not the page's default for new work.
  const {goal:objective,style}=v.profile;
  const system=instructions+investmentGuide+(style?"\nStyle: "+styleGuide[style]:"")+soulSystemPrompt(soul);
  check(proofHash(objective)===reviewed&&sha(system)===fixedGuide,"unreviewed objective or standing instructions");
  const lock={agent:proofHash(identity),revision:v.version,objective:reviewed,guide:fixedGuide,route};
  return {lock,identity,objective,system};
}

type Lead=ReturnType<typeof freezeLead>;
export function verifyLead(lock:Lead["lock"]){
  const lead=freezeLead();
  check(same(lead.lock,lock),"changed current-capability registration");
  return lead;
}

export function conditions(lead:Lead,at:number){
  const {identity,objective,lock}=lead;
  check(Number.isSafeInteger(at)&&at>0&&proofHash(objective)===reviewed&&lock.objective===reviewed&&
        sha(lead.system)===fixedGuide&&proofHash(identity)===lock.agent&&identity.botId===ROLE_IDS.investChief,
        "invalid clock or input");
  return {mode:"current_capability",asOfUTC:at,identity:{botId:identity.botId,version:identity.version},objective};
}
