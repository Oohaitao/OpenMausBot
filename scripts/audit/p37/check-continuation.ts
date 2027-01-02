/** Verify the opening request itself, after the previous day's due alert moved into the wake. */
import {join} from "node:path";
import {existsSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,read,repo,store} from "../p36/site.ts";
import {root} from "./entry.ts";
import {grid,seconds,spans,prefix,dayKey} from "./practice.ts";

const folder=join(repo,".git/p37"),rows=[];
for(const [index,date] of grid.days.entries()){
  const next=grid.days[index+1],ranges=spans(date);
  if(!next || !ranges.length || !spans(next).length)continue;
  const {start,end}=ranges.at(-1)!;
  if(end!==spans(next)[0].start)continue;
  const today=seconds(date.day),key=prefix(end,1),path=join(folder,key+"-d0");
  if(!existsSync(join(path,"decision.json")))continue;
  const result=read(join(path,"decision.json"));
  const actual=read(join(path+"-"+result.attempt,"call-0.request"));
  const input=JSON.parse(actual.body.messages[1].content),r=input.replay;
  const yesterday=(n:number)=>read(join(folder,prefix(today,n),start+".json")).path;
  const first=yesterday(1),repeat=yesterday(2),state=first.finalState;
  const check=read(join(folder,prefix(today,2),"review-check.json"));
  const clean=(p:Record<string,unknown>|null)=>{
    if(!p)return null;
    return Object.fromEntries(Object.entries(p).filter(([k,v])=>!["signedBy","receipt","by","plan","uses"].includes(k) &&
      !(k==="exit" && v===Date.parse("9999-12-31T23:58:00Z")/1000)));
  };
  ensure(actual.request===hash(actual.body) && input.observedAt===end && r.patrol && first.end===end &&
      r.event===(state.deferred??"patrol") && r.cash===state.cash && r.equity===state.equity &&
      same(r.monitor,state.monitor) && same(r.previous,state.previous.map(clean)) &&
      same(r.position,clean(state.position)) && same(r.pending,clean(state.pending)) &&
      same(r.originalThesis,state.origin) && result.prior===check.after &&
      !input.liveMode.enabled && input.liveMode.authority==="none","Wrong opening or existing protection");
  const out={day:dayKey(end),start:end,primary:first.final,repeat:repeat.final,firstInput:actual.request,
    beforeWake:hash(state),atWake:result.result.before,consumed:state.deferred,carried:!!r.position,
    protection:!!r.position?.stop,pending:!!r.pending,watch:!!r.monitor,methods:check.after,
    differentEquity:first.finalState.equity!==repeat.finalState.equity};
  rows.push(out);
  if(process.argv[2]==="publish")store(join(root,"days",dayKey(end)+"-carry.json"),out);
}
ensure(rows.length,"Missing cross-day decision");
console.log(rows.length,rows.at(-1)!.day,rows.filter(r=>r.differentEquity).length,"distinct equity pairs");
