import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { Catalog, Mandate, Observation, Work } from "../../shared/agency.ts";
import type { RepairChange } from "../../shared/telegram.ts";
import type { Host } from "./host.ts";
import { current, type Ledger } from "./ledger.ts";
import { checkComponent, gbrainRelease, isComponent } from "./component-recovery.ts";

export const repairServices = [
  "gbrain", "openmausbot.service", "openmausbot-quant-api.service", "openmausbot-quant-worker@market.service",
  "openmausbot-quant-worker@news.service", "openmausbot-quant-worker@factor.service", "openmausbot-quant-worker@signal.service",
] as const;
const systemctl = promisify(execFile);
const gitVersion = z.string().regex(/^[0-9a-f]{40}$/i);

// Home 的 API 与采集 worker 共用安装目录，API 有自己的发布标记。开发仓库的 HEAD 不能代替运行版本。
export async function runningRelease(service:string,baseline=false,source?:string) {
  const name=z.enum(repairServices).parse(service);
  if(name==="gbrain")return gbrainRelease(baseline);
  const {stdout}=await systemctl("systemctl",["show",name,"-p","MainPID","-p","WorkingDirectory","-p","ActiveState"],{timeout:5000});
  const fields=Object.fromEntries(stdout.trim().split("\n").map(line=>line.split("=")));
  const pid=Number(fields.MainPID);
  if(!baseline && (fields.ActiveState!=="active" || !pid))throw new Error("原服务未运行");
  const location=await realpath(pid?"/proc/"+pid+"/cwd":fields.WorkingDirectory);
  if(location!==await realpath(fields.WorkingDirectory))throw new Error("服务运行目录与发布位置不一致");
  const marker=source==="web"?".deployed-web-git-sha":name==="openmausbot-quant-api.service"?".deployed-api-git-sha":".deployed-git-sha";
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
  return {...plan.data,restored:true,remaining:"重启后按预留版本核对，研发最终回执未到。"+plan.data.remaining};
}

// 只读回查原委托范围的事实。运行中的进程和研发答复不能代替业务恢复证据。
export async function readRecovery(host:Host,m:Mandate,w:Work,change:RepairChange,ledger:Ledger) {
  const scope=w.context??current(m).profile.market;
  const {source,product,field}=change.check;
  if(isComponent(source))return checkComponent(host,m,w,change,ledger,source);
  if(!scope || !m.owner)throw new Error("原委托缺少可核实的资金池");
  const since=Math.floor(change.task!.submitted/1000);
  if(source==="capital"){
    const balance=await host.tool<Observation["portfolio"]>(m.owner,"balance",{pool:scope.pool});
    const valid=balance.status==="AVAILABLE" && Number(balance.balance_observed_at)>=since && (!field || balance[field]!=null);
    return {ok:valid,reading:balance,summary:"账户读取 "+balance.status+(valid?"":"，尚未核实最新读数")};
  }
  if(source==="catalog"){
    const directory=await host.tool<Catalog>(m.owner,"catalog");
    const pool=directory.pools.find(p=>p.id===scope.pool);
    const matches=directory.products.filter(p=>pool?.markets.includes(p.market) && (!pool.bound || pool.venue===p.venue) &&
      (!product || product===p.id));
    return {ok:matches.length>0,reading:{pool:scope.pool,products:matches.map(p=>p.id)},summary:"目录匹配 "+matches.length+" 个产品"};
  }
  if(!product || !scope.products.includes(product) || !scope.include.includes(source))throw new Error("原委托未覆盖待核实的数据源");
  const include=source==="factors"?["bars",source]:[source];
  const observation=await host.tool<Observation>(m.owner,"market",{...scope,products:[product],include,required:[source]});
  const item=observation.instruments.find(p=>p.product.id===product);
  const rows=item?.data[source]??[];
  const latest=(source==="signals" || source==="news"?rows[0]:rows.at(-1)) as Record<string,unknown>|undefined;
  const at=Number(latest?.close_at??latest?.t??latest?.available_at);
  const fresh=Number(latest?.availability_basis==="OBSERVED_ON_READ"?at:latest?.available_at??at);
  const recent=fresh>=since && fresh<=observation.as_of && at<=observation.as_of &&
    (source==="signals" || source==="news" || observation.as_of-at<=scope.interval+120);
  const hasValue=!field || latest?.[field]!=null;
  const ok=!!item && !item.error && !item.missing.includes(source) && rows.length>0 && recent && hasValue;
  const summary=[item?.product.symbol,source,rows.length+" 条",!recent && "数据仍不新鲜",
    at>0 && "观测 "+new Date(at*1000).toISOString(), field && (hasValue?field+" 已取得":field+" 仍缺失"),
    item?.gaps && "历史缺 "+item.gaps+" 根"].filter(Boolean).join(" · ");
  return {ok,reading:observation,summary};
}
