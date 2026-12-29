// Inspect by default. --recover is pinned to the verified live and committed evidence.
import { inspectRecovery } from "./mandate-recovery.ts";

function check(value:unknown,message:string):asserts value {
  if(!value)throw Error(message);
}
async function main(){
  const args=process.argv.slice(2),apply=args[0]==="--recover";
  check(!args.length || args.length===1 && args[0]==="--check" ||
    apply && args.length===2 && /^[a-f0-9]{64}$/.test(args[1]),"Use --check or --recover <plan digest>");
  if(apply)check(process.getuid?.()===0,"Use the authenticated system administrator console");
  const {head,counts,originals,plan,commit}=await inspectRecovery(apply);
  console.log(JSON.stringify({mode:apply?"recover":"check",version:head.version,...counts,originals,plan}));
  if(apply && counts.added)await commit(args[1]);
}
main().catch(e=>{
  console.error(e instanceof Error && /^[A-Za-z .:-]+$/.test(e.message)?e.message:"Recovery halted. Check service state and retained evidence.");
  process.exitCode=1;
});
