/** The historical daily runner is retained only to verify its archived receipts. */
import {spawnSync} from "node:child_process";
import {join} from "node:path";

const args=process.argv.slice(2);
if(!(args.length===1 && args[0]==="A" || args.length===2 && args[0]==="B" && /^A-\d+$/.test(args[1]))){
  console.error("Usage: node scripts/audit/p37/train.ts A | B A-<verified-run>");
  process.exitCode=2;
}else{
  const result=spawnSync("/opt/openmausbot/quant/.venv/bin/python",
    ["-B",join(import.meta.dirname,"continuous/run.py"),...args],{stdio:"inherit"});
  process.exitCode=result.status??1;
}
