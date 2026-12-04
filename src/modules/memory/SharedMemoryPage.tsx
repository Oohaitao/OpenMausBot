import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import type {
  SharedMemoryCapabilities,
  SharedMemoryForgetReceipt,
  SharedMemoryDocumentReceipt,
  SharedMemoryList,
  SharedMemoryPage as MemoryPageData,
  SharedMemoryPageHistory,
  SharedMemoryReceipt,
  SharedMemorySearch,
} from "../../../shared/shared-memory";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageHeader } from "@/components/ToolPageShell";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { QuantMemoryHistory } from "./QuantMemoryHistory";

type MemoryResult = (SharedMemoryList | MemoryPageData | SharedMemorySearch) & { writeEnabled: boolean };
const INPUT = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

const CAPABILITY_KEYS: Array<keyof SharedMemoryCapabilities["supported"]> = [
  "listPages",
  "getPage",
  "putPage",
  "writeRequest",
  "offsetPagination",
  "getVersions",
  "getLinks",
  "recall",
  "remember",
  "forget",
  "sourcesList",
  "schemaStats",
];

export function SharedMemoryPage() {
  const dispatch = useStoreDispatch();
  const back = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [slug, setSlug] = useState("");
  const [cursors,setCursors]=useState<string[]>([]);
  const [revision, refresh] = useState(0);
  const [showQuantHistory, setShowQuantHistory] = useState(false);
  const [capabilities, setCapabilities] = useState<SharedMemoryCapabilities>();
  const [replaceId, setReplaceId] = useState("");
  const [historyState, setHistoryState] = useState<{ slug: string; loading?: boolean; data?: SharedMemoryPageHistory; error?: string }>();
  const [forgetTarget, setForgetTarget] = useState<string>("");
  const [forgetReason, setForgetReason] = useState("");
  const [forgetBusy, setForgetBusy] = useState(false);
  const [forgetError, setForgetError] = useState("");
  const [forgetReceipt, setForgetReceipt] = useState<SharedMemoryForgetReceipt>();
  const forgetAttempt = useRef<{ key: string; requestId: string } | null>(null);
  const [result, setResult] = useState<{ key: string; data?: MemoryResult; error?: string }>();
  const params = slug ? new URLSearchParams({ slug, ...(cursors.length?{cursor:cursors.at(-1)!}:{}) }) : null;
  const path = "/api/shared-memory" + (params ? `?${params}` : "");
  const searching=Boolean(!slug&&query.trim());
  const key = JSON.stringify([revision,path,searching?query:null]);
  const current = result?.key === key ? result : undefined;
  const data = current?.data;
  const formatter = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });

  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const controller = new AbortController();
    void api<MemoryResult>(searching?"/api/shared-memory/search":path, {
      signal:controller.signal,timeoutMs:195_000,...(searching?{method:"POST",body:JSON.stringify({query})}:{})
    }).then((data) => {
      if (!controller.signal.aborted) setResult({ key, data });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ key, error: error instanceof ApiError ? error.message : t("sharedMemory.error") });
    });
    return () => controller.abort();
  }, [key, path, searching, query]);

  useEffect(() => {
    setHistoryState(undefined);
  }, [slug]);

  function close(): void {
    dispatch({ type: "showChat" });
    dispatch({ type: "toggleAppSettings", open: true, section: "overview" });
  }

  async function loadPageHistory(targetSlug: string, kind: "versions" | "links"): Promise<void> {
    setHistoryState({ slug: targetSlug, loading: true });
    try {
      const qs = new URLSearchParams({ slug: targetSlug, kind });
      const loaded = await api<SharedMemoryPageHistory>(`/api/shared-memory/history?${qs}`, { timeoutMs: 25_000 });
      setHistoryState({ slug: targetSlug, data: loaded });
    } catch (error) {
      setHistoryState({
        slug: targetSlug,
        error: error instanceof ApiError ? error.message : t("sharedMemory.error"),
      });
    }
  }

  async function confirmForget(factId: string): Promise<void> {
    const reason = (forgetReason.trim() || t("sharedMemory.forgetDefaultReason")).slice(0, 300);
    const attemptKey = `${factId}:${reason}`;
    if (!forgetAttempt.current || forgetAttempt.current.key !== attemptKey) {
      forgetAttempt.current = { key: attemptKey, requestId: crypto.randomUUID() };
    }
    setForgetBusy(true);
    setForgetError("");
    setForgetReceipt(undefined);
    try {
      const receipt = await api<SharedMemoryForgetReceipt>("/api/shared-memory/forget", {
        method: "POST",
        body: JSON.stringify({ requestId: forgetAttempt.current.requestId, id: factId, reason }),
        timeoutMs: 25_000,
      });
      setForgetReceipt(receipt);
      setForgetTarget("");
      setForgetReason("");
      forgetAttempt.current = null;
      refresh((n) => n + 1);
    } catch (error) {
      setForgetError(error instanceof ApiError ? error.message : t("sharedMemory.error"));
    } finally {
      setForgetBusy(false);
    }
  }

  const versionsDisabled = Boolean(capabilities && !capabilities.supported.getVersions);
  const linksDisabled = Boolean(capabilities && !capabilities.supported.getLinks);
  const forgetDisabled = Boolean(capabilities && !capabilities.supported.forget);

  return <ToolPage label={t("sharedMemory.title")}>
    <ToolPageHeader backLabel={t("settings.backTo")} backRef={back} onBack={close}>
      <h1 className={TOOL_PAGE_TITLE}>{t("sharedMemory.title")}</h1>
    </ToolPageHeader>
    <div className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6">
      <section className="mx-auto max-w-3xl space-y-4">
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          setQuery(draft);
          setSlug("");setCursors([]);
          refresh((n) => n + 1);
        }}>
          <label className="flex min-w-44 flex-1 flex-col gap-1 text-xs text-ink-secondary">
            {t("sharedMemory.search")}
            <textarea name="q" autoComplete="off" rows={3} className={INPUT+" py-2 resize-y"} value={draft} onChange={(event) => setDraft(event.target.value)} />
          </label>
          <button type="submit" className={`${INPUT} flex items-center gap-2 hover:bg-raised`}><Search size={15} aria-hidden="true" />{t("sharedMemory.searchAction")}</button>
        </form>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold text-ink">{t(slug ? "sharedMemory.detail" : query ? "sharedMemory.results" : "sharedMemory.recent")}</h2>
          {data && <p className="text-xs text-ink-secondary">GBrain · <span translate="no">{data.source}</span></p>}
        </div>
        {slug && <button type="button" className={`${INPUT} hover:bg-raised`} onClick={() => {setSlug("");setCursors([])}}>{t("sharedMemory.backToList")}</button>}
        {!current && <p role="status" className="text-sm text-ink-secondary">{t("sharedMemory.loading")}</p>}
        {current?.error && <div className="flex flex-wrap items-center gap-3" role="alert">
          <p className="break-words text-sm text-danger">{current.error}</p>
          <button type="button" onClick={() => refresh((n) => n + 1)} className={`${INPUT} hover:bg-raised`}>{t("monitoring.refresh")}</button>
        </div>}
        {forgetReceipt && <p role="status" className="break-words text-sm text-ink-secondary">
          {t("sharedMemory.forgetReceipt", { id: forgetReceipt.id, confirmation: forgetReceipt.confirmation })}
        </p>}
        {forgetError && <p role="alert" className="break-words text-sm text-danger">{forgetError}</p>}
        {data && "pages" in data && (data.pages.length ? <ul className="divide-y divide-hairline rounded-xl border border-hairline bg-card">
          {data.pages.map((page) => <li key={page.slug}>
            <button type="button" className="flex w-full min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1 rounded-lg px-4 py-3 text-start hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus"
              onClick={() => {setSlug(page.slug);setCursors([])}}>
              <span className="mr-auto break-words text-sm font-medium text-ink">{page.title}</span>
              {page.updatedAt && !Number.isNaN(Date.parse(page.updatedAt)) && <span className="text-xs text-ink-secondary">{formatter.format(new Date(page.updatedAt))}</span>}
            </button>
          </li>)}
        </ul> : <p className="text-sm text-ink-secondary">{t("sharedMemory.empty")}</p>)}
        {data && "items" in data && <p className="text-xs text-ink-secondary">
          {t("sharedMemory.windowBudget",{budget:String(data.budgetTokens??8192)})}
          {data.budgetUsed!==undefined&&" · "+t("sharedMemory.budgetUsed",{used:String(data.budgetUsed)})}
          {!!data.droppedCount&&" · "+t("sharedMemory.moreEvidence",{count:String(data.droppedCount)})}
          {data.degraded&&<span className="block text-danger">{t("sharedMemory.searchDegraded")}</span>}
        </p>}
        {data && "items" in data && (data.items.length ? <ul className="divide-y divide-hairline rounded-xl border border-hairline bg-card">
          {data.items.map((item, index) => <li key={`${item.id ?? item.slug ?? "hit"}-${index}`} className="min-w-0 space-y-2 px-4 py-3">
            {(item.title || item.slug) && <h3 className="break-words text-sm font-medium text-ink">{item.title ?? item.slug}</h3>}
            <p className="whitespace-pre-wrap break-words text-sm text-ink">{item.text}</p>
            <div className="flex flex-wrap gap-3 text-xs text-ink-secondary">
              {item.id && <span translate="no">ID: {item.id}</span>}
              {item.provenance && <span className="whitespace-pre-wrap break-words">{t("sharedMemory.provenance", { source: item.provenance })}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {item.slug && <button type="button" onClick={() => {setSlug(item.slug!);setCursors([])}} className={`${INPUT} hover:bg-raised`}>{t("sharedMemory.openPage")}</button>}
              {data.writeEnabled && item.id && <button type="button" onClick={() => { setReplaceId(item.id!); setForgetTarget(""); }} className={`${INPUT} hover:bg-raised`}>{t("sharedMemory.replaceAction")}</button>}
              {data.writeEnabled && item.id && !forgetDisabled && (forgetTarget === item.id ? <>
                <input
                  type="text"
                  maxLength={300}
                  className={INPUT}
                  value={forgetReason}
                  placeholder={t("sharedMemory.forgetReasonPlaceholder")}
                  onChange={(event) => setForgetReason(event.target.value)}
                  disabled={forgetBusy}
                />
                <button type="button" disabled={forgetBusy} onClick={() => void confirmForget(item.id!)} className={`${INPUT} text-danger hover:bg-raised`}>
                  {t("sharedMemory.forgetConfirm")}
                </button>
                <button type="button" disabled={forgetBusy} onClick={() => { setForgetTarget(""); setForgetReason(""); }} className={`${INPUT} hover:bg-raised`}>
                  {t("sharedMemory.quantRevokeCancel")}
                </button>
              </> : <button type="button" disabled={forgetBusy} onClick={() => { setForgetTarget(item.id!); setForgetError(""); }} className={`${INPUT} hover:bg-raised`}>
                {t("sharedMemory.forgetAction")}
              </button>)}
            </div>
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
          {(data.page.totalBytes!==undefined||cursors.length>0)&&<div className="flex items-center gap-3 text-xs text-ink-secondary">
            <button className={INPUT} disabled={!cursors.length} onClick={()=>setCursors(v=>v.slice(0,-1))}>{t("sharedMemory.previousPage")}</button>
            {cursors.length+1}
            <button className={INPUT} disabled={!data.page.nextCursor} onClick={()=>setCursors(v=>[...v,data.page.nextCursor!])}>{t("sharedMemory.nextPage")}</button>
            {data.page.totalBytes!==undefined&&<span>{data.page.byteEnd??0} / {data.page.totalBytes} B</span>}
          </div>}
          <div className="flex flex-wrap items-center gap-2 border-t border-hairline pt-3">
            <button
              type="button"
              className={`${INPUT} hover:bg-raised disabled:opacity-60`}
              disabled={historyState?.loading || versionsDisabled}
              onClick={() => void loadPageHistory(data.page.slug, "versions")}
            >
              {t("sharedMemory.pageVersions")}
            </button>
            <button
              type="button"
              className={`${INPUT} hover:bg-raised disabled:opacity-60`}
              disabled={historyState?.loading || linksDisabled}
              onClick={() => void loadPageHistory(data.page.slug, "links")}
            >
              {t("sharedMemory.pageLinks")}
            </button>
          </div>
          {historyState?.slug === data.page.slug && historyState.loading && <p role="status" className="text-xs text-ink-secondary">{t("sharedMemory.loading")}</p>}
          {historyState?.slug === data.page.slug && historyState.error && <p role="alert" className="break-words text-xs text-danger">{historyState.error}</p>}
          {historyState?.slug === data.page.slug && historyState.data && <details open className="rounded-lg border border-hairline bg-raised p-3 text-xs">
            <summary className="cursor-pointer font-medium text-ink">
              {t(historyState.data.kind === "versions" ? "sharedMemory.pageVersions" : "sharedMemory.pageLinks")} · <span translate="no">{historyState.data.scopeVerification}</span>
            </summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-ink-secondary" translate="no">
              {JSON.stringify(historyState.data.result, null, 2)}
            </pre>
          </details>}
        </article>}
        {data?.writeEnabled && <>
          <MemoryForm replaceId={replaceId} onClearReplace={() => setReplaceId("")} />
          <DocumentForm onOpen={target=>{setSlug(target);setCursors([]);refresh(n=>n+1)}}/>
        </>}
        <MemoryCapabilities result={capabilities} onDiscover={setCapabilities} />
        <details className="rounded-xl border border-hairline bg-card p-4" onToggle={(event) => setShowQuantHistory(event.currentTarget.open)}>
          <summary className="cursor-pointer rounded text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-focus">{t("sharedMemory.quantHistory")}</summary>
          {showQuantHistory && <QuantMemoryHistory />}
        </details>
      </section>
    </div>
  </ToolPage>;
}

function MemoryCapabilities({
  result,
  onDiscover,
}: {
  result?: SharedMemoryCapabilities;
  onDiscover: (value: SharedMemoryCapabilities | undefined) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function discover() {
    setBusy(true);
    setError("");
    onDiscover(undefined);
    try {
      onDiscover(await api<SharedMemoryCapabilities>("/api/shared-memory/capabilities", { timeoutMs: 25_000 }));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t("sharedMemory.error"));
    } finally {
      setBusy(false);
    }
  }

  return <details className="space-y-2 rounded-xl border border-hairline bg-card p-4">
    <summary className="cursor-pointer text-sm font-medium">{t("sharedMemory.capabilities")}</summary>
    <p className="text-xs text-ink-secondary">{t("sharedMemory.capabilitiesHelp")}</p>
    <p className="text-xs text-ink-secondary">{t("sharedMemory.semanticBoundaryNote")}</p>
    <button className={INPUT} type="button" disabled={busy} onClick={() => void discover()}>{t("monitoring.refresh")}</button>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {result && <>
      <p className="text-xs">
        <span translate="no">{result.source}</span> · {result.tools.length} · {result.complete ? t("sharedMemory.capabilitiesComplete") : t("sharedMemory.capabilitiesPartial")}
      </p>
      <ul className="flex flex-wrap gap-1.5 text-xs">
        {CAPABILITY_KEYS.map((flag) => <li
          key={flag}
          className="rounded-md border border-hairline bg-raised px-2 py-1 text-ink-secondary"
          translate="no"
        >
          {flag}: {result.supported[flag] ? t("sharedMemory.capabilityExposed") : t("sharedMemory.capabilityMissing")}
        </li>)}
      </ul>
      <ul className="grid grid-cols-2 gap-1 text-xs break-all" translate="no">{result.tools.map((name) => <li key={name}>{name}</li>)}</ul>
    </>}
  </details>;
}

function MemoryForm({ replaceId, onClearReplace }: { replaceId: string; onClearReplace: () => void }) {
  const [entity, setEntity] = useState("");
  const [fact, setFact] = useState("");
  const [provenance, setProvenance] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<SharedMemoryReceipt>();
  const previous = useRef<{ content: string; id: string } | null>(null);

  async function save() {
    const content = {
      entity: entity.trim(),
      fact,
      provenance: provenance.trim(),
      ...(replaceId.trim() ? { replaces: replaceId.trim() } : {}),
    };
    const serialized = JSON.stringify(content);
    setBusy(true);
    setError("");
    setReceipt(undefined);
    try {
      if (!previous.current || previous.current.content !== serialized) previous.current = { content: serialized, id: crypto.randomUUID() };
      setReceipt(await api<SharedMemoryReceipt>("/api/shared-memory/remember", {
        method: "POST", body: JSON.stringify({ ...content, requestId: previous.current.id }), timeoutMs: 195_000,
      }));
      setEntity("");
      setFact("");
      setProvenance("");
      if (replaceId) onClearReplace();
      previous.current = null;
    } catch (error) {
      setError(error instanceof ApiError ? error.message : t("sharedMemory.error"));
    } finally {
      setBusy(false);
    }
  }

  return <details className="rounded-xl border border-hairline bg-card p-4" open={Boolean(replaceId) || undefined}>
    <summary className="cursor-pointer rounded text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-focus">{t("sharedMemory.add")}</summary>
    <form className="mt-4 space-y-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {replaceId && <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-raised px-3 py-2 text-xs text-ink-secondary">
        <span>{t("sharedMemory.replacingTarget", { id: replaceId })}</span>
        <button type="button" className="underline" disabled={busy} onClick={onClearReplace}>{t("sharedMemory.quantRevokeCancel")}</button>
      </div>}
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("sharedMemory.entity")}
        <input className={INPUT} value={entity} name="entity" maxLength={160} required disabled={busy} onChange={(event) => setEntity(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("sharedMemory.fact")}
        <textarea className={`${INPUT} py-2`} value={fact} name="fact" required disabled={busy} rows={4} onChange={(event) => setFact(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("sharedMemory.reference")}
        <input className={INPUT} value={provenance} name="provenance" maxLength={500} required disabled={busy} onChange={(event) => setProvenance(event.target.value)} />
      </label>
      <button type="submit" className={`${INPUT} hover:bg-raised disabled:opacity-60`} disabled={busy || !entity.trim() || !fact.trim() || !provenance.trim()}>
        {t(busy ? "sharedMemory.saving" : "sharedMemory.save")}
      </button>
      {receipt && <p role="status" className="break-words text-sm text-ink-secondary">
        {t("sharedMemory.receipt", { id: receipt.id, status: t(`sharedMemory.status.${receipt.status}`) })}
        {receipt.replacedId ? " · replaces "+receipt.replacedId : ""}
        {receipt.degradedDedup && <span className="block text-danger">{t("sharedMemory.degradedDedup")}</span>}
        {receipt.conflictProposalRef && <span className="block">{t("sharedMemory.conflictProposal",{ref:receipt.conflictProposalRef})}</span>}
      </p>}
      {error && <p role="alert" className="break-words text-sm text-danger">{error}</p>}
    </form>
  </details>;
}

function DocumentForm({onOpen}:{onOpen:(slug:string)=>void}) {
  const [content,setContent]=useState("");
  const [receipt,setReceipt]=useState<SharedMemoryDocumentReceipt>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const attempt=useRef<{content:string;requestId:string}|undefined>(undefined);
  async function save(check=false){
    setBusy(true);setError("");
    try{
      if(!attempt.current||attempt.current.content!==content)
        attempt.current={content,requestId:crypto.randomUUID()};
      const input=attempt.current;
      const result=check
        ? await api<SharedMemoryDocumentReceipt>("/api/shared-memory/document-receipt?"+new URLSearchParams({requestId:input.requestId}),{timeoutMs:195_000})
        : await api<SharedMemoryDocumentReceipt>("/api/shared-memory/document",{method:"POST",body:JSON.stringify(input),timeoutMs:195_000});
      setReceipt(result);
      if(result.state==="committed"){setContent("");attempt.current=undefined}
    }catch(e){setError(e instanceof ApiError?e.message:t("sharedMemory.error"))}
    finally{setBusy(false)}
  }
  const pending=receipt?.state==="pending";
  return <details className="rounded-xl border border-hairline bg-card p-4">
    <summary className="cursor-pointer text-sm font-medium">{t("sharedMemory.addDocument")}</summary>
    <form className="mt-4 space-y-3" onSubmit={e=>{e.preventDefault();void save()}}>
      <p className="text-xs text-ink-secondary">{t("sharedMemory.documentHelp")}</p>
      <textarea className={INPUT+" w-full py-2"} rows={10} value={content} disabled={busy||pending}
        onChange={e=>{setContent(e.target.value);setReceipt(undefined)}} required/>
      <div className="flex flex-wrap gap-2">
        <button className={INPUT} disabled={busy||pending||!content.trim()}>{t(busy?"sharedMemory.saving":"sharedMemory.save")}</button>
        {pending&&<button type="button" className={INPUT} disabled={busy} onClick={()=>void save(true)}>{t("sharedMemory.checkDocument")}</button>}
        {receipt?.state==="committed"&&<button type="button" className={INPUT} onClick={()=>onOpen(receipt.slug)}>{t("sharedMemory.openPage")}</button>}
      </div>
      {receipt&&<p role="status" className="text-xs text-ink-secondary">{t(pending?"sharedMemory.documentPending":"sharedMemory.documentCommitted")} · {receipt.slug}{receipt.state==="committed" && receipt.searchable!==true && <span className="block">{t("sharedMemory.documentIndexUnconfirmed")}</span>}</p>}
      {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
    </form>
  </details>
}
