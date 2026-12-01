import { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { api } from "@/state/api";
import { openExternalLink } from "@/lib/app-links";
import type { IntegrationBindings, IntegrationKind, IntegrationTarget } from "../../../shared/xbrain-application-bindings";

const route = "/api/xbrain/application-bindings";
const targets: Array<{ key: IntegrationTarget; name: string }> = [
  { key: "alpha-x", name: "Alpha-X" }, { key: "x-brain", name: "X-Brain" },
];
const errors: Record<string, string> = {
  application_source_not_visible: "当前应用尚未在授权目录中发现，请确认来源应用及 Bot 授权后重试。",
  application_source_unavailable: "来源应用尚未上线或不可访问。",
  application_binding_not_configured: "尚未配置应用集成。",
  application_binding_unavailable: "X-Brain 应用集成服务暂不可用。",
  application_source_binding_denied: "应用集成授权无效。",
};
export function useApplicationTargets() {
  const [data, setData] = useState<IntegrationBindings | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    setBusy(true);
    setError("");
    try { setData(await api<IntegrationBindings>(route)); }
    catch (reason) { setError(errors[(reason as Error).message] ?? "应用集成状态暂不可用"); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const change = async (kind: IntegrationKind, id: string, target: IntegrationTarget, enabled: boolean) => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      setData(await api<IntegrationBindings>(route, { method: "POST", body: JSON.stringify({ kind, id, target, enabled }), timeoutMs: 50_000 }));
    } catch (reason) {
      setError(errors[(reason as Error).message] ?? (reason as Error).message ?? "应用集成失败");
    } finally { setBusy(false); }
  };
  return { data, error, busy, refresh, change };
}
export type ApplicationTargetsState = ReturnType<typeof useApplicationTargets>;

export function ApplicationTargetsHeader({ state }: { state: ApplicationTargetsState }) {
  return <section className="rounded-xl border border-hairline/40 bg-card p-3.5" aria-label="应用集成">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-[15px] font-semibold text-ink">应用集成 · Alpha-X / X-Brain</h2>
      <button className="ui-button ui-button-md" type="button" disabled={state.busy} onClick={() => void state.refresh()}><RefreshCw size={14}/> 刷新</button>
    </div>
    <p className="mt-1 text-[13px] text-ink-secondary">{state.data?.configured ? "在下方应用卡片中选择集成目标。目标系统自动刷新菜单；项目级授权仍在 X-Brain 管理。" : state.data ? "应用集成尚未配置。" : "正在读取集成状态…"}</p>
    {state.error && <p role="alert" className="mt-2 text-[13px] text-danger">{state.error}</p>}
  </section>;
}
export function ApplicationTargets({ state, kind, id, online = true }: {
  state: ApplicationTargetsState; kind: IntegrationKind; id: string; online?: boolean;
}) {
  if (!state.data?.configured) return null;
  return <div className="relative z-[2] mt-2 flex flex-col gap-1.5 border-t border-hairline/30 pt-2" data-app-integration={kind + ":" + id}>
    {targets.map(({key, name}) => {
      const binding = state.data?.items.find(item => item.kind === kind && item.sourceId === id && item.target === key);
      const enabled = binding?.enabled === true;
      return <div key={key} className="flex items-center gap-1.5 text-[12px]">
        <span className="min-w-0 flex-1 text-ink-secondary">{name} · {enabled ? binding.available ? "已集成" : "来源暂不可用" : "未集成"}</span>
        {enabled && binding?.targetUrl && <button type="button" className="ui-icon-button" title={"打开 " + name} aria-label={"打开 " + name} onClick={() => void openExternalLink(binding.targetUrl!).catch(() => undefined)}><ArrowUpRight size={14}/></button>}
        <button type="button" className="ui-button ui-button-md" disabled={state.busy || (!online && !enabled)}
          onClick={() => { if (enabled || window.confirm("将此应用加入 " + name + " 的全局应用菜单？不授予业务写入权限。")) void state.change(kind, id, key, !enabled); }}>
          {enabled ? "解除" : "集成"}
        </button>
      </div>;
    })}
  </div>;
}
