import { isCliEngine } from "../../shared/agent-cli-config.ts";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { investmentDestination, type Mandate, type Work } from "../../shared/agency.ts";
import { componentChecks, type ComponentCheck, type RepairChange } from "../../shared/telegram.ts";
import type { Host } from "./host.ts";
import { current, type Ledger } from "./ledger.ts";

export const isComponent=(source:string):source is ComponentCheck=>componentChecks.some(key=>key===source);
const native="openmausbot.service";
export const componentServices:Record<ComponentCheck,readonly string[]>={
  inference:[native], cli:[native], memory:[native,"gbrain"], python:["openmausbot-quant-api.service"],
  telegram:[native], web:[native], workflow:[native,"openmausbot-quant-api.service"],
};

// Home 的 GBrain 是独立容器，实际二进制由宿主挂载，镜像标签和宿主提交都不是运行版本。
export async function gbrainRelease(baseline:boolean) {
  const location="/app/gbrain";
  const {stdout}=await promisify(execFile)("docker",["top","gbrain","-eo","pid,comm"],{timeout:5000})
    .catch((e:unknown)=>{if(!baseline)throw e;return {stdout:""};});
  const pid=Number(stdout.match(/^\s*(\d+)\s+gbrain\s*$/m)?.[1]??0);
  if(!pid && !baseline)throw new Error("未找到 GBrain 进程");
  const hash=createHash("sha256");
  for await(const chunk of createReadStream(pid?"/proc/"+pid+"/exe":location+"/cpu/gbrain"))hash.update(chunk);
  return {pid,location,version:hash.digest("hex")};
}

async function webCheck() {
  const origin="http://127.0.0.1:"+Number(process.env.OMB_PORT||process.env.OGB_PORT||8799);
  const get=(path:string)=>fetch(origin+path,{redirect:"error",signal:AbortSignal.timeout(5000)});
  const page=await get("/trade");
  const entry=page.ok && (await page.text()).match(/<script[^>]+src="(\/assets\/[\w.-]+\.js)"/)?.[1];
  const asset=entry?await get(entry):undefined;
  const ok=!!asset?.ok && !!asset.headers.get("content-type")?.includes("javascript") && (await asset.text()).length>0;
  return {ok,summary:ok?"交易页和脚本入口可读取":"交易页或入口脚本未恢复",reading:{status:page.status,entry,script:asset?.status}};
}

export async function checkComponent(host:Host,m:Mandate,w:Work,c:RepairChange,ledger:Ledger,source:ComponentCheck) {
  const parent=m.work.find(row=>row.id===w.parent);
  const profile=current(m).profile;
  const since=c.task!.submitted;
  const absent={ok:false,summary:"原业务回查入口未连接",reading:{source}};
  if(!parent)return absent;
  switch(source) {
    case "web": return webCheck();
    case "python": {
      const reading=await host.tool<{ok:boolean;version?:string}>(m.owner!,"program-check");
      const ok=reading.ok===true && !!reading.version;
      return {ok,reading,summary:ok?"隔离 Python 已完成 qtmath 计算 · "+reading.version:"Python 隔离运行未恢复"};
    }
    case "memory": return host.checkMemory?.(m)??absent;
    case "telegram": return host.repairHost?.()?.checkDelivery?.(since,investmentDestination(host.channels(),profile.agent,parent.replyTo??profile.delivery))??absent;
    case "inference": return host.checkExecution?.(profile.agent,source,since,parent.override)??absent;
    case "cli": {
      const job=m.work.findLast(a=>a.parent===parent.id && a.stage==="cli" && c.refs.includes(a.id));
      const engine=job?.native?.engine??job?.inputs?.engine??c.check.field;
      if(!isCliEngine(engine))return {...absent,summary:"未能核实原 CLI 引擎"};
      const level=job?.inputs?.difficulty;
      return host.checkExecution?.(profile.agent,source,since,job?.native?.selection,engine,
        level==="medium" || level==="complex"?level:"normal")??absent;
    }
    case "workflow": {
      const saved=ledger.persisted(m.id);
      const original=saved.work.find(x=>x.id===parent.id && x.revision===current(saved).version);
      const intact=original?.snapshot?!!ledger.read<{id:string}>(original.snapshot).id:true;
      if(c.service==="openmausbot-quant-api.service"){
        const failure=m.receipts.findLast(r=>r.work===parent.id && r.status==="service_error" && c.refs.includes(r.id));
        const call=m.receipts.find(r=>r.id===failure?.ref && r.kind==="tool" && r.work===parent.id);
        if(call?.input && (call.action==="snapshot" || call.action==="risk")) {
          const input=ledger.read<{snapshot?:string}>(call.input);
          const body=input.snapshot?{...input,snapshot:ledger.read(input.snapshot)}:input;
          const result=await host.tool<{id?:string;status?:string;snapshot_id?:string}>(m.owner!,call.action,body);
          const ok=call.action==="snapshot"?!!result.id:!!result.status && !!result.snapshot_id;
          return {ok,summary:call.action+(ok?" 已取得原接口读数":" 未取得有效结果"),reading:{call:call.id,status:result.status,id:result.id??result.snapshot_id}};
        }
        const catalog=await host.tool<{pools:{id:string}[]}>(m.owner!,"catalog");
        const ok=catalog.pools.some(p=>p.id===profile.market?.pool);
        return {ok,summary:ok?"目录已能读取原资金池":"目录尚未恢复",reading:{pool:profile.market?.pool,ok}};
      }
      const ok=!!original && original.state==="waiting" && original.dependency===w.id && intact &&
        (!original.question || saved.questions.some(q=>q.id===original.question && !q.disposition));
      return {ok,summary:ok?"原问题、依赖和原件已从账本核实，可继续处理":"原工作暂不具备接续条件",
        reading:{work:original?.id,question:original?.question,dependency:original?.dependency,intact}};
    }
  }
}
