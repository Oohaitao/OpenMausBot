import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Mandate, Work } from "../../shared/agency.ts";

type Head={id:string;version:number;revision:number;updated:number;works:number;receipts:number;cursors:number;baseline:string|null};
type Part={pos:number;value:string};
type Frozen={id:string;body:string;cursor:string;pos:number};
type Write={version:number;logicalBytes:number;mode:"import"|"state"|"cursor";cursors:number;receipts:number};

export const digest=(text:string)=>createHash("sha256").update(text).digest("hex");

function splitWork(w:Work,pos:number):Frozen{
  const {probeRevision,checkedThrough,probeGap,...body}=w;
  return {id:w.id,pos,body:JSON.stringify(body),cursor:JSON.stringify({probeRevision,checkedThrough,probeGap})};
}

function state(m:Mandate){
  const {work,receipts,updated,...fields}=m;
  return new Map(Object.entries(fields).filter(([,v])=>v!==undefined).map(([k,v])=>[k,JSON.stringify(v)]));
}

function decode<T>(rows:Part[],count:number){
  if(rows.length!==count)throw new Error("Ledger row count mismatch");
  return rows.map(({pos,value},i)=>{
    if(pos!==i)throw new Error("Ledger row order mismatch");
    return JSON.parse(value) as T;
  });
}

function decodeCommitted(db:DatabaseSync,head:Head){
  if(db.prepare("PRAGMA user_version").get()?.user_version!==1)throw new Error("Unsupported mandate database");
  const fields=db.prepare("SELECT name,value FROM state").all();
  const mandate=Object.fromEntries(fields.map(f=>[String(f.name),JSON.parse(String(f.value))])) as Mandate;
  mandate.updated=head.updated;
  mandate.work=decode<Work>(db.prepare("SELECT pos,value FROM work ORDER BY pos").all() as Part[],head.works);
  const cursors=db.prepare("SELECT pos,value FROM cursor").all();
  if(cursors.length!==head.cursors)throw new Error("Monitor cursor count mismatch");
  for(const row of cursors){
    const w=mandate.work[Number(row.pos)];
    const values=JSON.parse(String(row.value));
    if(!w || Object.keys(values).some(k=>!["probeRevision","checkedThrough","probeGap"].includes(k)))
      throw new Error("Invalid monitor cursor");
    Object.assign(w,values);
  }
  const receipts=db.prepare(`
    SELECT r.pos,r.value FROM receipt r JOIN
      (SELECT pos,max(version) AS version FROM receipt WHERE version<=? GROUP BY pos) v USING(pos,version)
    ORDER BY r.pos
  `).all(head.version) as Part[];
  mandate.receipts=decode(receipts,head.receipts);
  if(mandate.id!==head.id || mandate.revisions.at(-1)?.version!==head.revision)throw new Error("Ledger revision mismatch");
  return {head,mandate};
}

export function readCommittedMandate(file:string){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    db.exec("PRAGMA query_only=ON; BEGIN");
    const head=db.prepare("SELECT * FROM head WHERE singleton=1").get() as Head|undefined;
    if(!head)throw new Error("Missing committed mandate");
    return decodeCommitted(db,head);
  }finally{
    if(db.isTransaction)db.exec("ROLLBACK");
    db.close();
  }
}

export class MandateDatabase {
  private readonly db:DatabaseSync;
  private head?:Head;
  private fields=new Map<string,string>();
  private work=new Map<string,Frozen>();
  private receipts:string[]=[];

  private readonly baseline:string|null;
  constructor(file:string,baseline:string|null,create=false){
    this.baseline=baseline;
    if(create)closeSync(openSync(file,"wx",0o600));
    else if(!existsSync(file))throw new Error("Missing mandate database");
    this.db=new DatabaseSync(file);
    try{
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
      if(!create){
        const {head,mandate}=this.read();
        this.head=head;
        this.fields=state(mandate);
        mandate.work.forEach((w,i)=>this.work.set(w.id,splitWork(w,i)));
        this.receipts=mandate.receipts.map(r=>JSON.stringify(r));
      }
    }catch(error){this.close();throw error;}
  }

  private initialize(){
    this.db.exec(`
      CREATE TABLE head (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, version INTEGER NOT NULL,
        revision INTEGER NOT NULL, updated INTEGER NOT NULL, works INTEGER NOT NULL, receipts INTEGER NOT NULL, cursors INTEGER NOT NULL, baseline TEXT
      ) STRICT;
      CREATE TABLE state (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE work (pos INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL) STRICT;
      CREATE TABLE cursor (pos INTEGER PRIMARY KEY REFERENCES work(pos), value TEXT NOT NULL) STRICT;
      CREATE TABLE receipt (
        pos INTEGER NOT NULL, version INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(pos,version)
      ) STRICT;
      PRAGMA user_version=1;
    `);
  }

  private current(){
    const row=this.db.prepare("SELECT id,version,revision,updated,works,receipts,cursors,baseline FROM head WHERE singleton=1").get();
    if(!row || row.baseline!==this.baseline)throw new Error("Mandate source changed. Reconcile the committed snapshot before continuing.");
    return row as Head;
  }

  private transaction<T>(write:boolean,fn:()=>T){
    this.db.exec(write?"BEGIN IMMEDIATE":"BEGIN");
    try{
      const result=fn();
      this.db.exec("COMMIT");
      return result;
    }catch(error){
      if(this.db.isTransaction)this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private read(){
    return this.transaction(false,()=>{
      return decodeCommitted(this.db,this.current());
    });
  }

  persisted(){return this.read().mandate;}

  committedVersion(){
    const head=this.current();
    if(!this.head || !isDeepStrictEqual({...head},{...this.head}))
      throw new Error("Committed mandate changed. Reload before serving results.");
    return head.version;
  }

  resultsAt(version:number){
    const {head,mandate}=this.read();
    if(head.version!==version)throw new Error("Committed mandate changed during read.");
    return mandate;
  }

  compatibilitySnapshot(){
    const {head,mandate}=this.read();
    const json=JSON.stringify(mandate);
    return {id:head.id,version:head.version,baseline:head.baseline,sha256:digest(json),json};
  }

  save(m:Mandate,progress?:readonly Work[]):Write{
    const old=this.head,rev=m.revisions.at(-1)!.version;
    if(old && (m.id!==old.id || rev<old.revision || m.receipts.length<old.receipts || m.work.length<old.works))
      throw new Error("Refusing to discard committed mandate history");
    const next:Head={id:m.id,version:(old?.version??0)+1,revision:rev,updated:m.updated,
      works:m.work.length,receipts:m.receipts.length,cursors:old?.cursors??0,baseline:this.baseline};
    const dirty:Frozen[]=[];
    let fast=!!(progress?.length && old && rev===old.revision && old.works===next.works &&
      old.receipts===next.receipts && this.fields.get("status")===JSON.stringify(m.status));
    if(fast)for(const w of progress!){
      const prior=this.work.get(w.id);
      if(!prior || m.work[prior.pos]!==w || w.revision!==rev){fast=false;break;}
      const part=splitWork(w,prior.pos);
      if(part.body!==prior.body){fast=false;break;}
      if(part.cursor!==prior.cursor)dirty.push(part);
    }
    const fields=fast?this.fields:state(m);
    const receipts=fast?this.receipts:m.receipts.map(r=>JSON.stringify(r));
    const rows=fast?dirty:m.work.map(splitWork);
    const stats:Write={version:next.version,logicalBytes:Buffer.byteLength(JSON.stringify(next)),
      mode:!old?"import":fast?"cursor":"state",cursors:0,receipts:0};
    this.transaction(true,()=>{
      if(!old)this.initialize();
      else {
        const current=this.current();
        if(current.version!==old.version || current.id!==old.id || current.revision!==old.revision)
          throw new Error("Stale mandate writer. Reload and reconcile before continuing.");
      }
      if(!fast){
        const put=this.db.prepare("INSERT INTO state VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value");
        for(const [key,value] of fields)if(this.fields.get(key)!==value){
          put.run(key,value);stats.logicalBytes+=Buffer.byteLength(key)+Buffer.byteLength(value);
        }
        for(const key of this.fields.keys())if(!fields.has(key))this.db.prepare("DELETE FROM state WHERE name=?").run(key);
        const append=this.db.prepare("INSERT INTO receipt(pos,version,value) VALUES(?,?,?)");
        receipts.forEach((value,i)=>{
          const prior=this.receipts[i];
          if(value===prior)return;
          if(prior && JSON.parse(prior).id!==m.receipts[i].id)throw new Error("Receipt identity changed");
          append.run(i,next.version,value);stats.receipts++;
          stats.logicalBytes+=16+Buffer.byteLength(value);
        });
      }
      const saveWork=fast?undefined:this.db.prepare("INSERT INTO work VALUES(?,?,?) ON CONFLICT(pos) DO UPDATE SET value=excluded.value");
      const saveCursor=this.db.prepare("INSERT INTO cursor VALUES(?,?) ON CONFLICT(pos) DO UPDATE SET value=excluded.value");
      for(const part of rows){
        const prior=this.work.get(part.id);
        if(prior && prior.pos!==part.pos || !prior && part.pos<(old?.works??0))throw new Error("Work identity changed");
        if(!prior || part.body!==prior.body){
          saveWork!.run(part.pos,part.id,part.body);
          stats.logicalBytes+=8+Buffer.byteLength(part.id)+Buffer.byteLength(part.body);
        }
        if(part.cursor!==(prior?.cursor??"{}")){
          if(part.cursor==="{}"){
            this.db.prepare("DELETE FROM cursor WHERE pos=?").run(part.pos);
            next.cursors--;
          }else{
            if(!prior || prior.cursor==="{}")next.cursors++;
            saveCursor.run(part.pos,part.cursor);
          }
          stats.cursors++;
          stats.logicalBytes+=8+Buffer.byteLength(part.cursor);
        }
      }
      if(old)this.db.prepare("UPDATE head SET version=?,revision=?,updated=?,works=?,receipts=?,cursors=? WHERE singleton=1")
        .run(next.version,rev,next.updated,next.works,next.receipts,next.cursors);
      else this.db.prepare("INSERT INTO head VALUES(1,?,?,?,?,?,?,?,?)")
        .run(next.id,next.version,rev,next.updated,next.works,next.receipts,next.cursors,next.baseline);
    });
    this.fields=fields;
    this.receipts=receipts;
    this.head=next;
    for(const part of rows)this.work.set(part.id,part);
    return stats;
  }

  checkpoint(){return this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();}
  close(){this.db.close();}
}

export function installMandateDatabase(file:string,m:Mandate,source:()=>string|null){
  const baseline=source(),temp=file+"."+randomUUID()+".import";
  const candidate=new MandateDatabase(temp,baseline,true);
  try{
    try{
      candidate.save(m);
      const snapshot=candidate.compatibilitySnapshot();
      if(snapshot.id!==m.id || snapshot.version!==1 || !isDeepStrictEqual(JSON.parse(snapshot.json),JSON.parse(JSON.stringify(m))))
        throw new Error("Invalid ledger import");
      if(candidate.checkpoint()?.busy!==0)throw new Error("Mandate import checkpoint failed");
    }finally{candidate.close();}
    if(source()!==baseline)throw new Error("Mandate source changed during import");
    // Publish only a closed, checkpointed file. A concurrent installation must never be overwritten.
    linkSync(temp,file);
    const dir=openSync(dirname(file),"r");
    try{fsyncSync(dir);}finally{closeSync(dir);}
  }finally{unlinkSync(temp);}
  return new MandateDatabase(file,baseline);
}
