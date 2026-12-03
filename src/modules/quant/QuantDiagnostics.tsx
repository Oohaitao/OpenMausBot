import { useState } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { useQuantQuery,useQuantStream } from "./query";
import { quantHref } from "./location";

const SOURCES = ["engine","research","professional","agent","execution","memory","matching","legacy_execution"] as const;
type LogSource = typeof SOURCES[number];
const LEVELS=["INFO","WARNING","ERROR","SUCCESS"] as const;
type Diagnostic = {
  id: string;
  source: LogSource;
  state: string;
  target_type: string;
  target_id: string;
  observed_at: number;
  error_code: string | null;
  reason: string | null;
  level:typeof LEVELS[number];
  snapshot_id:string|null;
  latency_ms:number|null;
};
const ACCOUNT_LIST = ["accounts"] as const;
type DiagnosticPage={items:Diagnostic[];total:number;groups:Array<{source:LogSource;level:typeof LEVELS[number];count:number}>};
const ITEM_LIST = ["items","groups"] as const;
const NO_LISTS=[] as const;
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

export function QuantDiagnostics() {
  const [accountId, setAccountId] = useState("");
  const [source, setSource] = useState("");
  const [selectedRecord,setSelectedRecord]=useState<{id:string;source:LogSource}|null>(null);
  const [level,setLevel]=useState("");
  const [keyword,setKeyword]=useState("");
  const [search,setSearch]=useState("");
  const [offset,setOffset]=useState(0);
  const [live,setLive]=useState(true);
  const [revision,refresh]=useState(0);
  const [until,setUntil]=useState("");
  const [window, setWindow] = useState(() => ({ days: 1, since: Math.floor(Date.now() / 1000) - 86400 }));
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts", 0, ACCOUNT_LIST);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const query = account ? new URLSearchParams({account_id:String(account.id),since:String(window.since),limit:"25",offset:String(offset),
    ...(source?{source}:{}),...(level?{level}:{}),...(search?{keyword:search}:{}),...(until?{until:String(Math.floor(Date.parse(until)/1000))}:{})}) : null;
  const stream=useQuantStream<DiagnosticPage>(live&&query?"/api/quant/diagnostics/stream?"+query:null,revision);
  const snapshot=useQuantQuery<DiagnosticPage>(query&&(!live||stream?.error)?"/api/quant/diagnostics?"+query:null,revision,ITEM_LIST,live?10000:false);
  const records=live&&!stream?.error?stream:snapshot;
  const detail=useQuantQuery<Record<string,unknown>>(selectedRecord&&account?"/api/quant/diagnostics/detail?"+new URLSearchParams({account_id:String(account.id),source:selectedRecord.source,id:selectedRecord.id}):null,revision,NO_LISTS);
  const failure = accounts?.error ?? records?.error;
  const rows=records?.data?.items;
  const total=records?.data?.total??0;
  const count=(level:string)=>records?.data?.groups.filter(g=>g.level===level).reduce((sum,g)=>sum+g.count,0)??0;
  const time = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "medium" });

  return <section className="mx-auto max-w-7xl space-y-4">
    <h2 className="text-lg font-semibold text-ink">{t("quant.diagnostics")}</h2>
    <div className="flex flex-wrap gap-2">
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.account")}
        <select className={CONTROL} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => {setAccountId(event.target.value);setOffset(0);setSelectedRecord(null);}}>
          {!account && <option value="">—</option>}
          {accounts?.data?.accounts.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.diagnosticsTime")}
        <select className={CONTROL} value={window.days} onChange={(event) => {
          const days = Number(event.target.value);
          setWindow({ days, since: Math.floor(Date.now() / 1000) - days * 86400 });setOffset(0);
        }}>
          <option value={1}>{t("quant.diagnosticsDay")}</option>
          <option value={7}>{t("quant.diagnosticsWeek")}</option>
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.diagnosticsSource")}
        <select className={CONTROL} value={source} onChange={(event) => {setSource(event.target.value);setOffset(0);}}>
          <option value="">{t("quant.diagnosticsAll")}</option>
          {SOURCES.map((value) => <option value={value} key={value}>{value}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.diagnosticsLevel")}
        <select className={CONTROL} value={level} onChange={e=>{setLevel(e.target.value);setOffset(0);}}>
          <option value="">{t("quant.diagnosticsAll")}</option>{LEVELS.map(value=><option key={value}>{value}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.diagnosticsUntil")}
        <input type="datetime-local" className={CONTROL} value={until} onChange={e=>{setUntil(e.target.value);setOffset(0);}}/>
      </label>
      <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();setSearch(keyword.trim());setOffset(0);}}>
        <input className={CONTROL} placeholder={t("quant.diagnosticsKeyword")} aria-label={t("quant.diagnosticsKeyword")} maxLength={160} value={keyword} onChange={e=>setKeyword(e.target.value)}/>
        <button className={CONTROL}>{t("quant.diagnosticsSearch")}</button>
      </form>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={live} onChange={e=>setLive(e.target.checked)}/>{t("quant.diagnosticsLive")}</label>
      <button className={CONTROL} onClick={()=>refresh(n=>n+1)}>{t("quant.refresh")}</button>
    </div>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{LEVELS.map(value=><button type="button" key={value}
      onClick={()=>{setLevel(level===value?"":value);setOffset(0);}} className={"rounded-lg border p-3 text-start "+(level===value?"border-focus":"border-hairline")}>
      <span className="text-xs text-ink-secondary">{value}</span><strong className="block text-xl tabular-nums">{count(value)}</strong>
    </button>)}</div>
    {failure && <p role="alert" className="text-sm text-danger">{failure}</p>}
    {(!accounts || (account && !records)) && <p role="status" className="text-sm">{t("factor.loading")}</p>}
    {((accounts?.data && !account) || rows?.length === 0) && <p className="text-sm">{t("strategy.evidenceEmpty")}</p>}
    {!!rows?.length && <div className="overflow-auto rounded-xl border border-hairline bg-card">
      <table className="w-full text-start text-sm">
        <thead className="text-ink-secondary"><tr>
          {[t("quant.diagnosticsTime"), t("quant.diagnosticsSource"), t("quant.diagnosticsTarget"),
            t("quant.diagnosticsState")].map((label) => <th key={label} scope="col" className="p-3 text-start">{label}</th>)}
        </tr></thead>
        <tbody className="divide-y divide-hairline">
          {rows.map((record) => <tr key={record.source + ":" + record.id}>
            <td className="whitespace-nowrap p-3">{time.format(record.observed_at * 1000)}</td>
            <td className="p-3" translate="no">{record.source}</td>
            <td className="min-w-44 break-all p-3" translate="no">{record.target_type}<br />{record.target_id}{record.snapshot_id&&<p className="text-xs text-ink-secondary">{record.snapshot_id}</p>}{record.latency_ms!=null&&<p className="text-xs text-ink-secondary">{record.latency_ms} ms</p>}</td>
            <td className="min-w-44 break-words p-3" translate="no"><span className="text-xs text-ink-secondary">{record.level}</span><br/>{record.state}
              {(record.error_code || record.reason) && <p className="text-ink-secondary">{record.error_code ?? record.reason}</p>}
              {<button className={CONTROL} type="button" onClick={()=>setSelectedRecord(selectedRecord?.id===record.id&&selectedRecord.source===record.source?null:{id:record.id,source:record.source})}>{t("strategy.evidence")}</button>}
              {record.snapshot_id&&account&&<a className="block text-xs underline" href={quantHref("collection",account.id)+"&snapshot="+encodeURIComponent(record.snapshot_id)}>{t("collection.timelineSnapshot")}</a>}
            </td>
          </tr>)}
        </tbody>
      </table>
    </div>}
    {selectedRecord&&<section className="space-y-2 rounded-lg border border-hairline p-3">
      <div className="flex flex-wrap justify-between gap-2"><h3 className="font-medium">{t("strategy.evidence")} · {selectedRecord.source} · {selectedRecord.id}</h3>
        <button className={CONTROL} onClick={()=>setSelectedRecord(null)}>{t("sharedMemory.quantRevokeCancel")}</button></div>
      {detail?.error&&<p className="text-danger">{detail.error}</p>}
      {detail?.data&&<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(detail.data,null,2)}</pre>}
    </section>}
    {records?.data&&<div className="flex flex-wrap items-center gap-2 text-sm">
      <button className={CONTROL} disabled={offset===0} onClick={()=>setOffset(n=>Math.max(0,n-25))}>{t("strategy.previous")}</button>
      <span>{total?offset+1:0}–{Math.min(offset+25,total)} / {total}</span>
      <button className={CONTROL} disabled={offset+25>=total} onClick={()=>setOffset(n=>n+25)}>{t("strategy.next")}</button>
      <button className={CONTROL} disabled={!rows?.length} onClick={()=>{
        const url=URL.createObjectURL(new Blob([JSON.stringify(rows,null,2)],{type:"application/json"}));
        const link=document.createElement("a");link.href=url;link.download="quant-diagnostics-page.json";link.click();URL.revokeObjectURL(url);
      }}>{t("quant.diagnosticsExportPage")}</button>
    </div>}
    <p className="text-xs text-ink-secondary">{t("quant.diagnosticsPersistedOnly")}</p>
    <CurrentSystemLogs revision={revision} live={live}/>
  </section>;
}

type CurrentLog={id:string;observed_at:number;level:string;source:string;module:string;category:string;message:string;error_type:string|null};
type CurrentLogs={items:CurrentLog[];groups:Array<{level:string;count:number}>;total:number;status:string};
function CurrentSystemLogs({revision,live}:{revision:number;live:boolean}){
  const [open,setOpen]=useState(false);
  const [level,setLevel]=useState("");
  const [category,setCategory]=useState("");
  const [keyword,setKeyword]=useState("");
  const query=new URLSearchParams({limit:"100",...(level?{level}:{}),...(category?{category}:{}),...(keyword.trim()?{keyword:keyword.trim()}:{})});
  const result=useQuantQuery<CurrentLogs>(open?"/api/quant/diagnostics/system?"+query:null,revision,ITEM_LIST,live?5000:false);
  const time=new Intl.DateTimeFormat(intlLocale(),{dateStyle:"short",timeStyle:"medium"});
  return <details className="space-y-3 rounded-xl border border-hairline bg-card p-4" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">{t("quant.currentSystemLogs")}</summary>
    <p className="text-xs text-ink-secondary">{t("quant.currentSystemLogsHelp")}</p>
    <div className="flex flex-wrap gap-2">
      <select className={CONTROL} aria-label={t("quant.diagnosticsLevel")} value={level} onChange={e=>setLevel(e.target.value)}>
        <option value="">{t("quant.diagnosticsAll")}</option>{["INFO","WARNING","ERROR"].map(value=><option key={value}>{value}</option>)}
      </select>
      <select className={CONTROL} aria-label={t("quant.diagnosticsSource")} value={category} onChange={e=>setCategory(e.target.value)}>
        <option value="">{t("quant.diagnosticsAll")}</option>{["price_update","system_error","system_event"].map(value=><option key={value}>{value}</option>)}
      </select>
      <input className={CONTROL} maxLength={160} aria-label={t("quant.diagnosticsKeyword")} placeholder={t("quant.diagnosticsKeyword")} value={keyword} onChange={e=>setKeyword(e.target.value)}/>
    </div>
    {result?.error&&<p className="text-danger">{result.error}</p>}
    {result?.data&&<>
      <p className="text-xs text-ink-secondary">{result.data.status} · {result.data.groups.map(g=>g.level+": "+g.count).join(" · ")} · {result.data.items.length}/{result.data.total}</p>
      <ol className="max-h-96 divide-y divide-hairline overflow-auto text-sm">{result.data.items.map(row=><li key={row.id} className="space-y-1 py-2">
        <p className="text-xs text-ink-secondary">{time.format(row.observed_at*1000)} · {row.level} · {row.source}</p>
        <p className="break-words">{row.message}{row.error_type&&" · "+row.error_type}</p><p className="text-xs text-ink-secondary">{row.module}</p>
      </li>)}</ol>
    </>}
  </details>;
}
