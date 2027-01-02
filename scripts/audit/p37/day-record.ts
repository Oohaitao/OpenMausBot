/** Post-close views only. No model-facing comparison before the repeat is sealed. */
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,read,repo,store} from "../p36/site.ts";
import {directory,python,pythonEnv,root} from "./entry.ts";
import {prefix,seconds,spans,type DateRow,type Practice} from "./practice.ts";

export type Action={action:string;thesis:string;counter:string;claim:string;change:string;
  uses?:{ref:string;use:string;reason:string}[];next?:{at:string;any?:object[]};quantity?:string;
  version?:number;stop?:string;worst?:string;plan?:{side:string;quantity:string;trigger:unknown;
    worst:string;stop:string;take?:string;expires:string;exit?:string}};
export type Outcome={kind:string;at:number;side?:string;exit?:string;entered?:number;reason?:string;
  netPct?:number;feePct?:number;originalProtection?:{status:string;actualMinusOriginalPct?:number;unknownFunding?:boolean}};
export type Settlement={start:number;end:number;summary:{minutes:number;patrols:number;fills:number;ambiguous:number;
    unpricedFunding:number;netPct:number;feePct:number;slippagePct:number;drawdownPct:number;heldCloses:number;proof:string};
  tape:number[][];outcomes:Outcome[];unresolved:{held:boolean;pending:boolean;alert:boolean;deferred:string}};
export type Decision={ref:string;at:number;patrol:boolean;wake:string;monitored:number[];decision:Action;
  receipt:string;consulted:Record<string,string>;events:{type:string;at:number;reason?:string}[];rejected:number};
export type DayBook={proof:Practice["proof"];rows:Decision[];paths:Settlement[]};
export function book(date:DateRow,p:Practice):DayBook{
  const {day,round}=p.proof;
  const dir=directory(prefix(day,round));
  ensure(seconds(date.day)===day && same(p.proof,read(join(dir,"sealed.json"))) && p.proof.grid===date.grid &&
    p.proof.market===date.availableVersion && p.proof.minutes===date.coverage.available &&
    p.proof.decisions===hash(p.decisions) && same(p.proof.paths,p.paths.map(v=>hash(v))),"Wrong sealed day");
  const paths:Settlement[]=JSON.parse(execFileSync(python,[join(root,"day_close.py"),String(day),String(round)],
    {cwd:repo,env:pythonEnv,encoding:"utf8",timeout:60000,stdio:["pipe","pipe","pipe"],maxBuffer:32000000}));
  ensure(same(paths.map(({start,end})=>({start,end})),spans(date)) &&
    paths.reduce((n,s)=>n+s.summary.minutes,0)===p.proof.minutes,"Incomplete settlement");
  const rows:Decision[]=p.decisions.map((r,i)=>{
    const item=r.result,t=item.trigger;
    return {ref:"d"+(i+1),at:t.at,patrol:t.patrol,wake:t.kind,monitored:item.monitored.map((m:{at:number})=>m.at),
      decision:item.decision,receipt:item.receipt,consulted:r.data.consulted,rejected:r.attempt,
      events:item.events.map(({at,type,reason}:{at:number;type:string;reason?:string})=>({at,type,...reason && {reason}}))};
  });
  store(join(dir,"outcomes.json"),paths);
  return {proof:p.proof,rows,paths};
}

export type EventAt={at:number;wake:string;row:Decision;continued:boolean};
export function atPatrol(d:DayBook){
  const at=new Map<number,EventAt>();
  for(const row of d.rows){
    if(row.patrol)at.set(row.at,{at:row.at,wake:"patrol",row,continued:false});
    for(const t of row.monitored){
      ensure(!at.has(t) && row.decision.action==="wait" && row.decision.next?.any?.length,
        "Missing conditional wait");
      at.set(t,{at:t,wake:"patrol",row,continued:true});
    }
  }
  ensure(at.size===d.paths.reduce((n,s)=>n+s.summary.patrols,0),"Missing patrol");
  return at;
}
export function actionFields(a:Action){
  const plan=a.plan;
  return {action:a.action,side:plan?.side,entry:plan?.trigger,quantity:plan?.quantity??a.quantity,
    worst:plan?.worst??a.worst,stop:plan?.stop??a.stop,take:plan?.take,expires:plan?.expires,
    exit:plan?.exit,review:a.next};
}
export function changes(a:Action,b:Action){
  const x=actionFields(a),y=actionFields(b);
  return (Object.keys(x) as (keyof typeof x)[]).filter(k=>!same(x[k],y[k]));
}
export const signed=(r:Decision)=>!["pass","observe","wait"].includes(r.decision.action);
export function compare(primary:DayBook,replay:DayBook){
  ensure(primary.proof.round===1 && replay.proof.round===2 && primary.proof.day===replay.proof.day &&
    primary.proof.market===replay.proof.market && same(primary.proof.start,replay.proof.start) &&
    primary.proof.grid===replay.proof.grid,"Invalid pair");
  const left=atPatrol(primary),right=atPatrol(replay);
  ensure(same([...left.keys()],[...right.keys()]),"Patrol coverage changed");
  const index=(d:DayBook)=>{
    const mapped=new Map<string,EventAt>();
    for(const [t,v] of atPatrol(d))mapped.set(t+"/patrol",v);
    for(const row of d.rows)if(!row.patrol){
      const key=row.at+"/"+row.wake;
      ensure(!mapped.has(key),"Duplicate same-clock wake");
      mapped.set(key,{at:row.at,wake:row.wake,row,continued:false});
    }
    return mapped;
  };
  const a=index(primary),b=index(replay);
  const keys=[...new Set([...a.keys(),...b.keys()])].sort((x,y)=>parseInt(x)-parseInt(y) ||
    Number(y.endsWith("/patrol"))-Number(x.endsWith("/patrol")));
  let diverged=false,exposure=false;
  const pairs=keys.map(k=>{
    const l=a.get(k),r=b.get(k),event=(l??r)!;
    const changesHere=l && r?changes(l.row.decision,r.row.decision):["wake"];
    const first=!!changesHere.length && !diverged;
    const executionChanged=!!changesHere.some(c=>c!=="review") &&
      (!!l && signed(l.row) || !!r && signed(r.row));
    const differentPath=exposure;
    diverged ||= first;
    exposure ||= executionChanged;
    const handle=(side?:EventAt)=>side?{ref:side.row.ref,continued:side.continued}:null;
    return {at:event.at,wake:event.wake,primary:handle(l),repeat:handle(r),changed:changesHere,first,
      differentPath,executionChanged,only:l && r?null:l?"primary":"repeat"};
  });
  return {first:pairs.find(p=>p.first)??null,firstExecution:pairs.find(p=>p.executionChanged)??null,pairs};
}

export function reviewRecord(current:DayBook,original?:DayBook){
  const {rows,paths,proof}=current;
  ensure(proof.round===1?!original:!!original,"Invalid review phase");
  const paired=original && compare(original,current);
  const decisions=rows.map(r=>{
    const a=r.decision;
    return {ref:r.ref,at:r.at,wake:r.wake,action:a.action,thesis:a.thesis,counter:a.counter,change:a.change,
      ...a.uses?.length && {uses:a.uses},...a.plan && {plan:a.plan},...a.stop && {stop:a.stop},
      ...a.quantity && {quantity:a.quantity},...a.next && {next:a.next},
      ...r.rejected>0 && {rejected:r.rejected},...r.events.length && {events:r.events}};
  });
  const intervalFacts=paths.map(({start,end,summary,tape,outcomes,unresolved})=>{
    const {proof:_digest,...facts}=summary;
    return {start,end,facts,tape,outcomes,unresolved};
  });
  const contrast=paired && original?{first:paired.first,firstExecution:paired.firstExecution,
    primaryOutcomes:original.paths.map(p=>p.outcomes),
    common:paired.pairs.filter(p=>!p.only && p.changed.length).map(p=>{
      const row=original.rows[Number(p.primary!.ref.slice(1))-1];
      return [p.at,p.repeat!.ref,p.changed,row.decision.action,row.decision.plan?.side??null,p.differentPath];
    }),primaryOnly:paired.pairs.filter(p=>p.only==="primary").length,
    repeatOnly:paired.pairs.filter(p=>p.only==="repeat").length}:undefined;
  return {cutoff:proof.day+86400,availableMinutes:proof.minutes,
    scope:"Intervals after gaps restart independently. Each tape row = [start,end,open,high,low,close,volume,delta,net equity change in percentage points]. All percentages refer to interval starting equity. Estimated trades only. Slippage included in net. Funding is unavailable. A surviving position is marked to market. Only count resolved original protection comparisons. Carried trades show only today's contribution.",
    intervals:intervalFacts,decisions,...contrast && {contrast}};
}
