import { useState } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { quantAccountId,quantHref } from "./location";

const ACCOUNTS = ["accounts"] as const;
const NO_LISTS = [] as const;
const CONTROL = "min-h-10 rounded-lg border border-hairline bg-card px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";
const SECTION = "space-y-3 rounded-xl border border-hairline bg-card p-4";
const PERIODS = ["3m", "5m", "15m", "1h", "4h", "1d"];
type Scalar = string | number | boolean | null;
type ScalarGroup = Record<string, Scalar>;
type Topic = { allowed_factor_names: string[]; enabled: boolean; news_enabled: boolean };
type Preference = { research_enabled: boolean; favorite: boolean; research_weight: number };
type Preset = {
  symbols: string[]; source: string; executionExchange: string | null; period: string;
  windowMode: string; recentDays: number | null; recentHours: number | null; startDate: string;
  endDate: string; end_mode: string; topicKey: string;
  factorCombinations: { period: string; factors: string[] }[];
  risk: string; budget: string; selection: string; factors: string; goal: string; python: boolean;
};
type Config = {
  account_id: number; revision: string; saved_groups: string[];
  groups: { resources: ScalarGroup; research: Preset | null; topics: Record<string, Topic>;
    factor_pool: { factors: Record<string, Preference> }; initialization: ScalarGroup | null; approval: ScalarGroup };
  resource_schema: { properties: Record<string, { type?: string; anyOf?: Array<{ type: string }> }> };
  topics: Array<{ key: string; name: string; objective: string }>;
  factors: Array<{ name: string; category: string; display_name: string }>;
  python_dispatch_available: boolean; research_dispatch_configured: boolean;
};
const INIT: ScalarGroup = { max_attempts: 1, max_consecutive_failures: 1, max_total_tokens: 500,
  max_total_duration: 1, research_diversity_policy: "", retry_policy: "STOP_ON_TECHNICAL_FAILURE" };
const PREFERENCE: Preference = { research_enabled: true, favorite: false, research_weight: 1 };

export function QuantResearchSettings() {
  const [accountId, setAccountId] = useState(quantAccountId);
  const [revision, refresh] = useState(0);
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts", revision, ACCOUNTS);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const config = useQuantQuery<Config>(account ? "/api/quant/strategy/research-configuration?account_id=" + account.id : null,
    revision, NO_LISTS);
  return <section className="w-full space-y-3">
    <h2 className="text-lg font-semibold">{t("quant.researchSettings")}</h2>
    <p className="text-sm text-ink-secondary">{t("quant.researchSettingsIntro")} · {t("quant.marketScope")}: Crypto / US Equity</p>
    <RuntimeConfiguration revision={revision}/>
    <label className="flex flex-wrap items-center gap-2 text-sm">{t("quant.settingsAccount")}
      <select className={CONTROL} value={account?.id ?? ""} onChange={(event) => setAccountId(event.target.value)}>
        {accounts?.data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    {(accounts?.error || config?.error) && <p role="alert" className="text-sm text-danger">{accounts?.error ?? config?.error}</p>}
    {config?.data && <ConfigurationEditor key={config.data.account_id + ":" + config.data.revision}
      config={config.data} saved={() => refresh((value) => value + 1)} />}
  </section>;
}

function ConfigurationEditor({ config, saved }: { config: Config; saved: () => void }) {
  const [resources, setResources] = useState(config.groups.resources);
  const [preset, setPreset] = useState<Preset | null>(config.groups.research);
  const [topics, setTopics] = useState(config.groups.topics);
  const [preferences, setPreferences] = useState(config.groups.factor_pool.factors);
  const [initialization, setInitialization] = useState(config.groups.initialization);
  const [approval, setApproval] = useState(config.groups.approval);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [topicKey, setTopicKey] = useState(config.topics[0].key);
  const [filter, setFilter] = useState("");
  const topic = topics[topicKey];
  const visible = config.factors.filter((factor) => (factor.name + " " + factor.display_name).toLowerCase().includes(filter.toLowerCase()));
  function newPreset(): Preset {
    const key = config.topics[0].key;
    return { symbols: [], source: "binance", executionExchange: null, period: "3m", windowMode: "FIXED_DATE",
      recentDays: null, recentHours: null, startDate: "", endDate: "", end_mode: "LATEST_CLOSED",
      topicKey: key, factorCombinations: [{ period: "3m", factors: topics[key].allowed_factor_names }],
      risk: "平衡", budget: "", selection: "AUTO", factors: "", goal: "", python: resources.python_enabled === true };
  }
  async function save(group: string, value: unknown) {
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await api<Config>("/api/quant/strategy/research-configuration", { method: "POST",
        body: JSON.stringify({ account_id: config.account_id, expected_revision: config.revision, [group]: value }) });
      setMessage(response.revision ? t("quant.settingsSaved") : "");
      saved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally { setBusy(false); }
  }
  const submit = (group: string, value: unknown) => <button type="button" className={CONTROL + " hover:bg-raised disabled:opacity-60"}
    disabled={busy || value === null} onClick={() => void save(group, value)}>{t("quant.settingsSave")}</button>;
  const setTopic = (value: Topic) => setTopics((old) => ({ ...old, [topicKey]: value }));
  return <div className="space-y-4">
    {!config.python_dispatch_available && <p className="text-sm text-ink-secondary">{t("quant.pythonDispatchPending")}</p>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {message && <p role="status">{message}</p>}
    <details className={SECTION} open>
      <summary className="cursor-pointer font-medium">{t("quant.researchResources")}</summary>
      <ScalarFields values={resources} nullableTypes={config.resource_schema.properties} change={setResources}
        excluded={["trusted_code_enabled"]} disabled={busy} />
      {submit("resources", resources)}
    </details>
    <details className={SECTION}>
      <summary className="cursor-pointer font-medium">{t("quant.researchPreset")}</summary>
      {!preset && <button className={CONTROL} disabled={busy} onClick={() => setPreset(newPreset())}>{t("quant.settingsCreate")}</button>}
      {preset && <>
        <PresetFields value={preset} change={setPreset} topics={topics} disabled={busy} />
        {submit("research", preset)}
      </>}
    </details>
    <details className={SECTION}>
      <summary className="cursor-pointer font-medium">{t("quant.researchTopics")}</summary>
      <select className={CONTROL} aria-label={t("quant.researchTopics")} value={topicKey} onChange={(event) => setTopicKey(event.target.value)}>
        {config.topics.map((item) => <option key={item.key} value={item.key}>{item.name}</option>)}
      </select>
      <p className="text-sm text-ink-secondary">{config.topics.find((item) => item.key === topicKey)?.objective}</p>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2"><input type="checkbox" checked={topic.enabled} disabled={busy} onChange={(event) => setTopic({ ...topic, enabled: event.target.checked })} />enabled</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={topic.news_enabled} disabled={busy} onChange={(event) => setTopic({ ...topic, news_enabled: event.target.checked })} />news_enabled</label>
      </div>
      <input className={CONTROL} value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t("quant.settingsFilterFactors")} />
      <div className="grid max-h-80 grid-cols-1 gap-2 overflow-auto sm:grid-cols-2 lg:grid-cols-3">
        {visible.map((factor) => <label key={factor.name} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={topic.allowed_factor_names.includes(factor.name)} disabled={busy}
            onChange={(event) => setTopic({ ...topic, allowed_factor_names: event.target.checked
              ? [...topic.allowed_factor_names, factor.name] : topic.allowed_factor_names.filter((name) => name !== factor.name) })} />
          {factor.name}
        </label>)}
      </div>
      {topic.allowed_factor_names.filter((name) => !config.factors.some((factor) => factor.name === name)).map((name) =>
        <label className="flex items-center gap-2 text-danger" key={name}><input type="checkbox" checked disabled={busy}
          onChange={() => setTopic({ ...topic, allowed_factor_names: topic.allowed_factor_names.filter((item) => item !== name) })} />{name}</label>)}
      {submit("topics", topics)}
    </details>
    <details className={SECTION}>
      <summary className="cursor-pointer font-medium">{t("quant.researchFactorPool")}</summary>
      <input className={CONTROL} value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t("quant.settingsFilterFactors")} />
      <div className="max-h-96 space-y-2 overflow-auto">
        {visible.map((factor) => {
          const preference = preferences[factor.name] ?? PREFERENCE;
          const change = (patch: Partial<Preference>) => setPreferences((old) => ({ ...old, [factor.name]: { ...preference, ...patch } }));
          return <div key={factor.name} className="flex flex-wrap items-center gap-3 border-b border-hairline py-2 text-sm">
            <span className="min-w-28">{factor.name}</span>
            <label className="flex items-center gap-1"><input type="checkbox" checked={preference.research_enabled} disabled={busy}
              onChange={(event) => change({ research_enabled: event.target.checked })} />{t("quant.settingsEnabled")}</label>
            <label className="flex items-center gap-1"><input type="checkbox" checked={preference.favorite} disabled={busy}
              onChange={(event) => change({ favorite: event.target.checked })} />{t("quant.settingsFavorite")}</label>
            <label className="flex items-center gap-1">{t("quant.settingsWeight")}<input type="number" className={CONTROL + " w-20"} min={0} max={10} step={0.1}
              value={preference.research_weight} disabled={busy} onChange={(event) => change({ research_weight: Number(event.target.value) })} /></label>
          </div>;
        })}
      </div>
      {submit("factor_pool", { factors: preferences })}
    </details>
    <details className={SECTION}>
      <summary className="cursor-pointer font-medium">{t("quant.researchInitialization")}</summary>
      {!initialization && <button className={CONTROL} disabled={busy} onClick={() => setInitialization({ ...INIT })}>{t("quant.settingsCreate")}</button>}
      {initialization && <><ScalarFields values={initialization} change={setInitialization} disabled={busy} />{submit("initialization", initialization)}</>}
    </details>
    <details className={SECTION}>
      <summary className="cursor-pointer font-medium">{t("quant.researchApproval")}</summary>
      <ScalarFields values={approval} change={setApproval} disabled={busy} />
      {submit("approval", approval)}
    </details>
  </div>;
}

function ScalarFields({ values, change, nullableTypes, excluded = [], disabled }: {
  values: ScalarGroup; change: (values: ScalarGroup) => void;
  nullableTypes?: Config["resource_schema"]["properties"]; excluded?: string[]; disabled: boolean;
}) {
  return <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
    {Object.entries(values).filter(([key]) => !excluded.includes(key)).map(([key, value]) => {
      const numeric = typeof value === "number" || nullableTypes?.[key]?.anyOf?.some((item) => ["integer", "number"].includes(item.type));
      return <label key={key} className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
        <span className="break-all" translate="no">{key}</span>
        {typeof value === "boolean" ? <input type="checkbox" checked={value} disabled={disabled}
          onChange={(event) => change({ ...values, [key]: event.target.checked })} /> :
          key === "retry_policy" ? <select className={CONTROL} value={String(value)} disabled={disabled}
            onChange={(event) => change({ ...values, [key]: event.target.value })}>
              <option>STOP_ON_TECHNICAL_FAILURE</option><option>CONTINUE_WITH_NEW_DIRECTION</option>
            </select> :
          <input className={CONTROL} type={numeric ? "number" : "text"} step={numeric ? "any" : undefined}
            value={value === null ? "" : String(value)} disabled={disabled}
            onChange={(event) => change({ ...values, [key]: numeric ? event.target.value === "" ? null : Number(event.target.value) : event.target.value })} />}
      </label>;
    })}
  </div>;
}

function PresetFields({ value, change, topics, disabled }: {
  value: Preset; change: (value: Preset) => void; topics: Record<string, Topic>; disabled: boolean;
}) {
  const select = (key: "source" | "period" | "topicKey" | "risk" | "selection", choices: string[]) =>
    <label key={key} className="flex flex-col gap-1 text-xs text-ink-secondary">{key}
      <select className={CONTROL} value={value[key]} disabled={disabled} onChange={(event) => change({ ...value, [key]: event.target.value })}>
        {choices.map((item) => <option key={item}>{item}</option>)}
      </select>
    </label>;
  return <div className="grid gap-3 sm:grid-cols-2">
    <label className="flex flex-col gap-1 text-xs text-ink-secondary">symbols
      <input className={CONTROL} defaultValue={value.symbols.join(",")} disabled={disabled}
        onChange={(event) => change({ ...value, symbols: event.target.value.split(",").map((item) => item.trim().toUpperCase()).filter(Boolean) })} />
    </label>
    {select("source", ["binance", "hyperliquid"])}
    <label className="flex flex-col gap-1 text-xs text-ink-secondary">executionExchange
      <select className={CONTROL} value={value.executionExchange ?? ""} disabled={disabled}
        onChange={(event) => change({ ...value, executionExchange: event.target.value || null })}>
        <option value="">—</option><option>binance</option><option>hyperliquid</option>
      </select>
    </label>
    {select("period", PERIODS)}
    {select("topicKey", Object.keys(topics))}
    {select("risk", ["保守", "平衡", "激进"])}
    {select("selection", ["AUTO", "MANUAL"])}
    {value.selection === "MANUAL" && <label className="flex flex-col gap-1 text-xs text-ink-secondary">factors
      <input className={CONTROL} value={value.factors} disabled={disabled} onChange={(event) => change({ ...value, factors: event.target.value })} />
    </label>}
    <label className="flex flex-col gap-1 text-xs text-ink-secondary">windowMode
      <select className={CONTROL} value={value.windowMode} disabled={disabled} onChange={(event) => change({ ...value,
        windowMode: event.target.value, startDate: "", endDate: "", recentDays: null, recentHours: null })}>
        {["FIXED_DATE", "LAST_N_DAYS", "LAST_N_HOURS"].map((item) => <option key={item}>{item}</option>)}
      </select>
    </label>
    {value.windowMode === "FIXED_DATE" ? (["startDate", "endDate"] as const).map((key) =>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary" key={key}>{key}
        <input className={CONTROL} type="date" value={value[key]} disabled={disabled}
          onChange={(event) => change({ ...value, [key]: event.target.value })} />
      </label>) : <label className="flex flex-col gap-1 text-xs text-ink-secondary">{value.windowMode}
        <input className={CONTROL} type="number" min={1} max={value.windowMode === "LAST_N_DAYS" ? 180 : 4320}
          value={(value.windowMode === "LAST_N_DAYS" ? value.recentDays : value.recentHours) ?? ""} disabled={disabled}
          onChange={(event) => change({ ...value, [value.windowMode === "LAST_N_DAYS" ? "recentDays" : "recentHours"]:
            event.target.value ? Number(event.target.value) : null })} />
      </label>}
    <fieldset className="space-y-2 sm:col-span-2"><legend className="text-xs text-ink-secondary">factorCombinations</legend>
      <div className="flex flex-wrap gap-3">{PERIODS.map((period) => <label className="flex items-center gap-1 text-sm" key={period}>
        <input type="checkbox" checked={value.factorCombinations.some((item) => item.period === period)} disabled={disabled}
          onChange={(event) => change({ ...value, factorCombinations: event.target.checked
            ? [...value.factorCombinations, { period, factors: topics[value.topicKey].allowed_factor_names }]
            : value.factorCombinations.filter((item) => item.period !== period) })} />{period}
      </label>)}</div>
    </fieldset>
    <label className="flex flex-col gap-1 text-xs text-ink-secondary sm:col-span-2">goal
      <textarea className={CONTROL} rows={4} value={value.goal} disabled={disabled} onChange={(event) => change({ ...value, goal: event.target.value })} />
    </label>
  </div>;
}

type ConnectionFields=Record<string,string|number|boolean>;
type ServiceConnections={config:Record<string,ConnectionFields>;editable:boolean;pending_restart:boolean;writer_compatibility:Record<string,string>};
const SERVICE_SECRETS:Record<string,string>={postgresql:"password",redis:"password",clickhouse:"password",gbrain:"client_secret"};

function ConnectionEditor({value,onSaved}:{value:ServiceConnections;onSaved:(value:ServiceConnections)=>void}){
  const [service,setService]=useState("postgresql");
  const [draft,setDraft]=useState<ConnectionFields>({});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [saved,setSaved]=useState(false);
  const [probe,setProbe]=useState<Record<string,Scalar>>();
  const fields=value.config[service]??{};
  const secret=SERVICE_SECRETS[service];
  const set=(key:string,val:string|number|boolean)=>{setDraft(old=>({...old,[key]:val}));setSaved(false);setProbe(undefined);};
  async function save(){
    setBusy(true);setError("");setSaved(false);
    try{
      const response=await api<ServiceConnections>("/api/quant/settings/connections",{method:"POST",
        body:JSON.stringify({config:{[service]:draft}})});
      setDraft({});setSaved(true);onSaved(response);
    }catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setBusy(false);}
  }
  async function check(){
    setBusy(true);setError("");setProbe(undefined);
    try{
      setProbe(await api<Record<string,Scalar>>("/api/quant/settings/connections/probe",{method:"POST",
        body:JSON.stringify({service,config:draft})}));
    }catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setBusy(false);}
  }
  return <section className="space-y-3 border-t border-hairline pt-3">
    <h4 className="text-sm font-semibold">{t("quant.serviceConnections")}</h4>
    <p className="text-xs text-ink-secondary">{t("quant.serviceConnectionsHelp")}</p>
    <select className={CONTROL} value={service} disabled={busy} onChange={e=>{setService(e.target.value);setDraft({});setError("");setSaved(false);setProbe(undefined);}}>
      {Object.keys(value.config).map(name=><option key={name} value={name}>{name}</option>)}
    </select>
    {!value.editable&&<p className="text-xs text-ink-secondary">{t("quant.serviceConnectionsReadOnly")}</p>}
    {value.pending_restart&&<p role="status" className="text-sm text-ink-secondary">{t("quant.serviceConnectionsPending")}</p>}
    <details><summary className="cursor-pointer text-xs">{t("quant.writerCompatibility")}</summary>
      <dl className="grid gap-1 text-xs">{Object.entries(value.writer_compatibility).map(([key,status])=>
        <div key={key} className="flex flex-wrap justify-between gap-2"><dt className="break-all">{key}</dt><dd>{status}</dd></div>)}</dl>
    </details>
    <div className="grid gap-2 sm:grid-cols-2">
      {Object.entries(fields).filter(([key])=>!key.endsWith("_configured")).map(([key,original])=>{
        const current=draft[key]??original;
        return <label key={service+":"+key} className="flex flex-col gap-1 text-xs text-ink-secondary">{key}
          {typeof original==="boolean"?<input type="checkbox" checked={Boolean(current)} disabled={!value.editable||busy}
            onChange={e=>set(key,e.target.checked)}/>:<input className={CONTROL} type={typeof original==="number"?"number":"text"}
            value={String(current)} disabled={!value.editable||busy}
            onChange={e=>set(key,typeof original==="number"?Number(e.target.value):e.target.value)}/>}
        </label>;
      })}
      {secret&&<label className="flex flex-col gap-1 text-xs text-ink-secondary">{secret} · {String(fields[secret+"_configured"]??false)}
        <input className={CONTROL} type="password" autoComplete="new-password" value={String(draft[secret]??"")}
          placeholder={t("quant.serviceSecretUnchanged")} disabled={!value.editable||busy} onChange={e=>set(secret,e.target.value)}/>
      </label>}
    </div>
    {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
    {saved&&<p role="status" className="text-sm">{t("quant.settingsSaved")}</p>}
    {probe&&<dl className="grid gap-1 text-xs">{Object.entries(probe).map(([key,val])=><div key={key} className="flex justify-between gap-2"><dt>{key}</dt><dd>{String(val??"—")}</dd></div>)}</dl>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={CONTROL+" disabled:opacity-60"} disabled={!value.editable||busy||!Object.keys(draft).length}
        onClick={()=>void save()}>{t("quant.settingsSave")}</button>
      <button type="button" className={CONTROL+" disabled:opacity-60"} disabled={busy||service==="features"}
        onClick={()=>void check()}>{t("quant.serviceConnectionProbe")}</button>
    </div>
  </section>;
}

type RuntimeConfig={environment:string;market_source:string;configuration_owner:string;memory_source:string;groups:Record<string,Record<string,boolean>>;features:Record<string,boolean>;owners:Record<string,string>};
function RuntimeConfiguration({revision}:{revision:number}){
  const [open,setOpen]=useState(false);
  const [connectionSaved,setConnectionSaved]=useState<ServiceConnections>();
  const [showCompatibility,setShowCompatibility]=useState(false);
  const compatibility=useQuantQuery<Record<string,{status:string;tables:{table:string;missing:string[];type_mismatches?:{column:string;expected:string;actual:string}[]}[]}>>(open&&showCompatibility?"/api/quant/settings/compatibility":null,revision,NO_LISTS);
  const connections=useQuantQuery<ServiceConnections>(open?"/api/quant/settings/connections":null,revision,NO_LISTS);
  const config=useQuantQuery<RuntimeConfig>(open?"/api/quant/settings/runtime":null,revision,NO_LISTS);
  const services=useQuantQuery<{services:Array<{id:string;status:string;version?:string;bytes?:number}>;workers:Array<{id:string;status:string;observedAt?:number}>}>(open?"/api/quant/settings/services":null,revision,NO_LISTS,30_000);
  return <details className={SECTION} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">{t("quant.runtimeConfiguration")}</summary>
    <p className="text-sm text-ink-secondary">{t("quant.runtimeConfigurationHelp")}</p>
    {config?.error&&<p className="text-danger">{config.error}</p>}
    {connections?.error&&<p className="text-danger">{connections.error}</p>}
    {connections?.data&&<ConnectionEditor value={connectionSaved??connections.data} onSaved={setConnectionSaved}/>}
    <details onToggle={e=>setShowCompatibility(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm">{t("quant.sourceCompatibility")}</summary>
      {compatibility?.error&&<p role="alert" className="text-danger">{compatibility.error}</p>}
      {compatibility?.data&&Object.entries(compatibility.data).map(([group,result])=><div key={group} className="space-y-1 text-xs">
        <p className="font-medium">{group} · {result.status}</p>
        {result.tables.map(table=><div key={table.table} className="flex flex-wrap justify-between gap-2">
          <span>{table.table}</span><span>{table.missing.length||table.type_mismatches?.length?
            [...table.missing,...(table.type_mismatches??[]).map(item=>item.column+": "+item.actual+" → "+item.expected)].join(", "):"✓"}</span>
        </div>)}
      </div>)}
    </details>
    {services?.error&&<p className="text-danger">{services.error}</p>}
    {services?.data&&<div className="space-y-3">
      <h4 className="text-xs font-semibold">{t("quant.runtimeStorageDetails")}</h4>
      <dl className="grid gap-2 text-xs">{services.data.services.map(service=><div key={service.id} className="flex flex-wrap justify-between gap-2">
        <dt>{service.id}</dt><dd>{service.status} · {service.version??"—"} · {service.bytes==null?"—":(service.bytes/1048576).toFixed(1)+" MiB"}</dd>
      </div>)}</dl>
      <h4 className="text-xs font-semibold">{t("quant.runtimeWorkerDetails")}</h4>
      <dl className="grid gap-2 text-xs">{services.data.workers.map(worker=><div key={worker.id} className="flex flex-wrap justify-between gap-2">
        <dt>{worker.id}</dt><dd>{worker.status} · {worker.observedAt?new Date(worker.observedAt*1000).toLocaleString():"—"}</dd>
      </div>)}</dl>
    </div>}
    {config?.data&&<>
      <p className="text-sm">{config.data.environment} · {config.data.market_source} · GBrain: {config.data.memory_source}</p>
      {Object.entries(config.data.groups).map(([group,values])=><details key={group}>
        <summary className="cursor-pointer">{group} · {Object.values(values).filter(Boolean).length}/{Object.keys(values).length}</summary>
        <dl className="grid gap-2 text-xs">{Object.entries(values).map(([key,value])=><div className="flex flex-wrap justify-between gap-2" key={key}><dt className="break-all">{key}</dt><dd>{t(value?"quant.runtimeConfigured":"monitoring.state.notConfigured")}</dd></div>)}</dl>
      </details>)}
      <details><summary className="cursor-pointer">{t("quant.runtimeFlags")}</summary>
        <dl className="grid gap-2 text-xs">{Object.entries(config.data.features).map(([key,value])=><div className="flex flex-wrap justify-between gap-2" key={key}><dt className="break-all">{key}</dt><dd>{String(value)}</dd></div>)}
          {Object.entries(config.data.owners).map(([key,value])=><div className="flex flex-wrap justify-between gap-2" key={key}><dt className="break-all">{key}</dt><dd>{value}</dd></div>)}</dl>
      </details>
    </>}
    <div className="flex flex-wrap gap-2">
      <a className={CONTROL+" inline-flex items-center"} href={quantHref("collection")}>{t("collection.title")}</a>
      <a className={CONTROL+" inline-flex items-center"} href={quantHref("trader")}>{t("trading.trader")}</a>
      <a className={CONTROL+" inline-flex items-center"} href={quantHref("diagnostics")}>{t("quant.diagnostics")}</a>
    </div>
  </details>;
}
