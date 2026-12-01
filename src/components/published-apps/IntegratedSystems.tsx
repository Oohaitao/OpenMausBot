import { useEffect, useState } from "react";
import { ArrowUpRight, BrainCircuit, ChartNoAxesCombined, RefreshCw } from "lucide-react";
import type { IntegratedSystem } from "../../../shared/published-apps";
import { openExternalLink } from "@/lib/app-links";
import { showable } from "@/lib/published-apps";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageActions, ToolPageHeader } from "../ToolPageShell";

const systemInfo = {
  "x-brain": { title: "X-Brain", description: "智能体管理、任务编排与共享记忆", icon: BrainCircuit, tile: "bg-indigo-500/10 text-indigo-400" },
  "alpha-x": { title: "Alpha-X", description: "量化交易、行情分析与策略研究", icon: ChartNoAxesCombined, tile: "bg-emerald-500/10 text-emerald-400" },
};

export function IntegratedSystems({ apps, onOpen }: { apps: IntegratedSystem[]; onOpen: (app: IntegratedSystem) => void }) {
  const systems = apps.filter(app => Object.hasOwn(systemInfo, app.id) && showable(app.url, window.location.origin));
  if (!systems.length) return null;
  return <section aria-label="系统应用" data-integrated-systems="">
    <h2 className="mb-3 text-[17px] font-semibold text-ink">系统应用</h2>
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(260px,100%),1fr))] gap-4">
      {systems.map(app => {
        const info = systemInfo[app.id], Icon = info.icon;
        return <button key={app.id} type="button" data-integrated-system={app.id} onClick={() => onOpen(app)}
          className="overflow-hidden rounded-2xl border border-hairline/40 bg-card text-left transition-colors hover:border-accent/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
          <div className={"flex h-28 items-center justify-center gap-3 " + info.tile}>
            <Icon size={40} strokeWidth={1.5} /><span className="text-xl font-semibold tracking-tight">{info.title}</span>
          </div>
          <div className="flex items-center gap-3 p-4">
            <div className="min-w-0 flex-1"><h3 className="font-semibold text-ink">{info.title}</h3>
              <p className="mt-1 text-[13px] text-ink-secondary">{info.description}</p>
            </div>
            <span className="shrink-0 rounded-lg bg-inset px-3 py-2 text-[13px] font-medium text-ink">打开应用</span>
          </div>
        </button>;
      })}
    </div>
  </section>;
}

/** The existing system runs at its own HTTPS origin, with its own login and
 * permissions. No injected credentials, backend proxy, or generic page RPC. */
export function IntegratedSystemView({ app, onBack }: { app: IntegratedSystem; onBack: () => void }) {
  const info = systemInfo[app.id];
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [slow, setSlow] = useState(false);
  const url = app.url;
  const canFrame = showable(url, window.location.origin);
  useEffect(() => {
    setLoaded(false); setSlow(false);
    const timer = window.setTimeout(() => setSlow(true), 15_000);
    return () => window.clearTimeout(timer);
  }, [url, attempt]);
  return <ToolPage label={info.title}>
    <ToolPageHeader backLabel="返回已发布的应用" onBack={onBack}>
      <h1 className={TOOL_PAGE_TITLE}>{info.title}</h1>
      <ToolPageActions>
        <button type="button" className="ui-button ui-button-md" onClick={() => setAttempt(value => value + 1)}><RefreshCw size={15}/> 刷新</button>
        <button type="button" className="ui-button ui-button-md" onClick={() => void openExternalLink(url).catch(() => undefined)}><ArrowUpRight size={15}/> 浏览器打开</button>
      </ToolPageActions>
    </ToolPageHeader>
    {canFrame ? <>
      {!loaded && <div role="status" className="shrink-0 bg-inset px-4 py-2 text-[13px] text-ink-secondary">{slow ? "页面加载较慢，可重试或在浏览器打开。" : "正在打开 " + info.title + "…"}</div>}
      <iframe key={attempt} data-integrated-system-frame={app.id} title={info.title} src={url}
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'"
        referrerPolicy="no-referrer" onLoad={() => setLoaded(true)}
        className="min-h-0 w-full flex-1 border-0 bg-app"/>
    </> : <p role="alert" className="p-6 text-ink-secondary">应用地址无效，请检查服务器集成配置。</p>}
  </ToolPage>;
}
