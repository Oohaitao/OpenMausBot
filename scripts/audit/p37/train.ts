import {join} from "node:path";
import {ensure,hash,read,sha,store} from "../p36/site.ts";
import {root} from "./entry.ts";
import {dailyReview} from "./close-review.ts";
import {registrationPath} from "./practice.ts";
import {run} from "./practice-run.ts";

if(process.argv[2]==="register"){
  const files=Object.fromEntries(["day-record.ts","day_close.py","check_cash.py","close-review.ts",
    "check-receipts.ts","practice-run.ts","practice.ts","daily-1-worker.json",
    "../../../server/agency/training-experience.ts","../../../server/agent-experience.ts"].map(f=>[f,sha(join(root,f))]));
  store(join(root,"daily-1-review.json"),{run:read(registrationPath).run,guide:hash(dailyReview),files,
    boundary:"The closed review sees only the executed interval and its sealed evidence. Compare against the first round only after repeat decisions are sealed. Revision requires verified same-owner receipts.",
    handling:"Only current decision references. Keep all rounds. Withhold unsupported lessons and never replace an unknown write."});
}else{
  ensure(!process.argv[2] || process.argv[2]==="first","Invalid practice command");
  await run(process.argv[2]?1:undefined);
}
