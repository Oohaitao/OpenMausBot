import { useState } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import type { QuantMemoryHistory as History } from "../../../shared/shared-memory";
import { intlLocale, t } from "@/lib/i18n";
import { useQuantQuery } from "../quant/query";

const LISTS = ["items", "episodes", "legacy_receipts"] as const;
const ACCOUNTS = ["accounts"] as const;
const FIELD = "min-h-11 min-w-0 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

export function QuantMemoryHistory({fixedAccount}:{fixedAccount?:number} = {}) {
  const [accountId, setAccountId] = useState("");
  const [memoryId, setMemoryId] = useState("");
  const [revision, refresh] = useState(0);
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(fixedAccount == null ? "/api/quant/accounts" : null, revision, ACCOUNTS);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const selectedAccount = fixedAccount ?? account?.id;
  const history = useQuantQuery<History>(selectedAccount != null ? "/api/quant/memory/history?" +
    new URLSearchParams({ account_id: String(selectedAccount) }) : null, revision, LISTS);
  const data = history?.data;
  const selected = data?.items.find((item) => item.id === memoryId) ?? data?.items[0];
  const format = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });
  const time = (epoch: number) => format.format(epoch * 1_000);
  const error = accounts?.error ?? history?.error;

  return <section className="mt-3 space-y-3 text-sm">
    <div className="flex flex-wrap items-end gap-3">
      {fixedAccount == null && <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.account")}
        <select className={FIELD} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => { setAccountId(event.target.value); setMemoryId(""); }}>
          {!account && <option value="">—</option>}
          {accounts?.data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("sharedMemory.quantRecord")}
        <select className={FIELD} value={selected?.id ?? ""} disabled={!selected} onChange={(event) => setMemoryId(event.target.value)}>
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
    {!error && ((fixedAccount == null && !accounts) || (selectedAccount != null && !history)) && <p role="status" className="text-ink-secondary">{t("sharedMemory.loading")}</p>}
    {!error && accounts?.data?.accounts.length === 0 && <p className="text-ink-secondary">{t("quant.noAccounts")}</p>}
    {!error && data && !data.items.length && !data.episodes.length && !data.legacy_receipts.length &&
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
          <dd className="break-all" translate="no">{[selected.receipt_status, selected.receipt_error, selected.receipt_id,
            selected.receipt_delivered_at].filter(Boolean).join(" · ") || "—"}</dd>
        </div>
      </dl>
    </article>}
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
          {[item.operation, item.trade_id, item.memory_id, item.status, item.id, item.error_code, item.delivered_at].filter(Boolean).join(" · ")}
        </li>)}
      </ul>
    </details>}
  </section>;
}
