// Independently reconstruct the public program/1 projection. No historical
// code is run. A matching digest proves retained bytes, never a trading edge.
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { Mandate, Observation, Receipt, SkillInput } from "../../shared/agency.ts";
import type { Ledger } from "./ledger.ts";
import { proofHash } from "./independence.ts";

type Fields=Record<string,unknown>;
const object=(x:unknown):x is Fields=>!!x && typeof x==="object" && !Array.isArray(x);
const natural=(x:unknown):x is number=>typeof x==="number" && Number.isSafeInteger(x) && x>=0;
const unique=<T>(rows:T[])=>rows.length===1?rows[0]:undefined;
const sha=(text:string)=>createHash("sha256").update(text,"utf8").digest("hex");
const order=(a:string,b:string)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
function requireEvidence(condition:unknown):asserts condition {
  if(!condition)throw Error("Unverified program evidence");
}

// Mirrors encoded() for values read from JSON.stringify artifacts. An integral
// float may only be restored from its original token, never by trying guesses.
export function encoded(value:unknown,tokens:unknown={}){
  requireEvidence(object(tokens));
  const entries=tokens;
  let index=0,used=0;
  function visit(x:unknown):string{
    if(typeof x==="number"){
      requireEvidence(Number.isFinite(x));
      const key=String(index++),a=Math.abs(x);
      if(Object.hasOwn(entries,key)){
        const token=entries[key];
        requireEvidence(Number.isInteger(x) && a<1e21 && typeof token==="string" &&
          (token===(a>=1e16?x.toExponential():String(x)+".0") || x===0 && token==="-0.0"));
        used++;
        return token;
      }
      if(Number.isInteger(x) && a<1e21)requireEvidence(Number.isSafeInteger(x));
      return a>0 && a<1e-4?x.toExponential().replace(/e-(\d)$/,"e-0$1"):String(x);
    }
    if(Array.isArray(x))return "["+x.map(visit).join(",")+"]";
    if(object(x))return "{"+Object.keys(x).sort(order).map(k=>visit(k)+":"+visit(x[k])).join(",")+"}";
    requireEvidence(x===null || typeof x==="boolean" || typeof x==="string" && !/[\uD800-\uDFFF]/u.test(x));
    return JSON.stringify(x);
  }
  const text=visit(value);
  requireEvidence(used===Object.keys(tokens).length);
  return sha(text);
}

export function programResultMatches(output:Fields){
  try{
    return object(output.result) && Object.keys(output.result).length>0 &&
      (!Object.hasOwn(output,"result_float_tokens") ||
        object(output.result_float_tokens) && Object.keys(output.result_float_tokens).length>0) &&
      encoded(output.result,output.result_float_tokens)===output.result_hash;
  }catch{return false;}
}

const fields:Record<string,string[]>={
  bars:"t close_at closedUTC source sources quote_unit available_at o h l c v q minutes session taker_buy_volume taker_sell_volume taker_buy_ratio flow_available_at".split(" "),
  book:"t available_at source best_bid_avg best_ask_avg spread_avg imbalance_avg sample_count".split(" "),
  derivatives:"t available_at source open_interest funding_rate mark_price oracle_price".split(" "),
  factors:"timestamp available_at source close_at factor_name factor_category value unit period".split(" "),
  signals:"t available_at source signal_name trigger_value".split(" "),
  news:"t available_at title source_domain source_url".split(" "),
};
const pick=(row:Fields,keys:Iterable<string>)=>
  Object.fromEntries(Array.from(keys).filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]]));

export function programDataset(obs:Observation,inputs?:SkillInput,product?:string){
  const {scope,as_of}=obs;
  requireEvidence(natural(as_of) && as_of<=Date.now()/1000);
  const single=inputs?.inputMode==="single";
  const items=obs.instruments.filter(i=>!single || !product || i.product.id===product);
  if(inputs)requireEvidence(single?items.length===1:inputs.inputMode==="basket" && !product && items.length>=2);
  const requested=new Map<string,Set<string>>();
  for(const path of inputs?.requiredFields??[]){
    const [k,name,...rest]=path.split(".");
    requireEvidence(!rest.length && Object.hasOwn(fields,k) && fields[k].includes(name));
    if(!requested.has(k))requested.set(k,new Set());
    requested.get(k)!.add(name);
  }
  if(inputs)requireEvidence(requested.size && natural(inputs.minimumBars) && (!inputs.minimumBars || requested.has("bars")));
  const instruments=items.map(item=>{
    requireEvidence(scope.products.includes(item.product.id));
    const units=new Set(inputs?["time"]:["time","price","volume","q","funding_rate","open_interest"]);
    const data:Record<string,Fields[]>={};
    for(const k of scope.include){
      if(!Object.hasOwn(fields,k) || inputs && !requested.has(k))continue;
      const rows:Fields[]=[];
      for(const raw of item.data[k]??[]){
        requireEvidence(object(raw));
        const end=raw.close_at??raw.t??raw.timestamp,at=raw.available_at;
        if(!natural(end) || !natural(at) || !(end<=at && at<=as_of))continue;
        const row=pick(raw,fields[k]);
        if(k==="bars"){
          row.closedUTC=new Date(end*1000).toISOString();
          if(!natural(raw.flow_available_at) || raw.flow_available_at<end || raw.flow_available_at>as_of)
            for(const name of ["taker_buy_volume","taker_sell_volume","taker_buy_ratio","flow_available_at"])delete row[name];
        }
        rows.push(row);
      }
      data[k]=rows;
    }
    for(const [k,names] of requested){
      const rows=data[k];
      requireEvidence(rows?.length && rows.every(row=>[...names].every(n=>row[n]!=null)));
      if(k==="bars"){
        requireEvidence(rows.length>=inputs!.minimumBars);
        if(["o","h","l","c"].some(n=>names.has(n)))units.add("price");
        if(names.has("v"))units.add("volume");
        if(names.has("q"))units.add("q");
      }else if(k==="book" || k==="derivatives"){
        units.add("price");
        for(const key of ["funding_rate","open_interest"])if(names.has(key))units.add(key);
      }
      data[k]=rows.map(row=>pick(row,[...names,"t","close_at","available_at"]));
    }
    const selected=pick((item.units??{}) as Fields,units);
    if(inputs)requireEvidence([...units].every(k=>selected[k]));
    return {product:pick(item.product,["id","base","market","venue","symbol","kind","currency","settlement","multiplier","underlying"]),
      data,units:selected,missing:Object.keys(data).filter(k=>!data[k].length)};
  });
  requireEvidence(instruments.some(i=>Object.values(i.data).some(rows=>rows.length)));
  return {products:items.map(i=>i.product.id),digest:encoded({schema_version:"program/1",as_of,interval:scope.interval,
    feeBps:scope.feeBps??null,slippageBps:scope.slippageBps??null,instruments})};
}

export function programEvidence(m:Mandate,row:Receipt,read:Ledger["read"]){
  const result={bound:false,dataset:false,output:false};
  try{
    const job=unique(m.work.filter(w=>w.id===row.ref));
    requireEvidence(job?.artifact && job.snapshot && job.state==="done" && job.parent===row.work &&
      (job.stage==="program" || job.stage==="skill") && job.inputs && natural(job.finished) &&
      natural(row.at) && natural(job.at) && job.finished<=row.at && row.input===job.artifact && row.result);
    const {finished,inputs}=job;
    const sample=read<Fields>(row.result),output=read<Fields>(job.artifact),obs=read<Observation>(job.snapshot);
    const tools=m.receipts.filter(r=>r.kind==="tool" && r.work===job.id);
    const tool=unique(tools.filter(r=>r.status==="returned"));
    requireEvidence(tool?.action==="program" && tool.input && tool.result===job.artifact &&
      natural(tool.at) && natural(tool.elapsedMs) && job.at<=tool.at && tool.at+tool.elapsedMs<=finished &&
      tools.every(t=>t===tool || t.status==="reused" && t.result===tool.result && natural(t.at) && t.at>=tool.at && t.at<=finished &&
        (t.input===tool.input && t.action==="program" || job.stage==="skill" && !!t.ref && t.action===inputs.name)));
    const submitted=read<Fields>(tool.input);
    requireEvidence(sample.job===job.id && sample.work===job.parent && sample.artifact===job.artifact &&
      sample.observation===job.snapshot && sample.input===output.dataset_hash && sample.result===output.result_hash &&
      sample.criterion==="recomputable_output_only_v1" && submitted.snapshot===job.snapshot &&
      output.input===obs.id && output.as_of===obs.as_of && output.version==="program/1" && output.status==="COMPLETED" &&
      !output.nonfinite_values && submitted.question===job.task && output.question===job.task &&
      submitted.product===job.inputs.product && typeof submitted.code==="string" && !!submitted.code &&
      sha(submitted.code)===output.code_hash);
    if(job.stage==="program"){
      const save=job.inputs.saveAs as {inputs?:SkillInput}|undefined;
      requireEvidence(job.inputs.code===submitted.code && equal(save?.inputs,submitted.inputs) && submitted.expected==null);
    }else{
      const reuse=unique(tools.filter(t=>t.status==="reused" && t.ref));
      const skill=unique((m.skills??[]).filter(s=>s.work===reuse?.ref && s.name===inputs.name && s.version===inputs.version));
      requireEvidence(skill && skill.code===submitted.code && skill.source===output.code_hash &&
        equal(skill.inputs,submitted.inputs) && equal(skill.signature,submitted.expected));
    }
    result.bound=true;
    result.output=programResultMatches(output);
    const data=programDataset(obs,submitted.inputs as SkillInput|undefined,submitted.product as string|undefined);
    result.dataset=data.digest===output.dataset_hash && equal(data.products,output.products);
  }catch{ /* Missing, malformed or contradictory originals remain unverified. */ }
  return result;
}

export function auditPrograms(m:Mandate,rows:Receipt[],read:Ledger["read"]){
  const jobs=new Set(m.work.filter(j=>j.stage==="program" || j.stage==="skill").map(j=>j.id));
  const results=rows.filter(r=>r.ref && jobs.has(r.ref)).map(row=>({row,...programEvidence(m,row,read)}));
  const digest=proofHash(results.map(({row,bound,dataset,output})=>proofHash([
    row.id,row.input,row.result,bound,dataset,output])).sort());
  return {total:results.length,bound:results.filter(r=>r.bound).length,datasets:results.filter(r=>r.dataset).length,
    results:results.filter(r=>r.output).length,verified:results.filter(r=>r.bound && r.dataset && r.output).length,digest};
}
