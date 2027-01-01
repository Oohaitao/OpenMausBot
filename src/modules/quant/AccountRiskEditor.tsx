import { useState } from "react";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import type { QuantMarketType } from "../../../shared/quant-market";
import { isLeverage } from "../../../shared/account-risk";
import type { EquityRiskSettings } from "../../../shared/quant-trading";
import { qtr } from "./quant-ui";
import {
  accountRiskFields, draftLimits, riskFields, riskInput, riskUnit, sameLimits,
  type AccountLimits, type RiskDraft,
} from "./risk-input";

const endpoint = "/api/quant/trading/risk-settings";
export const riskPath = (id:number, market:QuantMarketType) => endpoint+"?market_type="+market+"&account_id="+id;

// Mount a fresh form for each account. Never seed a missing or incomplete row with local defaults.
export function AccountRiskEditor({ account, market, settings, onSaved }: {
  account:number; market:QuantMarketType; settings:EquityRiskSettings; onSaved:()=>void;
}) {
  const [edit,setEdit] = useState<{base:Partial<AccountLimits>|null; draft:RiskDraft}>();
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState("");
  const [verified,setVerified] = useState<{source:EquityRiskSettings; limits:AccountLimits}>();
  if (!settings.limits && !(settings.limits===null && (settings.risk_error==="ACCOUNT_RISK_INVALID" ||
      settings.risk_error==="ACCOUNT_RISK_NOT_CONFIGURED"))) {
    return <p role="alert" className="qx-card p-3 text-sm text-danger">
      {qtr("Unable to read account limits.","未能读取账户边界，请刷新后重试。")}
    </p>;
  }
  const current = verified?.source === settings ? verified.limits : settings.limits;
  const saved = current ?? settings.saved_fields ?? null;
  const changed = edit && !sameLimits(edit.base,saved);
  const base = edit ? edit.base : saved;
  const draft = edit?.draft ?? {};
  const {limits,field,error:invalid} = draftLimits(base,draft);
  const canSave = !!edit && !!limits && !changed && !saving && !sameLimits(limits,current);

  async function save() {
    if (!canSave || !limits) return;
    setSaving(true);
    setError("");
    try {
      const reply = await api<{limits:AccountLimits}>(endpoint,{
        method:"POST", body:JSON.stringify({account_id:account,market_type:market,limits}),
      });
      const check = await api<EquityRiskSettings>(riskPath(account,market));
      if (!sameLimits(reply.limits,limits) || !sameLimits(check.limits,limits)) {
        setError(qtr("Saved limits could not be verified. Refresh this account.",
          "保存回执与账户回读不一致，请刷新核对。"));
        onSaved();
        return;
      }
      setVerified({source:settings,limits});
      setEdit(undefined);
      onSaved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSaving(false);
    }
  }

  return <form className="qx-card flex min-w-0 flex-col gap-2.5 p-3" onSubmit={e=>{e.preventDefault();void save();}}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-xs font-semibold text-ink sm:text-sm">
        {qtr("Position and stop limits for this account","当前账户的仓位与止损边界")} #{account}
      </strong>
      <button type="submit" disabled={!canSave}
        className="qx-pill-active min-h-7 rounded-md px-2.5 text-[11px] font-medium disabled:opacity-50">
        {qtr("Save limits","保存账户边界")}
      </button>
    </div>
    {!current && <p role="status" className="text-xs text-warning">
      {settings.risk_error === "ACCOUNT_RISK_INVALID"
        ? qtr("Complete all limits before opening or adding exposure.","账户边界未完整生效，请补齐后保存。保存前禁止开仓和加仓。")
        : qtr("No account limits. Complete all fields to save.","当前账户尚未配置，请完整填写后保存。")}
    </p>}
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {accountRiskFields.map(key=>{
        const [label,maximum] = riskFields[key];
        return <label key={key} className="min-w-0 rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5">
          <span className="block text-[11px] text-ink-secondary">{t(label)}</span>
          <span className="mt-0.5 flex items-center gap-1 font-mono text-xs font-semibold text-ink">
            <input type="number" name={key} required disabled={saving}
              min={isLeverage(key)?1:0} max={maximum} step={isLeverage(key)?1:"any"}
              value={draft[key] ?? (base?.[key] != null ? riskInput(key,base[key]) : "")}
              onChange={e=>{
                setError("");
                setEdit({base,draft:{...draft,[key]:e.target.value}});
              }}
              className="w-full min-w-0 bg-transparent text-xs font-semibold tabular-nums focus-visible:outline-focus"/>
            <span>{riskUnit(key)}</span>
          </span>
        </label>;
      })}
    </div>
    <p className="text-xs text-ink-secondary">
      {qtr("Single-entry and total margin limits use account equity. Stop risk uses position margin. A hard stop is required. Fixed take-profit is optional. Both distances use entry price. Leverage is checked, never automatically increased.",
        "单次和累计保证金上限按账户净值计算。止损风险上限按该仓保证金计算。开仓和加仓必须设硬止损，固定止盈可选。两项最小距离均按入场价计算。系统不会自动调高杠杆。")}
    </p>
    {changed && <p role="alert" className="text-xs text-warning">
      {qtr("Limits changed while editing.","编辑期间账户边界已更新。")}
      <button type="button" disabled={saving} className="underline" onClick={()=>{setEdit(undefined);setError("");}}>
        {qtr("Reload limits","放弃草稿并读取新值")}
      </button>
    </p>}
    {edit && invalid==="leverage" && <p role="alert" className="text-xs text-danger">
      {qtr("Minimum leverage cannot exceed maximum leverage.","最小杠杆不能大于最大杠杆。")}
    </p>}
    {edit && invalid==="budget" && <p role="alert" className="text-xs text-danger">{t("trading.marginBudgetError")}</p>}
    {field && draft[field]!==undefined && <p role="alert" className="text-xs text-danger">
      {t(riskFields[field][0])}
      {isLeverage(field)?qtr(" must be an integer from 1 to 100.","须为 1 至 100 的整数。"):
        qtr(" must be > 0% and ≤ ","须 > 0% 且 ≤ ") + riskFields[field][1]+"%"}
    </p>}
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {!edit && verified && sameLimits(verified.limits,current) && <p role="status" className="text-xs text-success">{t("trading.riskSaved")}</p>}
  </form>;
}
