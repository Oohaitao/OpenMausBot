import { useState } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import type { QuantMemoryCleanupStatus, QuantMemoryHistory as History } from "../../../shared/shared-memory";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "../quant/query";

const LISTS = ["items", "episodes", "legacy_receipts", "matured_outcomes"] as const;
const ACCOUNTS = ["accounts"] as const;
const FIELD = "min-h-11 min-w-0 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

export function QuantMemoryHistory({ fixedAccount }: { fixedAccount?: number } = {}) {
  const [accountId, setAccountId] = useState("");
  const [memoryId, setMemoryId] = useState("");
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [confirmId, setConfirmId] = useState("");
  const [confirmRetire, setConfirmRetire] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanup, setCleanup] = useState<QuantMemoryCleanupStatus>();
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(fixedAccount == null ? "/api/quant/accounts" : null, revision, ACCOUNTS);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const selectedAccount = fixedAccount ?? account?.id;
  const history = useQuantQuery<History>(selectedAccount != null ? "/api/quant/memory/history?" +
    new URLSearchParams({ account_id: String(selectedAccount) }) : null, revision, LISTS, 10000);
  const data = history?.data;
  const selected = data?.items.find((item) => item.id === memoryId) ?? data?.items[0];
  const mappings = data?.legacy_mappings ?? [];
  const mappingSummary = data?.mapping_summary ?? null;
  const retiredPublished = mappingSummary?.retired_index_published ?? cleanup?.counts.retired_index_published ?? 0;
  const format = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });
  const time = (epoch: number) => format.format(epoch * 1_000);
  const error = actionError || accounts?.error || history?.error;

  async function revoke() {
    if (!selected || selectedAccount == null || confirmId !== selected.id) return;
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      await api("/api/quant/memory/revoke", { method: "POST", body: JSON.stringify({ account_id: selectedAccount, memory_id: selected.id }) });
      setConfirmId("");
      refresh((n) => n + 1);
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function inspectCleanup(checkRemote: boolean) {
    if (selectedAccount == null) return;
    setCleanupBusy(true);
    setActionError("");
    try {
      const qs = new URLSearchParams({ account_id: String(selectedAccount), check_remote: checkRemote ? "true" : "false" });
      setCleanup(await api<QuantMemoryCleanupStatus>(`/api/quant/memory/cleanup-status?${qs}`, { timeoutMs: 25_000 }));
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : t("quant.unavailable"));
    } finally {
      setCleanupBusy(false);
    }
  }

  async function retireIndex() {
    if (selectedAccount == null || !confirmRetire) return;
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      const reply = await api<{ status: string; staged: Array<{ id: string; status: string }>; unverified_count: number }>(
        "/api/quant/memory/retire-index",
        { method: "POST", body: JSON.stringify({ account_id: selectedAccount, request_id: crypto.randomUUID() }) },
      );
      setConfirmRetire(false);
      setActionNotice(t("sharedMemory.retireIndexQueued", { count: reply.staged.length, status: reply.status }));
      refresh((n) => n + 1);
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  const revocableEngine = selected?.engine_type === "FACTOR_DRIVEN" || selected?.engine_type === "CONFIG_DRIVEN";

  return <section className="mt-3 space-y-3 text-sm">
    <div className="flex flex-wrap items-end gap-3">
      {fixedAccount == null && <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.account")}
        <select className={FIELD} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => { setAccountId(event.target.value); setMemoryId(""); setConfirmId(""); setConfirmRetire(false); setCleanup(undefined); setActionNotice(""); }}>
          {!account && <option value="">—</option>}
          {accounts?.data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("sharedMemory.quantRecord")}
        <select className={FIELD} value={selected?.id ?? ""} disabled={!selected} onChange={(event) => { setMemoryId(event.target.value); setConfirmId(""); }}>
          {!selected && <option value="">—</option>}
          {data?.items.map((item) => <option key={item.id} value={item.id}>
            {item.symbol} · {item.memory_type} · {time(item.created_at)}
          </option>)}
        </select>
      </label>
      <button type="button" className={FIELD + " hover:bg-raised"} onClick={() => refresh((value) => value + 1)}>
        {t("monitoring.refresh")}
      </button>
    </div>
    {error && <p role="alert" className="break-words text-danger">{error}</p>}
    {actionNotice && <p role="status" className="break-words text-xs text-ink-secondary">{actionNotice}</p>}
    {!error && ((fixedAccount == null && !accounts) || (selectedAccount != null && !history)) && <p role="status" className="text-ink-secondary">{t("sharedMemory.loading")}</p>}
    {!error && accounts?.data?.accounts.length === 0 && <p className="text-ink-secondary">{t("quant.noAccounts")}</p>}
    {!error && data && !data.items.length && !data.episodes.length && !data.legacy_receipts.length && !mappings.length &&
      <p className="text-ink-secondary">{t("sharedMemory.empty")}</p>}
    {selected && <article className="space-y-2 rounded-lg border border-hairline p-3">
      <p className="break-words" translate="no">{selected.symbol} · {selected.market_source} · {selected.verification_status}</p>
      {selected.finding && <p className="whitespace-pre-wrap break-words">{selected.finding}</p>}
      <dl className="grid gap-2 sm:grid-cols-2">
        <div><dt className="text-xs text-ink-secondary">{t("sharedMemory.quantRecord")}</dt><dd className="break-all" translate="no">{selected.id}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("sharedMemory.quantRemote")}</dt><dd className="break-all" translate="no">{selected.gbrain_id ?? "—"}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("sharedMemory.reference")}</dt>
          <dd className="break-all" translate="no">{[selected.evidence_origin, selected.evidence_ref].join(" · ")}</dd>
        </div>
        <div><dt className="text-xs text-ink-secondary">{t("sharedMemory.quantDelivery")}</dt>
          <dd className="break-all" translate="no">{[selected.receipt_operation, selected.receipt_status, selected.receipt_error, selected.receipt_id,
            selected.receipt_delivered_at].filter(Boolean).join(" · ") || "—"}</dd>
        </div>
      </dl>
      {selected.revoked_at != null ? <div className="space-y-1"><p className="text-xs text-ink-secondary">{t("sharedMemory.quantRevoked")} · {time(selected.revoked_at)}</p>
        {revocableEngine && selected.receipt_status !== "succeeded" && selected.receipt_status !== "exhausted" && <button type="button" className={FIELD} disabled={busy} onClick={() => setConfirmId(selected.id)}>{t("sharedMemory.quantResumeRevocation")}</button>}
        {confirmId === selected.id && <button type="button" className={FIELD} disabled={busy} onClick={() => void revoke()}>{t("sharedMemory.quantRevoke")}</button>}
      </div> :
        revocableEngine && <div className="flex flex-wrap items-center gap-2">
          {confirmId === selected.id ? <><p className="text-xs text-ink-secondary">{t("sharedMemory.quantRevokeHelp")}</p>
            <button className={FIELD + " text-danger"} disabled={busy} onClick={() => void revoke()}>{t("sharedMemory.quantRevoke")}</button>
            <button className={FIELD} onClick={() => setConfirmId("")} disabled={busy}>{t("sharedMemory.quantRevokeCancel")}</button></> :
            <button className={FIELD} disabled={busy} onClick={() => setConfirmId(selected.id)}>{t("sharedMemory.quantRevoke")}</button>}
        </div>}
    </article>}
    {selectedAccount != null && <div className="space-y-2 rounded-lg border border-hairline p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-xs font-medium text-ink">{t("sharedMemory.cleanupTitle")}</strong>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={`${FIELD} hover:bg-raised`} disabled={cleanupBusy} onClick={() => void inspectCleanup(false)}>
            {t("sharedMemory.cleanupInspectLocal")}
          </button>
          <button type="button" className={`${FIELD} hover:bg-raised`} disabled={cleanupBusy} onClick={() => void inspectCleanup(true)}>
            {t("sharedMemory.cleanupInspectRemote")}
          </button>
        </div>
      </div>
      {retiredPublished > 0 && <div className="flex flex-wrap items-center gap-2">
        {confirmRetire ? <>
          <p className="text-xs text-ink-secondary">{t("sharedMemory.retireIndexHelp")}</p>
          <button type="button" className={`${FIELD} text-danger hover:bg-raised`} disabled={busy} onClick={() => void retireIndex()}>
            {t("sharedMemory.retireIndexConfirm")}
          </button>
          <button type="button" className={`${FIELD} hover:bg-raised`} disabled={busy} onClick={() => setConfirmRetire(false)}>
            {t("sharedMemory.quantRevokeCancel")}
          </button>
        </> : <button type="button" className={`${FIELD} hover:bg-raised`} disabled={busy} onClick={() => setConfirmRetire(true)}>
          {t("sharedMemory.retireIndexAction", { count: retiredPublished })}
        </button>}
      </div>}
      {cleanup && <div className="space-y-1 text-xs text-ink-secondary">
        <p translate="no">
          {t("sharedMemory.cleanupStatus")}: <strong className="text-ink">{cleanup.status}</strong>
          {cleanup.counts.remote_default_active_facts != null ? ` · default observed active: ${cleanup.counts.remote_default_active_facts}` : ""}
        </p>
        <p translate="no">
          adaptive={cleanup.counts.adaptive_active} (pending forget={cleanup.counts.adaptive_pending_forget}) · retired_index={cleanup.counts.retired_index_published} (pending={cleanup.counts.retired_index_pending_forget}) · classic={cleanup.counts.classic_recorded_remote} (unverified={cleanup.counts.classic_unverified_remote}) · ecosystem={cleanup.counts.ecosystem_delivered} (unverified={cleanup.counts.ecosystem_unverified_remote})
        </p>
        {cleanup.native_inventory && <p translate="no">native inventory · private={cleanup.native_inventory.private_active} · retired={cleanup.native_inventory.retired_active} · unattributed={cleanup.native_inventory.unattributed_owner_facts} · pending={cleanup.native_inventory.pending_native_writes}</p>}
        {!!cleanup.native_inventory?.owner_review.length && <details className="space-y-1">
          <summary className="cursor-pointer font-medium">{t("sharedMemory.nativeOwnerReview")} ({cleanup.native_inventory.owner_review.length})</summary>
          <p>{t("sharedMemory.nativeOwnerReviewHelp")}</p>
          <ul className="max-h-48 divide-y divide-hairline overflow-auto" translate="no">
            {cleanup.native_inventory.owner_review.map(item=><li key={item.source_id+":"+item.fact_id} className="py-1 break-all">{item.source_id} · #{item.fact_id} · {item.entity} · {item.status}</li>)}
          </ul>
        </details>}
        {!cleanup.coverage_complete && <p className="text-danger" translate="no">{t("sharedMemory.cleanupCoverageUnverified")}</p>}
        {cleanup.blockers.length > 0 && <p className="break-all text-danger" translate="no">
          {t("sharedMemory.cleanupBlockers")}: {cleanup.blockers.join(" · ")}
        </p>}
      </div>}
    </div>}
    {mappings.length > 0 && <details>
      <summary className="cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-focus">
        {t("sharedMemory.legacyMappings")} ({mappingSummary?.total ?? mappings.length})
      </summary>
      {data?.identities && <p className="mt-1 break-all text-xs text-ink-secondary" translate="no">
        {t("sharedMemory.canonicalTarget")}: {data.identities.canonical_source} · {data.identities.adaptive_entity} · {data.identities.classic_entity} · retired={data.identities.retired_sources.join(",")}
      </p>}
      <ul className="mt-2 max-h-60 divide-y divide-hairline overflow-auto">
        {mappings.map((item) => <li key={item.mapping_id} className="space-y-0.5 py-2 text-xs break-all" translate="no">
          <div>{item.origin_family} · {item.identity_status} · target={item.consolidation_target.source_id}/{item.consolidation_target.action}</div>
          <div className="text-ink-secondary">
            src={item.original_source ?? "unrecorded"} · entity={item.original_entity} · remote={item.remote_id ?? "—"} · local={item.local_evidence_ref} ({item.local_evidence_status})
          </div>
          {(item.receipt_operation || item.receipt_status || item.receipt_confirmation || item.receipt_error) && <div className="text-ink-secondary">
            {[item.receipt_operation, item.receipt_status, item.receipt_confirmation, item.receipt_error, item.receipt_id].filter(Boolean).join(" · ")}
          </div>}
        </li>)}
      </ul>
    </details>}
    {!!data?.episodes.length && <details>
      <summary className="cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-focus">{t("sharedMemory.quantEpisodes")}</summary>
      <ul className="max-h-52 divide-y divide-hairline overflow-auto">
        {data.episodes.map((item) => <li key={item.id} className="break-all py-2 text-xs" translate="no">
          {[item.symbol, item.market_source, item.trade_id, item.status, item.id, item.reflection_run_id, item.error_code].filter(Boolean).join(" · ")}
        </li>)}
      </ul>
    </details>}
    {!!data?.legacy_receipts.length && <details>
      <summary className="cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-focus">{t("sharedMemory.quantLegacy")}</summary>
      <ul className="max-h-52 divide-y divide-hairline overflow-auto">
        {data.legacy_receipts.map((item) => <li key={item.id} className="break-all py-2 text-xs" translate="no">
          {[item.operation, item.trade_id, item.memory_id, item.status, item.id, item.error_code, item.delivered_at, item.source_id, item.local_memory_id, item.confirmation, item.identity_status].filter(Boolean).join(" · ")}
        </li>)}
      </ul>
    </details>}
    {!!data?.matured_outcomes.length && <details>
      <summary className="cursor-pointer">{t("sharedMemory.quantMaturedOutcomes")}</summary>
      <ul className="max-h-52 divide-y divide-hairline overflow-auto">{data.matured_outcomes.map((item) => <li key={item.id} className="break-all py-2 text-xs">{item.symbol} · {item.horizon_seconds / 3600} h · {time(item.cutoff)} · {item.interpretation} · {item.id}</li>)}</ul>
    </details>}
  </section>;
}
