// Read the Home-Intel deployment and the committed projection separately.
// No credential, receipt, product, owner, message, access URL or raw error is printed.
import {lstatSync,readdirSync} from "node:fs";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {auditSource,type AuditSource} from "../../server/agency/audit-source.ts";
import {liveDeliveryView} from "../../server/agency/delivery-proof.ts";
import {canMutateInvestmentPortfolio} from "../../server/agency/department-policy.ts";
import {evidenceReader} from "../../server/agency/evidence-domain.ts";
import {canonicalTargets,decimalEqual,heldPosition,positionEffect,positionTarget,validDecimal} from "../../server/agency/intent.ts";
import {readCommittedMandate} from "../../server/agency/mandate-db.ts";
import {modelAllowed} from "../../server/agency/model-policy.ts";
import {evaluateMonitorPolicy} from "../../server/agency/monitor-policy.ts";
import {resultPage,timelineQuery} from "../../server/agency/result-view.ts";
import {boundRole,ROLE_IDS,type RoleBot} from "../../server/agency/role-bindings.ts";
import type {DecisionTimeline,LiveDeliveryView,LiveNoticeItem,Mandate,Observation,Summary} from "../../shared/agency.ts";

const base="/var/lib/openmausbot/.openmausbot/mandates";
const local="http://127.0.0.1:8799/api/";
function check(ok:unknown):asserts ok {if(!ok)throw Error("Unverified site evidence");}
async function get<T>(url:string,optional=false){
  const response=await fetch(url,{method:"GET",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(15000)});
  const raw=await response.arrayBuffer();
  check(response.status===200 || optional && response.status===404);
  const value=response.ok?JSON.parse(Buffer.from(raw).toString("utf8")) as T:undefined;
  check(!response.ok || value && typeof value==="object" && !Array.isArray(value));
  return {status:response.status,bytes:raw.byteLength,value};
}
function sourceFile(){
  const names=readdirSync(base).filter(s=>s.endsWith(".sqlite"));
  check(names.length===1 && /^[0-9a-f-]{36}\.sqlite$/.test(names[0]));
  const file=join(base,names[0]),stat=lstatSync(file);
  check(stat.isFile() && stat.nlink===1 && process.env.OMB_L4_AUDIT_DB===file);
  return file;
}

// F3 is an existing historical rejection followed by a separately verified
// close. Map the persisted signed targets to effects without dispatching.
function originalIntents({mandate:m,original}:AuditSource) {
  const samples=m.views.filter(v=>v.intent && v.at>=Date.parse("2026-12-28T05:48:02Z") &&
    v.at<Date.parse("2026-12-28T14:23:58.914Z")).map(v=>{
      const targets=v.intent!.targets,t=targets[0];
      check(targets.length===1 && v.snapshot && t.quantity!=null);
      const obs=original<Observation>(v.snapshot);
      const {actual}=heldPosition(obs,t.product);
      return {v,t,obs,actual,effect:positionEffect(actual,t.quantity)};
    });
  const reverses=samples.filter(r=>r.effect==="reverse"),closes=samples.filter(r=>r.effect==="close");
  check(reverses.length===1 && closes.length===1);
  const [a]=reverses,[b]=closes;
  const account=a.obs.accountGrant?.account_id;
  check(a.v.at<b.v.at && a.t.product===b.t.product && a.v.revision===b.v.revision &&
    a.obs.scope.pool===b.obs.scope.pool && Number.isSafeInteger(account) && Number(account)>0 &&
    account===b.obs.accountGrant?.account_id &&
    decimalEqual(a.actual,b.actual));
  const reverseRejected=!positionTarget.safeParse({...a.t,intent:"close"}).success &&
    a.v.risk?.orders_sent===0 && a.v.execution?.status==="REJECTED" &&
    a.v.execution.reason==="LOSS_BOUND_OR_EXIT_MISSING" && a.v.execution.orders.length===0;
  const zero=canonicalTargets(b.obs,[{...b.t,intent:"close"}])[0];
  const orders=b.v.execution?.orders??[],order=orders[0];
  const closeOnly=zero.final==="0" && b.v.execution?.status==="EXECUTED" && orders.length===1 &&
    order.reduce===true && decimalEqual(order.quantity,b.actual.replace(/^-/,"")) &&
    order.side===(b.actual.startsWith("-")?"BUY":"SELL") && !!order.order;
  const feesRecorded=!!order?.fees && !order.feePending && Object.keys(order.fees).length>0 &&
    Object.values(order.fees).every(validDecimal);
  return {reverseRejected,closeOnly,feesRecorded};
}

export function issueCounts(view:LiveDeliveryView){
  const {items,unresolved}=view;
  const sent=items.filter(x=>x.status==="sent").length;
  check(items.length===new Set(items.map(x=>x.event)).size && unresolved===items.length-sent);
  const checked=Number.isSafeInteger(view.checkedAt) && Number(view.checkedAt)>0 && Number(view.checkedAt)<=Date.now();
  return {events:items.length,unresolved,sent,allMarkedSent:checked && view.incomplete===false && !unresolved && sent>0};
}

type Notice=Pick<LiveNoticeItem,"mandate"|"work"|"event"|"at"|"pool"|"business"|"status">;
export function matchingNotices(committed:Notice[],remote:Notice[]){
  const index=new Map(remote.map(n=>[n.event,n]));
  return committed.length===remote.length && index.size===remote.length &&
    new Set(committed.map(n=>n.event)).size===committed.length && committed.every(e=>{
      const n=index.get(e.event);
      return n && n.mandate===e.mandate && n.work===e.work && n.pool===e.pool &&
        n.at===e.at && n.business===e.business && n.status===e.status;
    });
}

export function installedInterfaces(h:{timelineStatus:number;noticesStatus:number;timelineVerified:boolean;
  noticesMatch:boolean;seen:number;expected:number}){
  return h.timelineStatus===200 && h.noticesStatus===200 && h.timelineVerified && h.noticesMatch &&
    h.expected>0 && h.seen===h.expected;
}

async function history(m:Mandate,version:number){
  const path=local+"agency/mandates/"+encodeURIComponent(m.id)+"/";
  const brief=await get<Summary>(path+"brief");
  check(brief.value?.id===m.id && brief.value.current.version===m.revisions.at(-1)?.version);
  const notices=await get<LiveDeliveryView>(local+"agency/live-notices",true);
  const first=await get<DecisionTimeline>(path+"timeline?limit=30",true);
  const scope={owner:m.owner!,watermark:version,listRevision:0};
  let expected=resultPage(m,scope,{limit:30}),pages=0;
  const localFirstBytes=Buffer.byteLength(JSON.stringify(expected));
  const seen=new Set<string>();
  if(first.value){
    let page=first.value;
    for(;;){
      check(++pages<=m.views.length+1 && page.mandate===m.id && page.watermark===version &&
        page.total===expected.total && page.revision===expected.revision &&
        same(page.items,JSON.parse(JSON.stringify(expected.items))) && !!page.cursor===!!expected.cursor);
      for(const row of page.items){check(!seen.has(row.id));seen.add(row.id);}
      if(!page.cursor)break;
      const query=new URLSearchParams({limit:"30",cursor:page.cursor});
      timelineQuery(query);
      expected=resultPage(m,scope,{limit:30,cursor:expected.cursor});
      const next=await get<DecisionTimeline>(path+"timeline?"+query.toString());
      check(next.value);
      page=next.value;
    }
    check(seen.size===first.value.total);
  }
  const remote=notices.value;
  const noticesMatch=!!remote && matchingNotices(liveDeliveryView([m],m.owner!).items,remote.items);
  return {views:m.views.length,expected:expected.total,briefBytes:brief.bytes,localFirstBytes,timelineStatus:first.status,
    liveFirstBytes:first.value?first.bytes:null,pages,seen:seen.size,timelineVerified:!!first.value,
    noticesStatus:notices.status,noticesMatch,notices:remote?issueCounts(remote):null};
}

type Bot=RoleBot & {modelSelection?:{model?:string}};
type Desk={memory?:string;models:{model:string}[];mandates:Summary[];defaults?:{agent:string;model:{model:string}}};

async function roster(m:Mandate){
  const {value:roster}=await get<{bots:Bot[]}>(local+"bots");
  const {value:desk}=await get<Desk>(local+"agency/home");
  check(roster && desk);
  const roles=Object.keys(ROLE_IDS) as (keyof typeof ROLE_IDS)[];
  const members=roles.map(r=>boundRole(roster.bots,r)).filter(b=>b!==undefined);
  const writers=roster.bots.filter(canMutateInvestmentPortfolio);
  const lead=ROLE_IDS.investChief;
  const assigned=desk.mandates.filter(x=>x.id===m.id);
  check(assigned.length===1);
  const expectedLead=writers.length===1 && writers[0].id===lead && desk.defaults?.agent===lead &&
    assigned[0].current.profile.agent===lead && m.revisions.at(-1)?.profile.agent===lead;
  const models=[...members.map(b=>b.modelSelection?.model),desk.defaults?.model.model];
  return {bound:members.length,writers:writers.length,expectedLead,selectedDenied:models.filter(x=>!x || !modelAllowed(x)).length,
    catalog:desk.models.length,catalogDenied:desk.models.filter(x=>!modelAllowed(x.model)).length,
    memoryReady:desk.memory==="ready"};
}

async function health(){
  const {value:monitor}=await get<{services:{id:string;status:string}[]}>(local+"project-monitoring");
  const {value:news}=await get<{state:string;sources:{failures?:number}[]}>(local+"quant/news/health");
  const {value:memory}=await get<{supported:Record<string,boolean>}>(local+"shared-memory/capabilities");
  const {value:sim}=await get<{ok:boolean;feed_healthy:boolean;mark_price_fresh:boolean;depth_fresh:boolean}>(
    "http://127.0.0.1:30090/health");
  check(monitor && news && memory && sim);
  const required=["bot","quant","postgres","clickhouse","redis","worker","newsWorker","signalWorker",
    "factorWorker","memoryWorker","gbrain"];
  const unavailable=required.filter(id=>{
    const rows=monitor.services.filter(r=>r.id===id);
    return rows.length!==1 || rows[0].status!=="available";
  });
  const extra=monitor.services.filter(r=>!required.includes(r.id));
  return {required:required.length,unavailable,otherUnknown:extra.filter(r=>r.status==="unknown").length,
    otherNotConfigured:extra.filter(r=>r.status==="notConfigured").length,
    memoryCapabilities:["recall","remember","forget"].every(k=>memory.supported[k]===true),
    newsSources:news.sources.length,newsFailed:news.sources.filter(s=>s.failures).length,newsCurrent:news.state==="current",
    simFresh:[sim.ok,sim.feed_healthy,sim.mark_price_fresh,sim.depth_fresh].every(v=>v===true)};
}

export async function auditSite(){
  const file=sourceFile(),source=auditSource(file),{version,mandate:m}=source;
  check(m.domain==="investment" && m.owner && file===join(base,m.id+".sqlite"));
  const revision=m.revisions.at(-1)!.version;
  const work=m.work.findLast(x=>x.revision===revision && !x.stage);
  check(work);
  const monitors=evaluateMonitorPolicy({mandate:m,work,candidates:[]}).groups
    .map(({active,interval,overflow})=>({active,interval,overflow}));
  const classify=evidenceReader(m),views=new Map(m.views.map(v=>[v.id,v]));
  const knowledge=m.knowledge.filter(k=>k.state==="committed");
  const liveSources=knowledge.filter(k=>classify(views.get(k.view),k.evidence)==="live").length;
  const committed=issueCounts(liveDeliveryView([m],m.owner));
  const legacyIntents=originalIntents(source);
  const [roles,services,exposed]=await Promise.all([roster(m),health(),history(m,version)]);
  const last=readCommittedMandate(file).head;
  check(sourceFile()===file && last.version===version && last.id===m.id && last.updated===m.updated);
  return {version,revision,services,committed,history:exposed,interfacesReady:installedInterfaces(exposed),
    projection:{roles,legacyIntents,monitors,knowledge:knowledge.length,liveSources}};
}

if(import.meta.main){
  try{
    const installed=process.argv.length===3 && process.argv[2]==="--installed";
    check(installed || process.argv.length===2);
    const result=await auditSite();
    console.log(JSON.stringify(result,null,2));
    if(installed && !result.interfacesReady)process.exitCode=1;
  }catch{
    console.error("Site audit incomplete. Check service access, historical evidence and the committed watermark.");
    process.exitCode=1;
  }
}
