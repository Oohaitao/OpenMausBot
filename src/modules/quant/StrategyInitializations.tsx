import { QuantPagination } from "./quant-ui";
import { useRecordPage } from "./record-navigation";
import { useRef, useState } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import type { QuantStrategyInitialization, QuantStrategyInitializationDetail } from "../../../shared/quant-strategy";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";

const ITEMS = ["items"] as const;
const BATCHES = ["batches"] as const;
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

export function StrategyInitializations({ revision, account }: { revision: number; account?: QuantAccount }) {
  const nav=useRecordPage("init");
  const selectedId=nav.id;
  const [target, setTarget] = useState("1");
  const [action, setAction] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionRevision, refresh] = useState(0);
  const lastRequest = useRef<{ signature: string; id: string } | undefined>(undefined);
  const scope = account ? new URLSearchParams({ account_id: String(account.id) }) : null;
  const initializations = useQuantQuery<{ items: QuantStrategyInitialization[]; has_more:boolean }>(
    scope ? "/api/quant/strategy/initializations?" + scope + "&limit="+nav.pageSize+"&offset="+nav.offset : null, revision + actionRevision, ITEMS);
  const records = initializations?.data?.items;
  const selected = records?.find((item) => item.id === selectedId) ?? records?.[0];
  const detail = useQuantQuery<QuantStrategyInitializationDetail>(
    account && selected ? "/api/quant/strategy/initialization?" + new URLSearchParams({
      account_id: String(account.id), initialization_id: selected.id,
    }) : null, revision + actionRevision, BATCHES, 5_000);
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "short" });
  const counts = new Intl.NumberFormat(intlLocale());
  const time = (value: string) => Number.isFinite(Date.parse(value)) ? dates.format(Date.parse(value)) : "—";
  const error = initializations?.error ?? detail?.error;
  const receipt = detail?.data ?? selected;
  const canCancel = receipt?.native && ["REQUESTED", "RUNNING", "WAITING_NEXT_BATCH"].includes(receipt.status);

  async function change(cancel: boolean) {
    if (!account || busy || (cancel && !receipt)) return;
    setBusy(true);
    setAction("");
    const signature = account.id + ":" + target;
    const previous = lastRequest.current;
    const attempt = previous?.signature === signature ? previous : { signature, id: crypto.randomUUID() };
    if (!cancel) lastRequest.current = attempt;
    try {
      const reply = await api<{ state: string; initialization_id?: string; reason?: string }>(
        "/api/quant/strategy/initialization-" + (cancel ? "cancel" : "start"),
        { method: "POST", body: JSON.stringify(cancel && receipt ? { account_id: account.id, initialization_id: receipt.id } :
          { account_id: account.id, target_template_count: Number(target), request_id: attempt.id }), timeoutMs: 40_000 });
      setAction(reply.reason ?? reply.state);
      if (reply.initialization_id) {
        nav.change({init_id:reply.initialization_id});
        refresh((value) => value + 1);
      }
    } catch (failure) {
      setAction(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <div className="space-y-3 text-sm">
    {records && <div className="qr-lab-list">
      <QuantPagination {...nav.pager} count={records.length} hasMore={initializations?.data?.has_more}/>
      {records.map(item=><button className="qr-row" key={item.id} type="button" aria-current={item.id===selected?.id}
        onClick={()=>nav.select(item.id)}><span><time>{time(item.created_at)}</time><strong>{item.status}</strong></span></button>)}
    </div>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {!error && ((account && !initializations) || (selected && !detail)) &&
      <p role="status" className="text-ink-secondary">{t("factor.loading")}</p>}
    {!error && !account && <p className="text-ink-secondary">{t("quant.noAccounts")}</p>}
    {!error && records?.length === 0 && <p className="text-ink-secondary">{t("strategy.noInitializations")}</p>}
    {account && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void change(false); }}>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.initializationTarget")}
        <input className={CONTROL} type="number" min={1} max={500} value={target} disabled={busy}
          onChange={(event) => setTarget(event.target.value)} required />
      </label>
      <button type="submit" className={CONTROL + " hover:bg-raised"} disabled={busy || !Number(target)}>
        {t("strategy.initializationStart")}
      </button>
      {canCancel && <button type="button" className={CONTROL + " hover:bg-raised"} disabled={busy}
        onClick={() => void change(true)}>{t("strategy.cancelJob")}</button>}
    </form>}
    {action && <p role="status" translate="no">{action}</p>}
    {receipt && <div className="space-y-2 rounded-lg border border-hairline p-3">
      <p translate="no">{receipt.status}</p>
      <p>{t("strategy.initializationProgress", {
        done: counts.format(receipt.completed_template_count), total: counts.format(receipt.target_template_count),
      })}</p>
      <progress aria-label={t("strategy.initializations")} value={receipt.completed_template_count} max={receipt.target_template_count} />
      {receipt.failure_code && <p className="text-danger" translate="no">{receipt.failure_code}</p>}
    </div>}
    {!!detail?.data?.batches.length && <ul className="space-y-2">
      {detail.data.batches.map((batch) => <li key={batch.id}>
        <details className="space-y-2 rounded-lg border border-hairline p-3">
          <summary className="cursor-pointer">
            {t("strategy.initializationBatch", { number: batch.batch_number })} · <span translate="no">{batch.status}</span>
            {" · "}{counts.format(batch.completed_count)} / {counts.format(batch.requested_count)}
            {batch.metrics?.rejected?.length ? " · -" + counts.format(batch.metrics.rejected.length) : ""}
          </summary>
          {!!batch.jobs.length && <ul className="divide-y divide-hairline">
            {batch.jobs.map((job) => <li className="flex flex-wrap gap-x-3 gap-y-1 py-2" key={job.id} translate="no">
              <span>{job.symbol ?? "—"}</span>
              {job.research_mode && <span>{job.research_mode}</span>}
              <span>{job.state}</span>
              <span className="break-all">{job.phase ?? job.conclusion ?? job.id}</span>
              {job.error_code && <span className="break-all text-danger">{job.error_code}</span>}
            </li>)}
          </ul>}
        </details>
      </li>)}
    </ul>}
  </div>;
}
