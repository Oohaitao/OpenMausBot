import { useRecordPage, useQuantParams } from "./record-navigation";
import { QuantPagination } from "./quant-ui";
import { useState } from "react";
import { intlLocale, t } from "@/lib/i18n";
import { useQuantQuery } from "./query";
import type { QuantSource } from "../../../shared/quant-market";

interface Ranking {
  strategy_version_id:string; name:string; version:number; state:string; evaluation_id:string;
  replay_metrics:Record<string,number|null>; replay_window:unknown; created_at:string;
}
interface Score {
  factor_name:string; category:string; ic_mean:number|null; icir:number|null;
  raw_sign_agreement_rate:number|null; sample_count:number|null; ic_7d:number|null; ic_trend:number|null;
  calc_date:string;
}
interface Result { items:Ranking[]; factors:Score[];total:number;factor_total:number }
const LISTS=["items","factors"] as const;
const FIELD="min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm";
export function StrategyRankings({account,revision}:{account:number;revision:number}) {
  const [params,update]=useQuantParams();
  const versions=useRecordPage("rank");
  const factors=useRecordPage("factor");
  const source=(params.get("rank_source")??"binance") as QuantSource;
  const symbol=params.get("rank_symbol")??"BTC";
  const period=params.get("rank_period")??"1h";
  const forward=params.get("rank_forward")??"4h";
  const sort=params.get("rank_sort")??"icir";
  const [draft,setDraft]=useState(symbol);
  const setFilter=(key:string,value:string)=>update({["rank_"+key]:value,rank_page:1,factor_page:1});
  const query=useQuantQuery<Result>("/api/quant/strategy/rankings?"+new URLSearchParams({
    account_id:String(account),source,symbol,period,forward_period:forward,sort_by:sort,
    limit:String(versions.pageSize),offset:String(versions.offset),factor_limit:String(factors.pageSize),factor_offset:String(factors.offset)}),revision,LISTS);
  const format=(value:number|null|undefined,percent=false)=>value==null?"—":new Intl.NumberFormat(intlLocale(),{style:percent?"percent":"decimal",maximumFractionDigits:4}).format(value);
  return <div className="space-y-3 text-sm">
    <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();setFilter("symbol",draft.trim().toUpperCase());}}>
      <label className="grid gap-1">{t("quant.venue")}<select className={FIELD} value={source} onChange={e=>setFilter("source",e.target.value as QuantSource)}><option value="binance">Binance</option><option value="hyperliquid">Hyperliquid</option></select></label>
      <label className="grid gap-1">{t("quant.symbol")}<input className={FIELD+" w-28"} value={draft} onChange={e=>setDraft(e.target.value.toUpperCase())} required pattern="[A-Z0-9]{1,20}"/></label>
      <label className="grid gap-1">{t("strategy.scorePeriod")}<select className={FIELD} value={period} onChange={e=>setFilter("period",e.target.value)}>{["3m","15m","1h","4h"].map(p=><option key={p}>{p}</option>)}</select></label>
      <label className="grid gap-1">{t("strategy.forwardPeriod")}<select className={FIELD} value={forward} onChange={e=>setFilter("forward",e.target.value)}>{["1h","4h","12h","24h"].map(p=><option key={p}>{p}</option>)}</select></label>
      <label className="grid gap-1">{t("strategy.scoreSort")}<select className={FIELD} value={sort} onChange={e=>setFilter("sort",e.target.value)}>{["icir","ic_mean","win_rate","sample_count"].map(p=><option key={p}>{p}</option>)}</select></label>
      <button className={FIELD} type="submit">{t("quant.refresh")}</button>
    </form>
    {query?.error && <p role="alert" className="text-danger">{query.error}</p>}
    {!query && <p role="status">{t("factor.loading")}</p>}
    {query?.data && <>
      <h4 className="font-semibold">{t("strategy.replayRanking")}</h4>
      <p className="text-ink-secondary">全部符合条件的已评估版本，按扣费净收益排序。回放区间可能不同，不代表同期表现。</p>
      <QuantPagination {...versions.pager} total={query.data.total}/>
      {!query.data.items.length && <p>{t("strategy.evidenceEmpty")}</p>}
      <ol className="divide-y divide-hairline">
        {query.data.items.map(item=><li className="py-2" key={item.strategy_version_id}>
          <details><summary className="cursor-pointer">{item.name} · v{item.version} · {format(item.replay_metrics.net_return,true)} · {item.state}</summary>
            <p className="break-all text-xs">{item.evaluation_id}</p>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify({window:item.replay_window,metrics:item.replay_metrics},null,2)}</pre>
          </details>
        </li>)}
      </ol>
      <h4 className="font-semibold">{t("strategy.factorScores")}</h4>
      <p className="text-ink-secondary">{t("strategy.factorScoresHelp")}</p>
      <QuantPagination {...factors.pager} total={query.data.factor_total}/>
      {!query.data.factors.length && <p>{t("strategy.evidenceEmpty")}</p>}
      <div className="overflow-x-auto"><table className="w-full text-start tabular-nums">
        <thead><tr>{["Factor","IC","ICIR","Raw sign %","N","IC 7d","Trend","Date"].map(label=><th className="p-2 text-start" key={label}>{label}</th>)}</tr></thead>
        <tbody className="divide-y divide-hairline">{query.data.factors.map(item=><tr key={item.factor_name}>{[item.factor_name,format(item.ic_mean),format(item.icir),format(item.raw_sign_agreement_rate,true),format(item.sample_count),format(item.ic_7d),format(item.ic_trend),item.calc_date].map((value,i)=><td className="p-2" key={i}>{value}</td>)}</tr>)}</tbody>
      </table></div>
    </>}
  </div>;
}
