// Historical receipts and explicit, separately registered P3.5 studies only.
// The live mandate's current preference is neither a historical fact nor a fallback route.
import {statSync,readFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {recordedInvestment} from "../../../server/testing/investment-experience.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {instructions,investmentGuide} from "../../../server/agency/reasoning.ts";
import {requireProof as check} from "../p3/native.ts";
import {sha} from "../p3/register.ts";
import {type original,fixedGuide,lock} from "./context.ts";
import {horizon,path,read} from "./partition.ts";

export function proveRoute(actual:unknown){
  check(sha(readFileSync(path("partition.json")))==="5f12267b9d54800cea878237d06fc1232b55449699d71eb859603831fc8b5018"&&
    same(read(path("partition.json")).route,actual)&&same(actual,lock.route),"different registered route");
}

export function fixedRoute():ReturnType<typeof original>{
  const file=process.env.OMB_L4_AUDIT_DB;
  check(file&&process.env.GBRAIN_INTERNAL_READ_ONLY==="true","read-only evidence required");
  const base=dirname(dirname(file)),book=recordedInvestment(file),{bot,m}=book;
  const witness=m.receipts.findLast(r=>r.kind==="model"&&r.source==="api"&&r.input&&
    r.trigger!=="intake"&&r.at<horizon*1000&&r.agent===bot);
  const saved=read(join(base,"mandate-settings.json"));
  check(witness?.model&&!witness.recallSuppressed&&saved.agent===bot&&m.revisions.at(-1)?.profile.agent===bot,
        "missing original investment lead");
  const selected=witness.model;
  const messages=book.messages(witness),system=messages[0].content;
  const {identity}=JSON.parse(messages[1].content);
  const anchor=m.receipts.find(r=>r.kind==="model"&&r.work===m.views[395].work);
  check(anchor?.input&&!anchor.recallSuppressed&&same(JSON.parse(book.messages(anchor)[1].content).identity,identity)&&
    witness.identityVersion===identity.version&&identity.botId===bot&&identity.version&&
    sha(system)===fixedGuide&&system.startsWith(instructions+investmentGuide),"different identity or guide");
  const instance=sha(selected.instanceId);
  const driver=read(join(base,"config.json")).instances[selected.instanceId]?.driver;
  const release=lock.route.release;
  proveRoute(lock.route);
  const cli=join(base,"tools/antigravity-acp/linux-x64/versions",release,"antigravity");
  const route={agent:proofHash(identity),model:selected.model,driver,effort:selected.effort??selected.variant,
    instance,binary:sha(readFileSync(cli)),release};
  proveRoute(route);
  const token=join(base,"providers","antigravity",instance,"antigravity-acp/antigravity-oauth-token");
  check(statSync(token).isFile()&&statSync(token).size>0,"original provider unavailable");
  return {book,system,b:{cli,token,route,identity:{botId:bot,version:identity.version}}};
}
