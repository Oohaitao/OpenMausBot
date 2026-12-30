// Read-only engineering diagnostics. The whole-window audit and the independent
// financial gates are separate. No record from this report can authorize use.
import {independentTasks,proofHash,type TaskIdentity} from "../../../server/agency/independence.ts";
import type {MethodSample} from "../../../server/agency/method-proof.ts";
import type {FrozenComparison} from "../../../server/agency/quality-comparison.ts";

type Reason="unregistered"|"invalid"|"failed"|"pending"|"noMethod"|"ambiguous"|"unverified"|"unsettled"|"incomplete";
type Metrics={tokens:number|null;usdHex:string|null;elapsedMs:number;tools:number;memoryCalls:number;
  failures:number;manual:number;duplicates:number;recurrences:number;accepted:boolean;negative:boolean;quality:boolean;
  freshCounterexample:boolean};
type Unbound={key:string;status:"unregistered"|"invalid"|"failed"|"pending"|"compared";reason:Reason;
  group:string|null;binding:null;metrics:null};
export type Trial={key:string;status:"compared";reason:"bound";binding:string;group:string;metrics:Metrics;who:TaskIdentity;
  method:Pick<MethodSample,"method"|"version"|"signature"|"criterion"|"job"|"input"|"observation"|"start"|"end"|"cutoff"> &
    {at:number;seal:string};
  cost:Pick<FrozenComparison,"input"|"group"|"from"|"until"|"required"|"report"|"view"> &
    {at:number;seal:string;snapshot:string;settledAt:number}};
export type Entry=Unbound|Trial;
const ordered=(a:string,b:string)=>a<b?-1:a>b?1:0;
const natural=(x:unknown):x is number=>typeof x==="number" && Number.isSafeInteger(x) && x>=0;
function ensure(ok:unknown):asserts ok {if(!ok)throw Error("Unverified cohort evidence");}

function signature(t:Trial){
  const {method,version,signature,criterion}=t.method;
  return proofHash([method,version,signature,criterion,t.cost.group,t.cost.required]);
}

function independent(x:Trial,y:Trial){
  const [a,b]=x.who.started<=y.who.started?[x,y]:[y,x];
  const p=a.method,q=b.method,u=a.cost,v=b.cost;
  const nextInput=Math.min(q.start,v.from);
  return a.who.mandate===b.who.mandate && a.who.roots.length>0 && b.who.roots.length>0 &&
    (!a.who.origin || (a.who.origin!==b.who.origin && a.who.origin!==b.who.work)) &&
    independentTasks(a.who,b.who,p.at) && independentTasks(a.who,b.who,u.at) &&
    p.input!==q.input && p.input!==v.input && u.input!==q.input &&
    ![p.observation,u.snapshot].some(k=>k===q.observation || k===v.snapshot) &&
    p.job!==q.job && p.seal!==q.seal &&
    p.end<=nextInput && Math.max(p.at,u.settledAt)<=nextInput*1000 &&
    u.seal!==v.seal && u.view!==v.view && u.report!==v.report && u.input!==v.input &&
    u.until<=nextInput && u.settledAt<b.who.started && a.binding!==b.binding;
}

function sound(t:Trial){
  const {method:m,cost:c,who:w}=t;
  return !!t.group && [m.at,m.start,m.end,m.cutoff,c.at,c.from,c.until,c.settledAt,w.started].every(natural) &&
    m.start<m.end && m.end<=m.cutoff && m.cutoff*1000<=Math.min(m.at,c.at) && w.started<=Math.min(m.at,c.at) &&
    c.from<c.until && c.at<c.until*1000 && c.settledAt>=c.until*1000;
}

// Selection deliberately has no dependency on costs, quality, method stance,
// return or verdict. Committing a pair reserves both of its windows and roots.
export function chronologicalPairs(items:Trial[]){
  ensure(new Set(items.map(t=>t.key)).size===items.length && new Set(items.map(t=>t.who.work)).size===items.length);
  const waiting:Trial[]=[],selected:Trial[]=[],pairs:[Trial,Trial][]=[];
  for(const b of items.toSorted((a,b)=>a.who.started-b.who.started || ordered(a.who.work,b.who.work))){
    if(!sound(b))continue;
    const reserved=selected.filter(t=>t.group===b.group);
    const i=waiting.findIndex(a=>a.group===b.group && signature(a)===signature(b) && independent(a,b) &&
      reserved.every(t=>independent(t,a) && independent(t,b)));
    if(i<0){waiting.push(b);continue;}
    const a=waiting.splice(i,1)[0];
    pairs.push([a,b]);
    selected.push(a,b);
  }
  return pairs;
}

function dollars(hex:string|null){
  if(hex==null)return null;
  ensure(/^[0-9a-f]{16}$/.test(hex));
  const value=Buffer.from(hex,"hex").readDoubleBE();
  ensure(value>=0 && Number.isFinite(value));
  return value;
}
const delta=(x:number|null,y:number|null)=>x==null || y==null?null:x-y;
export function pairProgress(a:Trial,b:Trial){
  const x=a.metrics,y=b.metrics;
  const changes={tokens:delta(x.tokens,y.tokens),reportedUsd:delta(dollars(x.usdHex),dollars(y.usdHex)),
    elapsedMs:x.elapsedMs-y.elapsedMs,tools:x.tools-y.tools,memoryCalls:x.memoryCalls-y.memoryCalls,
    failures:x.failures-y.failures,manual:x.manual-y.manual,duplicates:x.duplicates-y.duplicates,
    recurrences:x.recurrences-y.recurrences};
  const negative=x.negative || y.negative || !x.quality || !y.quality || changes.tokens===0 ||
    Object.values(changes).some(d=>d!=null && d<0);
  const complete=x.accepted && y.accepted && y.freshCounterexample &&
    [x,y].every(m=>[m.tokens,m.elapsedMs,m.tools,m.memoryCalls,m.failures,m.manual,m.duplicates,m.recurrences].every(natural)) &&
    Object.values(changes).every(Number.isFinite);
  return {...changes,verdict:negative?"negative":!complete?"pending":"positive",
    freshCounterexample:y.freshCounterexample,methodAccepted:x.accepted && y.accepted};
}

export function groupProgress(items:Entry[]){
  ensure(items.length && items[0].group && items.every(t=>t.group===items[0].group) &&
    new Set(items.map(t=>t.key)).size===items.length);
  const eligible=items.filter((t):t is Trial=>t.reason==="bound");
  const pairs=chronologicalPairs(eligible);
  const results=pairs.map(([a,b])=>pairProgress(a,b));
  const positive=results.filter(t=>t.verdict==="positive").length;
  const negative=results.filter(t=>t.verdict==="negative").length;
  const byMethod=new Map<string,number>();
  pairs.forEach(([first],i)=>{
    const k=signature(first);
    byMethod.set(k,(byMethod.get(k)??0)+Number(results[i].verdict==="positive"));
  });
  const remaining=Math.max(0,2-Math.max(0,...byMethod.values()));
  return {candidates:items.length,bound:eligible.length,pairs:pairs.length,unpaired:eligible.length-2*pairs.length,
    negative,positive,pending:pairs.length-negative-positive,remaining,results,
    improved:!remaining && byMethod.size===1 && items.length===2*positive};
}

// A group can show progress while an invalid registration is unassignable.
// Never count a completed window by dropping that candidate or a losing group.
export function completeGroups(groups:ReturnType<typeof groupProgress>[],candidates:number,accounted:boolean){
  return accounted && groups.reduce((n,g)=>n+g.candidates,0)===candidates && groups.every(g=>g.improved)
    ?groups.length:0;
}
