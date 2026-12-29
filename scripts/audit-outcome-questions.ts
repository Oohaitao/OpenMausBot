// Read the current committed state of a cohort. The optional window selects
// questions by creation time, never an invented historical disposition.
import {auditSource} from "../server/agency/audit-source.ts";
import {questionDisposition} from "../server/agency/outcome.ts";
import {proofHash} from "../server/agency/independence.ts";

function run(){
  const args=process.argv.slice(2);
  const cases=args[0]==="--cases";
  if(cases)args.shift();
  const file=process.env.OMB_L4_AUDIT_DB;
  const [start,end]=args.map(value=>value.endsWith("Z")?Date.parse(value):NaN);
  if(!file || args.length && (args.length!==2 || !(start<end))){
    console.error("Set OMB_L4_AUDIT_DB and use [--cases] [FROM_UTC_Z UNTIL_UTC_Z]");
    process.exitCode=2;
    return;
  }
  const {mandate:m,original:read,version}=auditSource(file);
  const rows=m.questions.filter(q=>q.event.startsWith("outcome:") && (!args.length || q.at>=start && q.at<end))
    .map(q=>{
      const status=questionDisposition(m,q,undefined,undefined,{read});
      return {key:proofHash([m.id,q.id]),review:status.review && proofHash([m.id,status.review]),
        kind:status.kind,canClose:status.canClose,reason:status.reason};
    });
  const counts=(keys:string[])=>{
    const result:Record<string,number>={};
    for(const key of keys)result[key]=(result[key]??0)+1;
    return result;
  };
  console.log(JSON.stringify({version,createdFrom:args[0],createdBefore:args[1],questions:rows.length,
    eligible:rows.filter(r=>r.canClose).length,kinds:counts(rows.map(r=>r.kind)),
    reasons:counts(rows.map(r=>r.reason)),cases:cases?rows:undefined},null,2));
}

try{run();}catch{
  console.error("Unable to verify the committed ledger. Check access and integrity.");
  process.exitCode=1;
}
