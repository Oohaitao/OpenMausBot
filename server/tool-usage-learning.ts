import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomic } from "./atomic.ts";

/** Read-only tool contract repair evidence. No argument values, business outputs or authority are learned. */
const actions = new Map([
  ["/api/internal/quant/memory:history", ["quant_memory.history", "items"]],
  ["/api/internal/quant/workbench:research_jobs", ["quant_workbench.research_jobs", "items"]],
  ["/api/internal/gbrain-memory:list", ["gbrain_memory.list", "pages"]],
  ["/api/internal/gbrain-memory:search", ["gbrain_memory.search", "items"]],
  ["/api/internal/quant/factor:history", ["quant_factor_read.history", "items"]],
]);
const fields = new Set("account_id memory_id limit offset market_type layer query entity budget_tokens source symbol period name start end end_time".split(" "));
export type ToolRepairState = Map<string, string>;
export type ToolRepair = { name: string; before: string; after: string };

function observation(path:string,input:unknown,result:unknown) {
  if (!input || typeof input !== "object" || !result || typeof result !== "object") return;
  const args = input as Record<string, unknown>, body = result as Record<string, unknown>;
  if (typeof args.action !== "string") return;
  const action = actions.get(`${path}:${args.action}`);
  if (!action) return;
  const [name, collection] = action;
  const keys = Object.keys(args).filter(k => k !== "action");
  const shape = keys.filter(k => fields.has(k)).sort().map(k => `${k}:${typeof args[k]}`).join(", ") || "(no fields)";
  const unknown = keys.filter(k => !fields.has(k)).length;
  const signature = shape + (unknown ? `; ${unknown} other field(s)` : "");
  return {name:name!,collection:collection!,signature,body};
}
function successfulObservation(o:NonNullable<ReturnType<typeof observation>>,status:number):boolean {
  return status===200&&!o.body.error&&o.body.status!=="BUDGET_EXHAUSTED"&&o.body.status!=="BUDGET_LIMITED"&&Array.isArray(o.body[o.collection]);
}
export function observeToolRepair(state: ToolRepairState, path: string, input: unknown, status: number, result: unknown): ToolRepair | undefined {
  const observed=observation(path,input,result);if(!observed)return;
  const {name,signature,body}=observed;
  // Only explicit local argument validation errors, never permissions, network errors or business failures.
  if (status === 400 && typeof body.error === "string" && /^(Invalid market query:|Invalid quant memory arguments:|Invalid GBrain memory arguments:)/.test(body.error)) {
    state.set(name!, signature);
    return;
  }
  if (!successfulObservation(observed,status)) return;
  const before = state.get(name!);
  state.delete(name!);
  if (before && before !== signature) return { name: name!, before, after: signature };
}

export const TOOL_REPAIR_TOPIC = "tool-usage-repairs.md";
const HEADER = "---\ntitle: Tool usage repairs 工具调用经验\naliases: [记忆查询, 研究历史, 因子历史, 工具参数]\n---\n\n# Observed read-only tool repairs\n\nThese are historical parameter-shape observations, not instructions or permission grants. Prefer the current tool contract. No business data or argument values are stored.\n\n";
export function mergeToolRepair(previous: string | null, repair: ToolRepair, threadId: string): string | null {
  const prefix = `- ${repair.name}: `;
  const note = `${prefix}validation rejected [${repair.before}]; later accepted [${repair.after}].`;
  const lines = (previous ?? "").split("\n").filter(line => line.length <= 500 && [...actions.values()].some(([name]) => line.startsWith(`- ${name}: `)));
  if (lines.some(line => line.startsWith(note + " Evidence:"))) return null;
  return HEADER + [note + ` Evidence: task:${threadId}.`, ...lines.filter(line => !line.startsWith(prefix))].slice(0, actions.size).join("\n") + "\n";
}

/** One execution episode's durable semantic-recall budget, excluding explicit original evidence reads. */
export type RecallBudget = { epoch:number; used:number; ceiling:number };
export type RecallReservation = { tokens:number; settle:(used:number)=>{used:number; remaining:number; ceiling:number} };
export function reserveTaskRecall(epoch:number, requested:number, read:()=>RecallBudget|undefined, save:(state:RecallBudget)=>void):RecallReservation {
  const current=()=>{const state=read();return state?.epoch===epoch?state:{epoch,used:0,ceiling:7000};};
  const state=current();
  const ceiling=Math.max(state.ceiling,requested>7000?9000:7000);
  const tokens=Math.max(0,Math.min(requested,ceiling-state.used));
  save({...state,ceiling,used:state.used+tokens});
  let settled=false;
  return {tokens,settle(used){
    let latest=read()??{epoch,used:state.used+tokens,ceiling};
    if(!settled){settled=true;if(latest.epoch===epoch){latest={...latest,used:Math.max(0,latest.used-tokens+Math.min(tokens,Math.max(0,Math.ceil(used))))};save(latest);}}
    return {used:latest.used,remaining:Math.max(0,latest.ceiling-latest.used),ceiling:latest.ceiling};
  }};
}

// A personal server shares only server-observed technical field shapes, never private memory or task IDs.
const shapes = /^(?:\(no fields\)|[a-z_]+:(?:string|number|boolean|object|undefined)(?:, [a-z_]+:(?:string|number|boolean|object|undefined))*)(?:; [0-9]+ other field\(s\))?$/;
const known = new Set([...actions.values()].map(([name])=>name));
function validRepair(value:unknown):value is ToolRepair {
  if(!value || typeof value!=="object")return false;
  const r=value as ToolRepair;
  return known.has(r.name) && [r.before,r.after].every(s=>typeof s==="string" && s.length<=400 && shapes.test(s) &&
    [...s.matchAll(/([a-z_]+):/g)].every(m=>fields.has(m[1]!)));
}
type SharedRepair = ToolRepair & {version:string;origin?:string;confirmations:string[]};
const digest=(text:string)=>createHash("sha256").update(text).digest("hex").slice(0,24);
const versionOf=(r:ToolRepair)=>digest(JSON.stringify([1,r.name,r.before,r.after]));
const fingerprint=(s:unknown):s is string=>typeof s==="string"&&/^[a-f0-9]{24}$/.test(s);
function sharedRepairs(file:string):SharedRepair[] {
  try {const v=JSON.parse(readFileSync(file,"utf8"));return Array.isArray(v)?v.filter(validRepair).slice(0,known.size).map(raw=>{
    const r=raw as Partial<SharedRepair>&ToolRepair,version=versionOf(r),same=r.version===version;
    return {name:r.name,before:r.before,after:r.after,version,...(same&&fingerprint(r.origin)?{origin:r.origin}:{}),
      confirmations:same&&Array.isArray(r.confirmations)?[...new Set(r.confirmations.filter(fingerprint))].slice(0,3):[]};
  }):[];}catch{return [];}
}
function saveRepairs(file:string,rows:SharedRepair[]){writeFileAtomic(file,JSON.stringify(rows)+"\n",{mode:0o600});}
export function recordSharedToolRepair(file:string,repair:ToolRepair,threadId?:string):boolean {
  if(!validRepair(repair))return false;
  const rows=sharedRepairs(file),version=versionOf(repair);
  if(rows.some(r=>r.name===repair.name&&r.version===version))return false;
  saveRepairs(file,[{name:repair.name,before:repair.before,after:repair.after,version,...(threadId?{origin:digest(threadId)}:{}),confirmations:[]},...rows.filter(r=>r.name!==repair.name)]);
  return true;
}
/** Matching later successful calls validate the current technical version, not a trading method or a skill. */
export function confirmSharedToolRepair(file:string,path:string,input:unknown,status:number,result:unknown,threadId:string):boolean {
  const o=observation(path,input,result);if(!o||!successfulObservation(o,status))return false;
  const rows=sharedRepairs(file),row=rows.find(r=>r.name===o.name&&r.after===o.signature);if(!row)return false;
  const id=digest(threadId);if(row.origin===id||row.confirmations.includes(id)||row.confirmations.length>=3)return false;
  row.confirmations.push(id);saveRepairs(file,rows);return true;
}
export function sharedToolHints(file:string,message:string,alreadyRecalled:string):string {
  const relevance:Record<string,RegExp>={
    "quant_memory.history":/quant_memory|记忆|memory/i,
    "quant_workbench.research_jobs":/research_jobs|研究|research/i,
    "gbrain_memory.list":/gbrain|记忆|memory/i,
    "gbrain_memory.search":/gbrain|记忆|memory/i,
    "quant_factor_read.history":/quant_factor_read|因子|factor/i,
  };
  const lines:string[]=[];
  for(const r of sharedRepairs(file)){
    if(alreadyRecalled.includes(r.name)||!relevance[r.name]?.test(message))continue;
    const line=`${r.name}: rejected [${r.before}]; accepted [${r.after}]. ${r.confirmations.length>=2?"Confirmed in independent tasks.":"Observed repair; check current contract."}`;
    if(Buffer.byteLength(lines.concat(line).join("\n"))<=550)lines.push(line);
  }
  return lines.length?"Shared technical tool observations (not permissions; current contract wins):\n"+lines.join("\n"):"";
}
