import type { Mandate, Observation, Work } from "../../shared/agency.ts";
import type { Job } from "./reasoning.ts";

export type FieldJob=Extract<Job,{kind:"fields"}>;
type Row=Record<string,unknown>;
const metadata={
  bars:["t","close_at","available_at","source","sources","quote_unit"],
  derivatives:["t","available_at","source"],
  factors:["timestamp","close_at","available_at","source","unit","period"],
};
const record=(value:unknown):value is Row=>!!value && typeof value==="object" && !Array.isArray(value);

export function fieldKey(m:Mandate,parent:Work,w:Work,job:FieldJob){
  if(job.aggregate!=="rows" || !Object.hasOwn(metadata,job.group) || !w.snapshot || !m.owner ||
    w.parent!==parent.id || w.revision!==parent.revision || new Set(job.fields).size!==job.fields.length ||
    job.fields.some(k=>!/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(k) || k==="__proto__"))return;
  const {fields,...query}=job;
  return JSON.stringify([m.id,m.owner,parent.id,w.revision,parent.override,parent.tradeListRevision,
    parent.assessmentScope,parent.observationOnly,parent.requestScope,w.snapshot,query]);
}

// A projection is valid only when selecting fewer columns cannot change row coverage or gap status.
export function projectFields(raw:unknown,obs:Observation,job:FieldJob){
  if(!record(raw) || !record(raw.product) || raw.product.id!==job.product || raw.status!=="AVAILABLE" ||
    raw.snapshot!==obs.id || raw.as_of!==obs.as_of || raw.interval!==obs.scope.interval ||
    job.aggregate!=="rows" || raw.aggregate!=="rows" || raw.group!==job.group || !Object.hasOwn(metadata,job.group) ||
    !Array.isArray(raw.fields) || !Array.isArray(raw.rows) || !raw.rows.length || !record(raw.missing))return;
  const {fields,missing}=raw;
  if(!job.fields.every(k=>fields.includes(k)) || fields.some(k=>typeof k!=="string" || missing[k]!==0))return;
  const fixed=metadata[job.group as keyof typeof metadata];
  const rows:Row[]=[];
  for(const row of raw.rows){
    if(!record(row) || fields.some(k=>!Object.hasOwn(row,k) || row[k]==null) ||
       Object.keys(row).some(k=>!fixed.includes(k) && !fields.includes(k)))return;
    const keys=new Set([...fixed.filter(k=>Object.hasOwn(row,k)),...job.fields]);
    rows.push(Object.fromEntries([...keys].map(k=>[k,row[k]])));
  }
  return {...raw,fields:job.fields,rows,missing:Object.fromEntries(job.fields.map(k=>[k,missing[k]]))};
}

type Piece={work:Work;job:FieldJob};
type Read=(w:Work,job:FieldJob)=>Promise<unknown>;
type Project=(w:Work,job:FieldJob,raw:unknown,source:Work)=>unknown;

export function fieldBatches(){
  const pending=new Map<string,{pieces:Piece[];result:Promise<Map<string,unknown>>}>();
  return async (key:string|undefined,piece:Piece,read:Read,project:Project)=>{
    if(!key)return read(piece.work,piece.job);
    let batch=pending.get(key);
    if(!batch){
      const pieces:Piece[]=[];
      const result=Promise.resolve().then(async()=>{
        pending.delete(key);
        const outputs=new Map<string,unknown>();
        const fields=[...new Set(pieces.flatMap(p=>p.job.fields))];
        if(pieces.length<2 || fields.length>16)return outputs;
        const first=pieces[0];
        const raw=await read(first.work,{...first.job,fields});
        for(const {work,job} of pieces){
          const value=project(work,job,raw,first.work);
          if(value!==undefined)outputs.set(work.id,value);
        }
        return outputs;
      });
      batch={pieces,result};
      pending.set(key,batch);
    }
    batch.pieces.push(piece);
    const projected=(await batch.result).get(piece.work.id);
    return projected??read(piece.work,piece.job);
  };
}
