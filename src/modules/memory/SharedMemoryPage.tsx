import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { SharedMemoryList, SharedMemoryPage as MemoryPageData, SharedMemoryReceipt, SharedMemorySearch } from "../../../shared/shared-memory";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageHeader } from "@/components/ToolPageShell";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { QuantMemoryHistory } from "./QuantMemoryHistory";

type MemoryResult = (SharedMemoryList | MemoryPageData | SharedMemorySearch) & { writeEnabled: boolean };
const INPUT = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

export function SharedMemoryPage() {
  const dispatch = useStoreDispatch();
  const back = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [slug, setSlug] = useState("");
  const [revision, refresh] = useState(0);
  const [showQuantHistory, setShowQuantHistory] = useState(false);
  const [result, setResult] = useState<{ key: string; data?: MemoryResult; error?: string }>();
  const params = slug ? new URLSearchParams({ slug }) : query ? new URLSearchParams({ q: query }) : null;
  const path = "/api/shared-memory" + (params ? `?${params}` : "");
  const key = `${revision}:${path}`;
  const current = result?.key === key ? result : undefined;
  const data = current?.data;
  const formatter = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });

  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const controller = new AbortController();
    void api<MemoryResult>(path, { signal: controller.signal, timeoutMs: 25_000 }).then((data) => {
      if (!controller.signal.aborted) setResult({ key, data });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ key, error: error instanceof ApiError ? error.message : t("sharedMemory.error") });
    });
    return () => controller.abort();
  }, [key, path]);

  function close(): void {
    dispatch({ type: "showChat" });
    dispatch({ type: "toggleAppSettings", open: true, section: "overview" });
  }

  return <ToolPage label={t("sharedMemory.title")}>
    <ToolPageHeader backLabel={t("settings.backTo")} backRef={back} onBack={close}>
      <h1 className={TOOL_PAGE_TITLE}>{t("sharedMemory.title")}</h1>
    </ToolPageHeader>
    <div className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6">
      <section className="mx-auto max-w-3xl space-y-4">
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          setQuery(draft.trim());
          setSlug("");
          refresh((n) => n + 1);
        }}>
          <label className="flex min-w-44 flex-1 flex-col gap-1 text-xs text-ink-secondary">
            {t("sharedMemory.search")}
            <input type="search" name="q" autoComplete="off" maxLength={500} className={INPUT} value={draft} onChange={(event) => setDraft(event.target.value)} />
          </label>
          <button type="submit" className={`${INPUT} flex items-center gap-2 hover:bg-raised`}><Search size={15} aria-hidden="true" />{t("sharedMemory.searchAction")}</button>
        </form>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold text-ink">{t(slug ? "sharedMemory.detail" : query ? "sharedMemory.results" : "sharedMemory.recent")}</h2>
          {data && <p className="text-xs text-ink-secondary">GBrain · <span translate="no">{data.source}</span></p>}
        </div>
        {slug && <button type="button" className={`${INPUT} hover:bg-raised`} onClick={() => setSlug("")}>{t("sharedMemory.backToList")}</button>}
        {!current && <p role="status" className="text-sm text-ink-secondary">{t("sharedMemory.loading")}</p>}
        {current?.error && <div className="flex flex-wrap items-center gap-3" role="alert">
          <p className="break-words text-sm text-danger">{current.error}</p>
          <button type="button" onClick={() => refresh((n) => n + 1)} className={`${INPUT} hover:bg-raised`}>{t("monitoring.refresh")}</button>
        </div>}
        {data && "pages" in data && (data.pages.length ? <ul className="divide-y divide-hairline rounded-xl border border-hairline bg-card">
          {data.pages.map((page) => <li key={page.slug}>
            <button type="button" className="flex w-full min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1 rounded-lg px-4 py-3 text-start hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus"
              onClick={() => setSlug(page.slug)}>
              <span className="mr-auto break-words text-sm font-medium text-ink">{page.title}</span>
              {page.updatedAt && !Number.isNaN(Date.parse(page.updatedAt)) && <span className="text-xs text-ink-secondary">{formatter.format(new Date(page.updatedAt))}</span>}
            </button>
          </li>)}
        </ul> : <p className="text-sm text-ink-secondary">{t("sharedMemory.empty")}</p>)}
        {data && "items" in data && (data.items.length ? <ul className="divide-y divide-hairline rounded-xl border border-hairline bg-card">
          {data.items.map((item, index) => <li key={`${item.id ?? item.slug ?? "hit"}-${index}`} className="min-w-0 space-y-2 px-4 py-3">
            {(item.title || item.slug) && <h3 className="break-words text-sm font-medium text-ink">{item.title ?? item.slug}</h3>}
            <p className="whitespace-pre-wrap break-words text-sm text-ink">{item.text}</p>
            {item.provenance && <p className="whitespace-pre-wrap break-words text-xs text-ink-secondary">{t("sharedMemory.provenance", { source: item.provenance })}</p>}
            {item.slug && <button type="button" onClick={() => setSlug(item.slug!)} className={`${INPUT} hover:bg-raised`}>{t("sharedMemory.openPage")}</button>}
          </li>)}
        </ul> : <p className="text-sm text-ink-secondary">{t("sharedMemory.noMatches")}</p>)}
        {data && "page" in data && <article className="space-y-3 rounded-xl border border-hairline bg-card p-4">
          <h3 className="break-words text-base font-semibold text-ink">{data.page.title}</h3>
          <dl className="flex flex-wrap gap-3 text-xs text-ink-secondary">
            <div><dt className="inline">{t("sharedMemory.reference")} </dt><dd className="inline break-all" translate="no">{data.page.slug}</dd></div>
            {data.page.revision && <div><dt className="inline">{t("sharedMemory.revision")} </dt><dd className="inline break-all" translate="no">{data.page.revision}</dd></div>}
          </dl>
          {data.page.tags.length > 0 && <ul className="flex flex-wrap gap-2 text-xs text-ink-secondary">{data.page.tags.map((tag, index) => <li key={`${index}:${tag}`} className="break-words rounded-md bg-raised px-2 py-1">{tag}</li>)}</ul>}
          <p className="whitespace-pre-wrap break-words text-sm text-ink">{data.page.content}</p>
        </article>}
        {data?.writeEnabled && <MemoryForm />}
        <MemoryCapabilities/>
        <details className="rounded-xl border border-hairline bg-card p-4" onToggle={(event) => setShowQuantHistory(event.currentTarget.open)}>
          <summary className="cursor-pointer rounded text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-focus">{t("sharedMemory.quantHistory")}</summary>
          {showQuantHistory && <QuantMemoryHistory />}
        </details>
      </section>
    </div>
  </ToolPage>;
}

function MemoryCapabilities(){
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState<{source:string;tools:string[];complete:boolean;writeEnabled:boolean}>();
  const [error,setError]=useState("");
  async function discover(){
    setBusy(true);setError("");setResult(undefined);
    try{setResult(await api<{source:string;tools:string[];complete:boolean;writeEnabled:boolean}>("/api/shared-memory/capabilities",{timeoutMs:25_000}));}
    catch(e){setError(e instanceof ApiError?e.message:t("sharedMemory.error"));}
    finally{setBusy(false);}
  }
  return <details className="rounded-xl border border-hairline bg-card p-4 space-y-2">
    <summary className="cursor-pointer text-sm font-medium">{t("sharedMemory.capabilities")}</summary>
    <p className="text-xs text-ink-secondary">{t("sharedMemory.capabilitiesHelp")}</p>
    <button className={INPUT} type="button" disabled={busy} onClick={()=>void discover()}>{t("monitoring.refresh")}</button>
    {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
    {result&&<><p className="text-xs">{result.source} · {result.tools.length} · {result.complete?t("sharedMemory.capabilitiesComplete"):t("sharedMemory.capabilitiesPartial")}</p>
      <ul className="grid grid-cols-2 gap-1 text-xs break-all">{result.tools.map(name=><li key={name}>{name}</li>)}</ul></>}
  </details>;
}

function MemoryForm() {
  const [entity, setEntity] = useState("");
  const [fact, setFact] = useState("");
  const [provenance, setProvenance] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<SharedMemoryReceipt>();
  const previous = useRef<{ content: string; id: string } | null>(null);

  async function save() {
    const content = { entity: entity.trim(), fact: fact.trim(), provenance: provenance.trim() };
    const serialized = JSON.stringify(content);
    setBusy(true);
    setError("");
    setReceipt(undefined);
    try {
      if (!previous.current || previous.current.content !== serialized) previous.current = { content: serialized, id: crypto.randomUUID() };
      setReceipt(await api<SharedMemoryReceipt>("/api/shared-memory/remember", {
        method: "POST", body: JSON.stringify({ ...content, requestId: previous.current.id }), timeoutMs: 25_000,
      }));
      setEntity("");
      setFact("");
      setProvenance("");
      previous.current = null;
    } catch (error) {
      setError(error instanceof ApiError ? error.message : t("sharedMemory.error"));
    } finally {
      setBusy(false);
    }
  }

  return <details className="rounded-xl border border-hairline bg-card p-4">
    <summary className="cursor-pointer rounded text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-focus">{t("sharedMemory.add")}</summary>
    <form className="mt-4 space-y-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("sharedMemory.entity")}
        <input className={INPUT} value={entity} name="entity" maxLength={160} required disabled={busy} onChange={(event) => setEntity(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("sharedMemory.fact")}
        <textarea className={`${INPUT} py-2`} value={fact} name="fact" maxLength={8000} required disabled={busy} rows={4} onChange={(event) => setFact(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("sharedMemory.reference")}
        <input className={INPUT} value={provenance} name="provenance" maxLength={500} required disabled={busy} onChange={(event) => setProvenance(event.target.value)} />
      </label>
      <button type="submit" className={`${INPUT} hover:bg-raised disabled:opacity-60`} disabled={busy || !entity.trim() || !fact.trim() || !provenance.trim()}>
        {t(busy ? "sharedMemory.saving" : "sharedMemory.save")}
      </button>
      {receipt && <p role="status" className="break-words text-sm text-ink-secondary">{t("sharedMemory.receipt", { id: receipt.id, status: t(`sharedMemory.status.${receipt.status}`) })}</p>}
      {error && <p role="alert" className="break-words text-sm text-danger">{error}</p>}
    </form>
  </details>;
}
