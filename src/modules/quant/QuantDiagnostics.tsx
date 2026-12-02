import { useState } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { useQuantQuery } from "./query";

type LogSource = "engine" | "research" | "professional";
type Diagnostic = {
  id: string;
  source: LogSource;
  state: string;
  target_type: string;
  target_id: string;
  observed_at: number;
  error_code: string | null;
  reason: string | null;
};
const ACCOUNT_LIST = ["accounts"] as const;
const ITEM_LIST = ["items"] as const;
const SOURCES = ["engine", "research", "professional"] as const;
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

export function QuantDiagnostics() {
  const [accountId, setAccountId] = useState("");
  const [source, setSource] = useState("");
  const [window, setWindow] = useState(() => ({ days: 1, since: Math.floor(Date.now() / 1000) - 86400 }));
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts", 0, ACCOUNT_LIST);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const query = account ? new URLSearchParams({ account_id: String(account.id), since: String(window.since), limit: "200" }) : null;
  const records = useQuantQuery<{ items: Diagnostic[] }>(query ? "/api/quant/diagnostics?" + query : null, 0, ITEM_LIST, 10_000);
  const failure = accounts?.error ?? records?.error;
  const rows = records?.data?.items.filter((record) => !source || record.source === source);
  const time = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "medium" });

  return <section className="mx-auto max-w-7xl space-y-4">
    <h2 className="text-lg font-semibold text-ink">{t("quant.diagnostics")}</h2>
    <div className="flex flex-wrap gap-2">
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.account")}
        <select className={CONTROL} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => setAccountId(event.target.value)}>
          {!account && <option value="">—</option>}
          {accounts?.data?.accounts.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.diagnosticsTime")}
        <select className={CONTROL} value={window.days} onChange={(event) => {
          const days = Number(event.target.value);
          setWindow({ days, since: Math.floor(Date.now() / 1000) - days * 86400 });
        }}>
          <option value={1}>{t("quant.diagnosticsDay")}</option>
          <option value={7}>{t("quant.diagnosticsWeek")}</option>
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.diagnosticsSource")}
        <select className={CONTROL} value={source} onChange={(event) => setSource(event.target.value)}>
          <option value="">{t("quant.diagnosticsAll")}</option>
          {SOURCES.map((value) => <option value={value} key={value}>{value}</option>)}
        </select>
      </label>
    </div>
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
            <td className="min-w-44 break-all p-3" translate="no">{record.target_type}<br />{record.target_id}</td>
            <td className="min-w-44 break-words p-3" translate="no">{record.state}
              {(record.error_code || record.reason) && <p className="text-ink-secondary">{record.error_code ?? record.reason}</p>}
            </td>
          </tr>)}
        </tbody>
      </table>
    </div>}
  </section>;
}
