import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import type { Mandate } from "../../shared/agency.ts";
import { digest, installMandateDatabase, MandateDatabase } from "./mandate-db.ts";

const source=process.env.OMB_VERIFY_MANDATE;
it.runIf(source)("installs an immutable mandate export once and recovers the committed watermark",()=>{
  const content=readFileSync(source!,"utf8");
  const original:Mandate=JSON.parse(content);
  const baseline=digest(content);
  const file=join(tmpdir(),"omb-"+randomUUID()+".sqlite");
  let db:MandateDatabase|undefined;
  try{
    db=installMandateDatabase(file,original,()=>digest(readFileSync(source!,"utf8")));
    const first=db.compatibilitySnapshot();
    expect(first.baseline===baseline && first.version===1).toBe(true);
    expect(isDeepStrictEqual(JSON.parse(first.json),original)).toBe(true);
    expect(db.save(original)).toMatchObject({receipts:0,cursors:0,version:2});
    db.close();db=undefined;
    db=new MandateDatabase(file,baseline);
    const next=db.compatibilitySnapshot();
    expect(next.version).toBe(2);
    expect(next.sha256===first.sha256 && isDeepStrictEqual(db.persisted(),original)).toBe(true);
    const audit=new DatabaseSync(file,{readOnly:true});
    try{
      expect(audit.prepare("SELECT count(*) AS n FROM receipt").get()?.n).toBe(original.receipts.length);
      expect(audit.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    }finally{audit.close();}
    expect(digest(readFileSync(source!,"utf8"))===baseline).toBe(true);
  }finally{
    db?.close();
    for(const suffix of ["","-wal","-shm","-journal"])if(existsSync(file+suffix))unlinkSync(file+suffix);
  }
},30_000);
