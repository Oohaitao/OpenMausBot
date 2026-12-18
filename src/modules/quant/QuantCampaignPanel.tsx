import { QuantPagination } from "./quant-ui";
import { useRecordPage } from "./record-navigation";
import { useRef, useState } from "react";
import type { QuantCampaign } from "../../../shared/quant-campaign";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";

const ITEMS = ["items"] as const;
const BUTTON = "min-h-11 rounded-lg border border-hairline px-3 text-sm hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";

export function QuantCampaignPanel({ accountId, onSelectJob }: { accountId: number; onSelectJob?: (id: string) => void }) {
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const requestKey = useRef("");
  const nav=useRecordPage("campaign");
  const selectedId=nav.id;
  const query = useQuantQuery<{ items: QuantCampaign[];has_more:boolean }>(
    "/api/quant/strategy/research-campaigns?" + new URLSearchParams({ account_id: String(accountId),limit:String(nav.pageSize),offset:String(nav.offset) }), revision, ITEMS);
  const items = query?.data?.items ?? [];
  const selected = items.find((item) => item.campaign_id === selectedId) ?? items[0];
  const date = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "short" });

  async function act(operation: "start" | "finalize") {
    setBusy(true);
    setMessage("");
    try {
      requestKey.current ||= crypto.randomUUID();
      const payload = operation === "start" ? { account_id: accountId, request_key: requestKey.current }
        : { account_id: accountId, campaign_id: selected?.campaign_id, accept_interrupted: true };
      const result = await api<{ state: string; campaign_id: string } | { state: "UNAVAILABLE"; reason: string }>(
        "/api/quant/strategy/research-campaign-" + operation, { method: "POST", body: JSON.stringify(payload) });
      if ("reason" in result) {
        setMessage(result.reason);
      } else {
        if (operation === "start") requestKey.current = "";
        nav.change({campaign_id:result.campaign_id});
        setMessage(result.state);
        refresh((previous) => previous + 1);
      }
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <section className="space-y-3 rounded-lg border border-hairline p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-medium">{t("campaign.title")}</h4>
      <button type="button" className={BUTTON} disabled={busy || !query?.data}
        onClick={() => void act("start")}>{t("campaign.start")}</button>
    </div>
    {query?.error && <p role="alert" className="text-danger">{query.error}</p>}
    {!query && <p role="status">{t("factor.loading")}</p>}
    {query?.data && !items.length && <p className="text-ink-secondary">{t("campaign.empty")}</p>}
    {message && <p role="status" className="break-words">{message}</p>}
    {query?.data && <QuantPagination {...nav.pager} hasMore={query.data.has_more} count={items.length}/>}
    {selected && <>
      <div className="qr-lab-list">{items.map(item=><button type="button" key={item.campaign_id} className="qr-row"
        aria-current={selected.campaign_id===item.campaign_id} onClick={()=>nav.select(item.campaign_id)}>
        <span><time>{item.created_at?date.format(Date.parse(item.created_at)):item.campaign_id}</time><strong>{item.state}</strong></span>
        <small>{item.error_code || item.training_jobs.length+" 个训练作业"}</small>
      </button>)}</div>
      {selected.error_code && <p role="alert" className="break-words text-danger">{selected.error_code}</p>}
      <p className="break-all font-mono text-xs text-ink-secondary" translate="no">{selected.campaign_id}</p>
      {selected.bot_origin&&<p className="break-all text-xs text-ink-secondary">{t("quant.taskOrigin")} · {selected.bot_origin.bot_id} / {selected.bot_origin.thread_id}</p>}
      <dl className="grid grid-cols-2 gap-3 tabular-nums sm:grid-cols-3">
        <div><dt>{t("campaign.topics")}</dt><dd>{selected.training_jobs.length}</dd></div>
        <div><dt>{t("campaign.frozen")}</dt><dd>{selected.frozen_count}</dd></div>
        <div><dt>{t("campaign.replays")}</dt><dd>{selected.evaluations.length}</dd></div>
      </dl>
      {selected.native && selected.state === "WAITING_CONTINUATION" && <button type="button" className={BUTTON}
        disabled={busy} onClick={() => void act("finalize")}>{t("campaign.finishInterrupted")}</button>}
      {!!selected.topics.length && <details>
        <summary className="cursor-pointer py-2 font-medium">{t("campaign.topics")}</summary>
        <ul className="divide-y divide-hairline">
          {selected.topics.map((topic) => <li key={topic.job_id} className="break-words py-1">
            {onSelectJob ? <button type="button" className="min-h-11 text-start underline" onClick={() => onSelectJob(topic.job_id)}>
              {topic.symbol} · {topic.hypothesis}</button> : <span>{topic.symbol} · {topic.hypothesis}</span>}
          </li>)}
        </ul>
      </details>}
      {!!selected.excluded.length && <details>
        <summary className="cursor-pointer py-2 font-medium">{t("campaign.excluded")} ({selected.excluded.length})</summary>
        <ul className="space-y-1 break-words text-ink-secondary">{selected.excluded.map((row, index) =>
          <li key={row.job_id + ":" + index}>{row.combination_id ?? row.job_id} · {(row.reasons ?? [row.reason]).join(" · ")}</li>)}</ul>
      </details>}
      {!!selected.evaluations.length && <ul className="divide-y divide-hairline">
        {selected.evaluations.map((row, index) => <li className="space-y-1 break-words py-2" key={row.evaluation_id ?? index}>
          <p>{row.rank ? "#" + row.rank + " · " : ""}{row.name ?? row.strategy_version_id ?? row.job_id} · {row.state}</p>
          {row.validation_job_id && onSelectJob && <button type="button" className="min-h-11 break-all text-start underline"
            onClick={() => onSelectJob(row.validation_job_id!)}>{row.validation_job_id}</button>}
          {row.review && <p>{t("campaign.approvals")} · {row.review.state} · <span className="break-all">{row.review.review_id}</span></p>}
          {(row.error_code || row.rejection_reasons?.length) ? <p className="text-ink-secondary">
            {[row.error_code, ...(row.rejection_reasons ?? [])].filter(Boolean).join(" · ")}</p> : null}
        </li>)}
      </ul>}
      {selected.freeze_hash && <p className="break-all font-mono text-xs text-ink-secondary" translate="no">{selected.freeze_hash}</p>}
      <p className="text-ink-secondary">{t("campaign.evidence")}</p>
    </>}
  </section>;
}
