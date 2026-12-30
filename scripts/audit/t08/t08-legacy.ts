// Standalone, fail-closed historical diagnostic. No callers in the runtime.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { readCommittedMandate } from "../../../server/agency/mandate-db.ts";
import { programEvidence } from "../../../server/agency/program-evidence.ts";
import type { Observation } from "../../../shared/agency.ts";

type Fields = Record<string,unknown>;
const ROOT = "/var/lib/openmausbot/.openmausbot/mandates";
const WINDOW = "b9a99adf2d38bb64dfe61ed4381a094090d17e1c5d839c2cf136d6a5819764f7";
const START = Date.parse("2026-12-20T00:00:00Z"), END = Date.parse("2026-12-29T00:00:00Z");
const sha = (data:string|Buffer)=>createHash("sha256").update(data).digest("hex");
const fields = ["close_at","available_at","h","l","c","v","taker_buy_ratio"];
const object = (v:unknown):v is Fields=>!!v && typeof v==="object" && !Array.isArray(v);
const numeric = (v:unknown):v is number=>typeof v==="number" && Number.isFinite(v) &&
  !Object.is(v,-0) && (!Number.isInteger(v) || Number.isSafeInteger(v));

function check(ok:unknown):asserts ok {
  if (!ok) throw Error("Unverified historical evidence");
}
function one<T>(items:T[]):T {
  check(items.length===1);
  return items[0];
}
function vector(value:unknown):unknown[] {
  check(Array.isArray(value));
  return value;
}
function python(args:string[], input=""):unknown {
  const p = spawnSync("/opt/openmausbot/quant/.venv/bin/python",["-I","-B",...args],
    {input,encoding:"utf8",timeout:15000,maxBuffer:65536});
  check(p.status===0 && !p.stderr);
  return JSON.parse(p.stdout);
}

// Only typed syntax crosses the parser pipe. No receipt, projected rows, numeric hints or result.
function columnsOf(code:string, result:Fields) {
  check(typeof code==="string" && Buffer.byteLength(code)<=2048);
  const parse = "import sys,json\nsys.path.insert(0,sys.argv[1])\nfrom t08_legacy import syntax\nprint(json.dumps(syntax(sys.stdin.read())))";
  const [bindings,keys,expressions] = vector(python(["-c",parse,import.meta.dirname],code));
  const chain = vector(bindings);
  let source:unknown = ["get",["get",["get","dataset",["str","instruments"]],["int",0]],["str","data"]];
  if (chain.length===2) {
    const [name,target] = vector(chain[0]);
    check(same(target,source));
    source = name;
  }
  const [alias,target] = vector(chain.at(-1));
  check(same(target,["get",source,["str","bars"]]) && same(keys,Object.keys(result)));
  const [first,...extra] = vector(expressions);
  const [kind,names,iterator,where,body] = vector(first);
  const [list,...columns] = vector(body);
  check(kind==="ListComp" && same(iterator,["enumerate",alias]) && vector(names).length===2 && list==="list");
  const [index,item] = vector(names);
  return {columns,index,item,where:one(vector(where)),alias,source,extra};
}

const get = (target:unknown,key:string)=>["get",target,["str",key]];
const last = (n:number)=>["slice",["neg",["int",n]],null];
function literal(term:unknown){
  const [type,number] = vector(term);
  check(numeric(number) && number>0 && type===(Number.isInteger(number)?"int":"float"));
  return number;
}
function inner(value:unknown,...indices:number[]){
  return indices.reduce<unknown>((term,i)=>vector(term)[i],value);
}
type Parsed=ReturnType<typeof columnsOf>;
function selected({where,index,item,alias}:Parsed,bars:Fields[]){
  const [op,field,right]=vector(where);
  if(op==="In"){
    const [kind,...terms]=vector(right);
    const times=terms.map(literal);
    check(same(field,get(item,"close_at")) && kind==="list" && times.length &&
      times.every((t,i)=>Number.isSafeInteger(t) && (!i || t>times[i-1])));
    return times.map(t=>one(bars.flatMap((b,i)=>b.close_at===t?[i]:[])));
  }
  const count=literal(inner(right,2));
  check(same(where,["GtE",index,["Sub",["len",alias],["int",count]]]) && count<=bars.length);
  return Array.from({length:count},(_,i)=>bars.length-count+i);
}

function volume(b:Fields){
  const v=b.v;
  check(numeric(v) && !Number.isInteger(v) && v>0);
  return v;
}
// CPython 3.12 sum for finite floats uses Neumaier compensation.
function volumeSum(bars:Fields[]){
  check(bars.length===20);
  let high=0,low=0;
  for(const bar of bars){
    const v=volume(bar),sum=high+v;
    low+=Math.abs(high)>=Math.abs(v)?(high-sum)+v:(v-sum)+high;
    high=sum;
  }
  check(Number.isFinite(high+low));
  return high+low;
}

function ratio(expr:unknown,{alias,index,item}:Parsed,bars:Fields[],i:number){
  const name=one(vector(inner(expr,2,1,1)));
  const total=["sum",["GeneratorExp",[name],["get",alias,["slice",["Sub",index,["int",20]],index]],[],get(name,"v")]];
  const v=get(item,"v"),n=["int",20];
  check(i>=20 && (same(expr,["Div",["Mult",n,v],total]) || same(expr,["Div",["Mult",v,n],total])));
  return 20*volume(bars[i])/volumeSum(bars.slice(i-20,i));
}

function suffix({extra,source,alias}:Parsed,bars:Fields[],book:Fields[]){
  if(!extra.length)return [];
  check(extra.length===2);
  const [a,b]=extra;
  if(inner(a,0)==="Div"){
    const x=one(vector(inner(a,1,1,1))),y=one(vector(inner(b,1,1,1)));
    const threshold=inner(b,1,1,3,0,2),limit=literal(threshold);
    check(same(a,["Div",["sum",["GeneratorExp",[x],["get",alias,last(20)],[],get(x,"v")]],["int",20]]) &&
      same(b,["get",["sorted",["ListComp",[y],alias,[["Lt",get(y,"l"),threshold]],get(y,"l")]],last(10)]));
    const lows=bars.map(b=>{check(numeric(b.l));return b.l;});
    return [volumeSum(bars.slice(-20))/20,lows.filter(v=>v<limit).sort((a,b)=>a-b).slice(-10)];
  }
  check(typeof source==="string" && book.length>0 && same(a,["get",get(source,"book"),last(1)]));
  const [kind,names,sequence,conditions,body]=vector(b);
  const p=one(vector(names)),hi=inner(body,2,1,1),lo=inner(body,2,2,2);
  const [list,...terms]=vector(sequence),low=literal(lo),high=literal(hi);
  check(kind==="ListComp" && list==="list" && terms.length && same(conditions,[]) &&
    same(body,["list",p,["Div",["Sub",hi,p],["Sub",p,lo]]]));
  return [book.slice(-1),terms.map(t=>{
    const x=literal(t);
    check(x>low && x<high);
    return [x,(high-x)/(x-low)];
  })];
}

export function staticDigest(code:string,report:Fields,bars:Fields[],book:Fields[]=[]){
  check(!Object.hasOwn(report,"result_shape") && !Object.hasOwn(report,"result_float_tokens") && object(report.result));
  const result=report.result;
  check(bars.length>0 && bars.length<=2000 && bars.every((b,i)=>object(b) && numeric(b.c) && numeric(b.close_at) &&
    Number.isSafeInteger(b.close_at) && b.close_at>0 && (!i || b.close_at>Number(bars[i-1].close_at))));
  const syntax=columnsOf(code,result),{columns,item}=syntax;
  const direct=new Map(columns.flatMap((expr,j)=>fields.filter(k=>same(expr,get(item,k))).map(k=>[j,k] as const)));
  const required=new Set(direct.values());
  check(required.size===direct.size && required.has("c") && required.has("close_at"));
  const col=one(columns.flatMap((expr,i)=>inner(expr,0)==="Mult"?[i]:[]));
  const scale=literal(inner(columns[col],1)),divisor=literal(inner(columns[col],2,1,2));
  check(Number.isSafeInteger(scale) && !Number.isInteger(divisor) &&
    same(columns[col],["Mult",["int",scale],["Sub",["Div",get(item,"c"),["float",divisor]],["int",1]]]));
  const rows=selected(syntax,bars).map(i=>columns.map((expr,j)=>{
    const b=bars[i],key=direct.get(j);
    if(j===col){
      check(numeric(b.c));
      const value=scale*(b.c/divisor-1);
      check(numeric(value) && (value===0?b.c===divisor:!Number.isInteger(value)));
      return value;
    }
    const value=key?b[key]:ratio(expr,syntax,bars,i);
    check(numeric(value) && value!==0 && (key || !Number.isInteger(value)));
    return value;
  }));
  const zero=one(rows.filter(row=>row[col]===0));
  const values=[rows,...suffix(syntax,bars,book)];
  check(same(Object.values(result),values));
  function encode(v:unknown,parent?:unknown[],index?:number):string{
    if(Array.isArray(v))return "["+v.map((x,i)=>encode(x,v,i)).join(",")+"]";
    if(object(v))return "{"+Object.keys(v).sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)))
      .map(k=>encode(k)+":"+encode(v[k])).join(",")+"}";
    if(typeof v==="string" && !/[\uD800-\uDFFF]/u.test(v))return JSON.stringify(v);
    check(numeric(v));
    if(v===0){
      check(parent===zero && index===col);
      return "0.0";
    }
    return Math.abs(v)<1e-4?v.toExponential().replace(/e-(\d)$/,"e-0$1"):String(v);
  }
  const digest=sha(encode(Object.fromEntries(Object.keys(result).map((k,i)=>[k,values[i]]))));
  check(digest===report.result_hash);
  return digest;
}

function read<T>(key:string):T {
  check(typeof key==="string" && /^[0-9a-f]{64}$/.test(key));
  const path = join(ROOT,"objects",key), stat = lstatSync(path);
  check(stat.isFile() && stat.size<=262144);
  const raw = readFileSync(path);
  check(sha(raw)===key);
  const value = JSON.parse(raw.toString("utf8"));
  // The host stores JSON.stringify bytes. The round-trip check also rejects duplicate keys.
  check(object(value) && raw.equals(Buffer.from(JSON.stringify(value))));
  return value as T;
}

export function audit() {
  const file = join(ROOT,one(readdirSync(ROOT).filter(f=>f.endsWith(".sqlite"))));
  check(lstatSync(file).isFile());
  const {mandate:m,head} = readCommittedMandate(file);
  check(m.domain==="investment" && m.owner && file===join(ROOT,m.id+".sqlite"));
  const launcher = sha(readFileSync(join(import.meta.dirname,"../../../quant/services/research_python_launcher.py")));
  const refs:unknown[][] = [], results:unknown[][] = [];
  for (const row of m.receipts) {
    if (row.action!=="冻结研究方法" || row.at<START || row.at>=END) continue;
    const job = one(m.work.filter(j=>j.id===row.ref)), parent = one(m.work.filter(j=>j.id===row.work));
    const tool = one(m.receipts.filter(r=>r.kind==="tool" && r.work===job.id));
    const evidence = programEvidence(m,row,read);
    check(evidence.bound && evidence.dataset && row.kind==="event" && row.input && row.result && job.snapshot &&
      job.stage==="program" && job.inputs?.kind==="program" && tool.input && parent.state==="done" &&
      parent.revision===job.revision);
    const sample = read<Fields>(row.result), report = read<Fields>(row.input), args = read<Fields>(tool.input);
    const obs = read<Observation>(job.snapshot);
    check(object(report.result));
    const method = [report.code_hash,report.runtime,report.version,report.signature,Object.keys(report.result).sort()];
    check(sample.version===report.version && sample.method===sha(JSON.stringify(method)) &&
      sample.rule==="same_method_distinct_input_v1" && sample.cutoff===obs.as_of && obs.as_of*1000<=job.at &&
      job.inputs.question===args.question && row.status===(sample.stance==="reject"?"rejected":"frozen") &&
      object(report.runtime) && report.runtime.launcher===launcher && report.runtime.python==="3.12.16" &&
      report.nonfinite_values===0 && report.error===null && !Object.hasOwn(report,"result_shape") &&
      !Object.hasOwn(report,"result_float_tokens"));
    if (!evidence.output) {
      check(same(Object.keys(args).sort(),["code","question","snapshot"]) && typeof args.code==="string" &&
        obs.instruments.length===1 && obs.scope.include.includes("bars"));
      const bars = obs.instruments[0].data.bars;
      // No input selection or hidden rows/flow in this subset. The entire public projection was hashed above.
      check(bars && bars.every(b=>[b.close_at,b.available_at,b.flow_available_at].every(Number.isSafeInteger) &&
        0<=b.close_at && b.close_at<=b.available_at && b.available_at<=obs.as_of &&
        b.close_at<=b.flow_available_at! && b.flow_available_at!<=obs.as_of));
      const allowed=["t","available_at","source","best_bid_avg","best_ask_avg","spread_avg","imbalance_avg","sample_count"];
      const book=obs.scope.include.includes("book") ? obs.instruments[0].data.book??[] : [];
      check(book.every(object));
      check(book.every(r=>numeric(r.t) && numeric(r.available_at) && Number.isSafeInteger(r.t) &&
        Number.isSafeInteger(r.available_at) && 0<=r.t && r.t<=r.available_at && r.available_at<=obs.as_of));
      const visible=book.map(r=>Object.fromEntries(Object.entries(r).filter(([k])=>allowed.includes(k))));
      staticDigest(args.code,report,bars,visible);
    }
    refs.push([m.id,row.id,row.at,row.work,row.ref,row.input,row.result,row.status,tool.id,tool.at,tool.elapsedMs,
      tool.input,job.at,job.finished,job.revision,job.snapshot]);
    results.push([row.id,evidence.output,report.result_hash]);
  }
  check(results.length && sha(JSON.stringify(refs.sort()))===WINDOW);
  const direct = results.filter(r=>r[1]).length;
  const counts = {programs:results.length,direct,static_positive_zero:results.length-direct,matched:results.length};
  const independent = python([join(import.meta.dirname,"t08_legacy.py")]);
  check(same(independent,{...counts,agreement:sha(JSON.stringify(results.sort()))}));
  check(same(head,readCommittedMandate(file).head));
  return counts;
}

if (import.meta.main) {
  try { console.log(JSON.stringify(audit())); }
  catch { console.error("Unverified T08 window. No details emitted."); process.exitCode=1; }
}
