/** Locked exercise across one exchange midnight. Stop and restart with sealed provider receipts. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,read,sha,store} from "../p36/site.ts";
import {lock} from "../p36/receipt.ts";
import {clock,step,trading} from "./clock.ts";
import {directory,root,setup,start} from "./entry.ts";

const file=join(root,"clock-probe.json"),name="clock-probe";
const midnight=start+86400;
const ranges=[{start:midnight-3600,end:midnight},{start:midnight,end:midnight+3600}];
const folder=directory(name);
const h=clock();
try{
  const binding=await h.binding(),s=setup(binding);
  const files=Object.fromEntries(["clock.ts","entry.ts","access.py","daily.py","clock_host.py",
    "coverage_grid.py","coverage.json","registration.json","increment-1.json","memory.ts","../p36/plans.py",
    "../p36/contract.json"].map(f=>[f,sha(join(root,f))]));
  const plan={name,row:"P3.7-02",run:hash([name,files]),ranges,policy:s.frame.version,lock:lock(s),
    route:s.site.route,guide:hash(trading),files,prior:[],budget:{calls:40,tokens:850000,timeoutMs:240000,output:2600},
    handling:"Eight UTC patrols, all intraperiod wakes. Restart after the second sealed decision. No memory write or trade requirement. No scoring."};
  if(process.argv[2]==="register"){
    store(file,plan);
    console.log("Registered",plan.run);
  }else{
    ensure(same(plan,read(file)),"Registration drift");
    let i=0,carry:string|undefined,stop=false;
    for(const range of ranges){
      let p=await h.open(range);
      ensure(!carry || carry===p.initial,"Midnight state mismatch");
      while(p.event){
        const {next,saved,reused}=await step(h,plan,p,name+"-d"+i,1,[]);
        console.log(JSON.stringify({i,at:p.now,wake:p.event.kind,action:saved.result.decision.action,
          calls:saved.spent.calls,tokens:saved.spent.tokens,tools:saved.tools,events:saved.result.events.map(
            (e:{type:string})=>e.type),reused}));
        i++;
        p=next;
        if(i===2){
          store(join(folder,"restart.json"),{i,input:hash(p),state:p.proof});
          if(process.argv[2]==="interrupt"){stop=true;break;}
        }
      }
      if(stop)break;
      const result=await h.finish(p);
      store(join(folder,range.start+".json"),result);
      carry=result.final;
      console.log("Checked",result.marks.length,"minutes,",result.patrols.length,"patrols");
    }
    if(!stop)store(join(folder,"complete.json"),{count:i,carry});
  }
}finally{await h.close();}
