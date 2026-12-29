import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { Catalog, Mandate, Observation, Work } from "../../shared/agency.ts";
import type { RepairChange } from "../../shared/telegram.ts";
import type { Host } from "./host.ts";
import { current, type Ledger } from "./ledger.ts";
import { capitalRecovery } from "./capital-recovery.ts";
import { checkComponent, gbrainRelease, isComponent } from "./component-recovery.ts";

export const repairServices = [
  "gbrain", "openmausbot.service", "openmausbot-quant-api.service", "openmausbot-quant-worker@market.service",
  "openmausbot-quant-worker@news.service", "openmausbot-quant-worker@factor.service", "openmausbot-quant-worker@signal.service",
] as const;
const systemctl = promisify(execFile);
const gitVersion = z.string().regex(/^[0-9a-f]{40}$/i);

// The API, news worker and remaining workers share an installation directory.
export function releaseMarker(name:Exclude<typeof repairServices[number],"gbrain">,source?:string) {
  if(source==="web"){
    if(name!=="openmausbot.service")throw new Error("Web 发布与服务不匹配");
    return ".deployed-web-git-sha";
  }
  if(name==="openmausbot-quant-api.service")return ".deployed-api-git-sha";
  if(name==="openmausbot-quant-worker@news.service")return ".deployed-news-git-sha";
  return ".deployed-git-sha";
}

export async function runningRelease(service:string,baseline=false,source?:string) {
  const name=z.enum(repairServices).parse(service);
  if(name==="gbrain")return gbrainRelease(baseline);
  const {stdout}=await systemctl("systemctl",["show",name,"-p","MainPID","-p","WorkingDirectory","-p","ActiveState"],{timeout:5000});
  const fields=Object.fromEntries(stdout.trim().split("\n").map(line=>line.split("=")));
  const pid=Number(fields.MainPID);
  if(!baseline && (fields.ActiveState!=="active" || !pid))throw new Error("原服务未运行");
  const location=await realpath(pid?"/proc/"+pid+"/cwd":fields.WorkingDirectory);
  if(location!==await realpath(fields.WorkingDirectory))throw new Error("服务运行目录与发布位置不一致");
  const marker=releaseMarker(name,source);
  const version=gitVersion.parse((await readFile(join(location,marker),"utf8")).trim());
  return {pid,location,version};
}

const report=z.object({
  change:z.string(), target:z.union([gitVersion,z.string().regex(/^[0-9a-f]{64}$/i)]), restored:z.boolean(),
  evidence:z.string().trim().min(1).max(900), remaining:z.string().max(500),
});

export function engineeringReport(text:string, id:string) {
  const parsed=report.safeParse(JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*/i,"").replace(/\s*\x60{3}$/,"")));
  if(!parsed.success || parsed.data.change!==id)throw new Error("缺少本项变更的原始交付");
  return parsed.data;
}

// 宿主自身重启时，当前对话可能来不及交回结果。只取这次变更部署前保存的目标，不据此认定恢复。
export const deploymentNote=(c:RepairChange)=>join(c.before!.location,".repair-"+c.id+".json");
export async function interruptedReport(c:RepairChange,live:{pid:number;location:string;version:string}){
  if(!c.before || live.pid===c.before.pid || live.location!==c.before.location)return;
  const saved=await readFile(deploymentNote(c),"utf8").catch(()=>undefined);
  if(!saved)return;
  const plan=report.pick({change:true,target:true,evidence:true,remaining:true}).safeParse(JSON.parse(saved));
  if(!plan.success || plan.data.change!==c.id || plan.data.target!==live.version)return;
  return plan.data;
}

// 只读回查原委托范围的事实。运行中的进程和研发答复不能代替业务恢复证据。
export async function readRecovery(host:Host,m:Mandate,w:Work,change:RepairChange,ledger:Ledger) {
  const scope=w.context??current(m).profile.market;
  const {source,product,field}=change.check;
  if(isComponent(source))return checkComponent(host,m,w,change,ledger,source);
  if(!scope || !m.owner)throw new Error("原委托缺少可核实的资金池");
  const since=Math.ceil(change.task!.submitted/1000);
  if(source==="capital"){
    const balance=await host.tool<Observation["portfolio"]>(m.owner,"balance",{pool:scope.pool});
    const original=w.snapshot?ledger.read<Observation>(w.snapshot):undefined;
    const check=capitalRecovery(original,balance,scope.pool,change.check,since,Math.floor(Date.now()/1000));
    const summary=check.complete?"资金池覆盖已核实":check.ok?"仅指定余额字段可读，全市场敞口仍未核实":
      "未能核实原资金缺口 · "+check.reason;
    return {ok:check.ok,reading:{balance,check},summary};
  }
  if(source==="catalog"){
    const directory=await host.tool<Catalog>(m.owner,"catalog");
    const pool=directory.pools.find(p=>p.id===scope.pool);
    const matches=directory.products.filter(p=>pool?.markets.includes(p.market) && (!pool.bound || pool.venue===p.venue) &&
      (!product || product===p.id) && (!field || Object.hasOwn(p,field) && p[field as keyof typeof p]!=null));
    return {ok:matches.length>0,reading:{pool:scope.pool,products:matches.map(p=>p.id)},summary:"目录匹配 "+matches.length+" 个产品"};
  }
  if(!product || !scope.products.includes(product) || !scope.include.includes(source))throw new Error("原委托未覆盖待核实的数据源");
  const include=source==="factors"?["bars",source]:[source];
  const observation=await host.tool<Observation>(m.owner,"market",{...scope,products:[product],include,required:[source]});
  const item=observation.instruments.find(p=>p.product.id===product);
  const rows=item?.data[source]??[];
  const latest=(source==="signals" || source==="news"?rows[0]:rows.at(-1)) as Record<string,unknown>|undefined;
  const at=Number(latest?.close_at??latest?.t);
  const available=Number(latest?.available_at);
  const now=Math.floor(Date.now()/1000);
  const recent=[at,available,observation.as_of,observation.fetched_at].every(t=>Number.isSafeInteger(t) && t>0) &&
    at<=available && available>=since && available<=observation.as_of && observation.as_of<=observation.fetched_at &&
    observation.fetched_at<=now && (latest?.availability_basis!=="OBSERVED_ON_READ" || at>=since) &&
    (source==="signals" || source==="news" || observation.as_of-at<=scope.interval+120);
  const hasValue=!field || !!latest && Object.hasOwn(latest,field) && latest[field]!=null;
  const ok=observation.scope.pool===scope.pool && observation.scope.interval===scope.interval &&
    !!item && !item.error && !item.missing.includes(source) && rows.length>0 && recent && hasValue &&
    (source!=="bars" && source!=="factors" || item.gaps===0);
  const summary=[item?.product.symbol,source,rows.length+" 条",!recent && "数据仍不新鲜",
    at>0 && at<=now && "观测 "+new Date(at*1000).toISOString(), field && (hasValue?field+" 已取得":field+" 仍缺失"),
    item?.gaps && "历史缺 "+item.gaps+" 根"].filter(Boolean).join(" · ");
  return {ok,reading:observation,summary};
}
