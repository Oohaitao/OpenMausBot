import { useState } from "react";
import { api, type InstanceInfo } from "@/state/store";
import { useStoreActions, useStoreSelector } from "@/state/store-select";
import { addedServers } from "@/lib/openai-compat-endpoints";
import { KEY_FIELD } from "./keys/KeyRow";
import { Select } from "./Select";
import { ModelCatalogChoices, modelIds } from "./OpenAiCompatServerList";

type CatalogModel = { id: string; label: string };
export function GrokCliEndpointSettings({ instance }: { instance: InstanceInfo }) {
  const instances = useStoreSelector(state => state.instances);
  const { dispatch } = useStoreActions();
  const providers = addedServers(instances).filter(i => i.url);
  const saved = instance.grokCliEndpoint;
  const [providerId, setProviderId] = useState(saved?.providerId ?? "");
  const [url, setUrl] = useState(saved?.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [model, setModel] = useState(saved?.model ?? "");
  const [catalog, setCatalog] = useState<CatalogModel[]>(saved ? instance.models.options : []);
  const [selection, setSelection] = useState((saved?.models ?? []).join(", "));
  const selectedIds = modelIds(selection);
  const enabled = catalog.filter(m => !selectedIds.length || selectedIds.includes(m.id));
  const defaultModel = enabled.some(m => m.id === model) ? model : enabled[0]?.id ?? "";
  const hasMissing = selectedIds.some(id => !catalog.some(m => m.id === id));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const load = async () => {
    setBusy(true); setMessage("");
    try {
      const body = key.trim() ? { url: url.trim(), key: key.trim() } : { instanceId: providerId };
      const result = await api<{ models: CatalogModel[] }>("/api/instances/openai-compat/model-catalog", { method: "POST", body: JSON.stringify(body) });
      setCatalog(result.models);
      if (!result.models.some(m => m.id === model)) setModel("");
      setMessage(`已获取 ${result.models.length} 个模型`);
    } catch (error) { setMessage(error instanceof Error ? error.message : "获取模型失败"); }
    finally { setBusy(false); }
  };
  const save = async () => {
    setBusy(true); setMessage("");
    try {
      const result = await api<{ instances: InstanceInfo[] }>("/api/instances/grokBuild/cli-endpoint", { method: "POST", body: JSON.stringify({ ...(providerId ? { providerId } : {}), url: url.trim(), key: key.trim(), model: defaultModel, models: selectedIds }) });
      dispatch({ type: "instances", instances: result.instances }); setKey("");
      const live = result.instances.find(i => i.instanceId === "grokBuild");
      setMessage(live?.snapshot.authenticated === true ? "已保存，原生 CLI 认证通过。" : "已保存，但原生 CLI 尚未确认认证，请检查配置及运行状态。");
    } catch (error) { setMessage(error instanceof Error ? error.message : "保存失败"); }
    finally { setBusy(false); }
  };
  return <div className="mt-3 flex flex-col gap-2 text-[13px]" data-grok-cli-endpoint="">
    <h3 className="font-medium text-ink">Grok Build CLI · 第三方 API</h3>
    <p className="text-[12px] text-ink-secondary">使用官方原生 CLI。选择现有供应商的地址和模型目录，单独输入用于 CLI 的 API Key，不需要官方账号登录。</p>
    <label className="flex flex-col gap-1">模型供应商<Select value={providerId} disabled={busy} onChange={e => {
      const id = e.target.value; setProviderId(id); setUrl(providers.find(p => p.instanceId === id)?.url ?? ""); setKey(""); setCatalog([]); setSelection(""); setModel(""); setMessage("");
    }}><option value="">自定义地址</option>{providers.map(p => <option key={p.instanceId} value={p.instanceId}>{p.displayName}</option>)}</Select></label>
    <label className="flex flex-col gap-1">API Base URL<input className={KEY_FIELD} type="url" value={url} placeholder="https://api.example.com/v1" disabled={busy} onChange={e => { setProviderId(""); setUrl(e.target.value); setKey(""); setCatalog([]); setSelection(""); setModel(""); }} /></label>
    <label className="flex flex-col gap-1">CLI API Key<input className={KEY_FIELD} type="password" autoComplete="off" value={key} disabled={busy} onChange={e => setKey(e.target.value)} placeholder="输入用于 Grok Build CLI 的密钥" /></label>
    <button className="ui-button self-start" type="button" disabled={busy || !url.trim() || (!key.trim() && !providerId)} onClick={() => void load()}>获取 / 刷新模型列表</button>
    {catalog.length > 0 && <>
      <ModelCatalogChoices catalog={catalog} selected={selection} onChange={setSelection} disabled={busy} />
      <p className="text-[12px] text-ink-secondary">当前启用 {enabled.length} 个模型；可供所有 Agent 和普通、中等、复杂任务独立选择。默认模型仅用于未指定模型的任务。</p>
      <label className="flex flex-col gap-1">默认模型<Select value={defaultModel} disabled={busy || !enabled.length} onChange={e => setModel(e.target.value)}><option value="">请选择模型</option>{enabled.map(m => <option key={m.id} value={m.id}>{m.id}</option>)}</Select></label>
      {hasMissing && <p className="text-[12px] text-ink-secondary">部分已选模型已不在远端目录，请取消对应选择后保存。</p>}
    </>}
    <button type="button" className="ui-button self-start" disabled={busy || !url.trim() || !key.trim() || !defaultModel || hasMissing} onClick={() => void save()}>{busy ? "处理中…" : "保存并验证原生 CLI"}</button>
    {message && <p role="status" className="text-[12px] text-ink-secondary">{message}</p>}
    {saved && <p className="text-[12px] text-ink-secondary">当前配置：{saved.baseUrl} · 默认 {saved.model} · {saved.models?.length ? `${saved.models.length} 个启用模型` : "自动完整目录"}</p>}
  </div>;
}
