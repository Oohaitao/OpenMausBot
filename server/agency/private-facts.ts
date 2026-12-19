import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { createSharedMemory } from "../shared-memory.ts";

const execute = promisify(execFile);

// The local GBrain owner can expire a private fact. Remote writer clients
// can recall it but their forget verb only sees shared facts.
export async function expirePrivateFact(
  client: ReturnType<typeof createSharedMemory>,
  input: {id:string;requestId:string;reason:string},
) {
  const container=process.env.OPENMAUSBOT_GBRAIN_CONTAINER;
  if(!container)return client.forget(input);
  try {
    const {stdout}=await execute("docker",["exec",container,"gbrain","forget",input.id,
      "--source","default","--request-id",input.requestId,"--json","--reason",input.reason],{timeout:30_000});
    const result=JSON.parse(stdout);
    if(result.state==="committed" && result.expired===true && String(result.id)===input.id &&
        result.request_id===input.requestId && !result.already_absent)
      return {source:"default",id:input.id,state:"committed",expired:true,requestId:input.requestId,
        revision:result.revision,confirmation:"LOCAL_FORGET_COMMITTED"};
  } catch {
    // The process error can contain caller-provided material. Keep the request for reconciliation.
  }
  throw new Error("本地记忆撤回尚未核实，已暂停引用，请核对后续做");
}
