import { useState } from "react";
import { CLI_ENGINES, CLI_DIFFICULTIES, cliEngineForDriver, normalizeCliExecutionConfig, type CliExecutionConfig, type CliEngine, type CliDifficulty } from "../../shared/agent-cli-config";
import { offeredEffortLevels, type ModelSelection } from "../../shared/wire";
import { api, type ConfigStatus } from "@/state/store";
import { sameFields, useStoreActions, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { SettingsGroup, SettingsRows, SettingRow, Switch } from "./SettingsPrimitives";
import { Select } from "./Select";
import { effortLabel } from "./ModelPicker";

const names = { codex: "Codex CLI", agy: "Antigravity CLI", grokBuild: "Grok Build" };
const tiers = { normal: "普通任务", medium: "中等任务", complex: "复杂任务" };

export function CliExecutionSettings() {
  const state = useStoreSelector(s => ({ instances: s.instances, config: s.config }), sameFields);
  const dispatch = useStoreDispatch(), { refreshModels } = useStoreActions();
  const [draft, setDraft] = useState<CliExecutionConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const value = draft ?? normalizeCliExecutionConfig(state.config?.cliExecution);
  const change = (next: CliExecutionConfig) => { setDraft(next); setMessage(""); };
  const update = (engine: CliEngine, tier: CliDifficulty, selection: ModelSelection | null) =>
    change({ ...value, engines: { ...value.engines, [engine]: { ...value.engines[engine], [tier]: selection } } });
  const save = async () => {
    setBusy(true); setMessage("");
    try {
      const config = await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ cliExecution: value }) });
      dispatch({ type: "configStatus", config }); setDraft(null); setMessage("已保存 CLI 执行资源配置。");
    } catch (error) { setMessage(error instanceof Error ? error.message : "保存失败"); }
    finally { setBusy(false); }
  };
  const refresh = async (engine: CliEngine) => {
    setBusy(true); setMessage("");
    try {
      for (const instance of state.instances.filter(i => cliEngineForDriver(i.driverKind) === engine)) await refreshModels(instance.instanceId);
      setMessage("已请求刷新，请查看模型目录及可用状态。");
    } catch (error) { setMessage(error instanceof Error ? error.message : "刷新失败"); }
    finally { setBusy(false); }
  };
  return <SettingsGroup label="CLI 能力配置" description="只用于明确交办的执行任务。对话、规划与投资判断使用智能体单独选择的 API。" block="cli-capability">
    {CLI_ENGINES.map(engine => {
      const instances = state.instances.filter(i => cliEngineForDriver(i.driverKind) === engine);
      const choices = instances.flatMap(instance => instance.models.options.filter(m => !m.orgBlocked && !m.needsCliUpdate && !instance.policy && !instance.modelsUnconfirmed && !instance.modelsUnreadable && instance.snapshot.state === "available" && instance.snapshot.authenticated !== false)
        .map(model => ({ instance, model, key: JSON.stringify([instance.instanceId, model.id]) })));
      return <SettingsRows key={engine}>
        <SettingRow title={names[engine]} subtitle={instances.map(i => i.displayName + (i.snapshot.version ? " · " + i.snapshot.version : "") + (i.snapshot.state !== "available" ? " · 不可用" : i.modelsUnconfirmed || i.modelsUnreadable ? " · 目录待确认" : i.snapshot.authenticated === false ? " · 未登录" : "")).join(" / ") || "未接入"}>
          <button type="button" className="text-[13px] text-ink-secondary hover:text-ink" disabled={busy || !instances.length} onClick={() => void refresh(engine)}>刷新模型</button>
        </SettingRow>
        {CLI_DIFFICULTIES.map(tier => {
          const selection = value.engines[engine][tier];
          const key = selection ? JSON.stringify([selection.instanceId, selection.model]) : "";
          const selected = choices.find(c => c.key === key);
          const savedInstance = instances.find(i => i.instanceId === selection?.instanceId);
          const awaitingCatalog = savedInstance?.snapshot.state === "available" &&
            savedInstance.snapshot.authenticated !== false && Boolean(savedInstance.modelsUnconfirmed || savedInstance.modelsUnreadable);
          const unavailableLabel = awaitingCatalog ? "目录待确认" : "不可用";

          const variants = selected?.model.variants ?? [];
          const efforts = selected?.instance.capabilities?.modelVariants ? [] : offeredEffortLevels(selected?.instance, selected?.model.id);
          const strength = selection?.variant !== undefined ? "v:" + selection.variant : selection?.effort !== undefined ? "e:" + selection.effort : "";
          const strengths = [...variants.map(v => ({ key: "v:" + v.id, label: v.label })), ...efforts.map(e => ({ key: "e:" + e, label: effortLabel(e) }))];
          return <SettingRow key={tier} title={tiers[tier]} subtitle={selection && !selected ? awaitingCatalog ? "正在确认模型目录，保留已保存配置" : "所保存模型当前不可用，请重新选择" : undefined}>
            <div className="flex min-w-0 max-w-full flex-wrap justify-end gap-1">
              <Select size="sm" aria-label={names[engine] + tiers[tier] + "模型"} value={key} disabled={busy} onChange={e => {
                const next = choices.find(c => c.key === e.target.value);
                update(engine, tier, next ? { instanceId: next.instance.instanceId, model: next.model.id } : null);
              }}>
                <option value="">未配置</option>
                {selection && !selected && <option value={key} disabled>{selection.model}（{unavailableLabel}）</option>}
                {choices.map(c => <option key={c.key} value={c.key}>{c.model.label}{instances.length > 1 ? " · " + c.instance.displayName : ""}</option>)}
              </Select>
              <Select size="sm" aria-label={names[engine] + tiers[tier] + "思考强度"} value={strength} disabled={busy || !selected} onChange={e => {
                if (!selection) return;
                const next: ModelSelection = { instanceId: selection.instanceId, model: selection.model };
                const variant = variants.find(v => "v:" + v.id === e.target.value);
                const effort = efforts.find(v => "e:" + v === e.target.value);
                if (variant) next.variant = variant.id;
                if (effort) next.effort = effort;
                update(engine, tier, next);
              }}>
                <option value="">模型默认</option>
                {strength && !strengths.some(s => s.key === strength) && <option value={strength} disabled>{strength.slice(2)}（{unavailableLabel}）</option>}
                {strengths.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
              </Select>
            </div>
          </SettingRow>;
        })}
      </SettingsRows>;
    })}
    <SettingsRows>
      <SettingRow title="默认执行工具" subtitle="任务可单独指定。工具不可用时保留任务，等待你处理。">
        <Select aria-label="默认执行工具" size="sm" value={value.defaultEngine ?? ""} disabled={busy}
          onChange={event => change({ ...value, defaultEngine: (event.target.value as CliEngine) || null })}>
          <option value="">每次由任务指定</option>
          {CLI_ENGINES.map(e => <option key={e} value={e}>{names[e]}</option>)}
        </Select>
      </SettingRow>
      <SettingRow title="允许同一工具按难度升级"><Switch checked={value.escalation} disabled={busy} onClick={() => change({ ...value, escalation: !value.escalation })} /></SettingRow>
      <SettingRow title="保存执行配置" subtitle="已开始的任务继续使用启动时的配置。">
        <button type="button" disabled={busy || !draft || !state.config} onClick={() => void save()} className="rounded-md bg-accent px-3 py-1.5 text-[13px] text-white disabled:opacity-40">{busy ? "处理中" : "保存配置"}</button>
      </SettingRow>
      {message && <p role="status" className="px-4 py-2 text-[12px] text-ink-secondary">{message}</p>}
    </SettingsRows>
  </SettingsGroup>;
}
