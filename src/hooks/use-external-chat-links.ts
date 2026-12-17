import { useEffect, useState } from "react";
import { openChatLink } from "@/components/ThreadRefs";
import { useShowThreads } from "@/lib/thread-preferences";
import { parseThreadRefUrl, takeThreadLinkFromLocation } from "@/lib/thread-refs";
import { openThread, type Action, type AppState, type ThreadTarget } from "@/state/store";

type ExternalLinkSource = AppState | { hydrated?: boolean; read: () => AppState };
const readState = (source: ExternalLinkSource): AppState => ("read" in source ? source.read() : source);

export function useExternalChatLinks(source: ExternalLinkSource, dispatch: (action: Action) => void): void {
  const [link, setLink] = useState<string | null>(null);
  const showThreads = useShowThreads();
  const hydrated = source.hydrated === true;
  useEffect(() => {
    const address = takeThreadLinkFromLocation();
    const key = "mausbot.openThread";
    const navigation = window.performance?.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const link = address ?? (navigation?.type === "reload" ? window.sessionStorage?.getItem(key) : null);
    const target = link && parseThreadRefUrl(link);
    if (!target) window.sessionStorage?.removeItem(key);
    if (target) setLink(link);
    const unsubscribe = window.ogb?.onChatLink?.(setLink);
    if (!target || !link || !window.sessionStorage) return unsubscribe;
    // 只为本标签页仍打开的外部会话保留刷新位置，跳到别的对话后不再拉回。
    const remember = () => {
      const state = readState(source);
      const chat = [...state.bots, ...state.groups].find(item => item.id === state.selectedId);
      const shown = state.forkPanel?.threadId ?? chat?.threadId;
      if (state.activeView === "chat" && shown === target.threadId) window.sessionStorage.setItem(key, link);
      else window.sessionStorage.removeItem(key);
    };
    window.addEventListener("pagehide", remember);
    return () => { window.removeEventListener("pagehide", remember); unsubscribe?.(); };
  }, []);
  useEffect(() => {
    if (!link || !hydrated) return;
    const state = readState(source);
    // 会话列表和显示配置并行加载。房间链接要等配置确定该打开讨论面板还是单线程视图。
    if (!state.config) {
      const owner = parseThreadRefUrl(link)?.botId;
      if (owner && state.groups.some(group => !group.dm && group.id === owner)) return;
    }
    setLink(null);
    if (state.appSettingsOpen) dispatch({ type: "toggleAppSettings", open: false });
    if (state.shortcutsOpen) dispatch({ type: "toggleShortcuts", open: false });
    openChatLink(dispatch, link, state, showThreads);
  }, [link, hydrated, source, showThreads, dispatch]);
}

/** A click on a notification main showed brought this page up, maybe a page just loaded for it. */
export function useDesktopNotificationOpens(source: ExternalLinkSource, dispatch: (action: Action) => void): void {
  const [target, setTarget] = useState<ThreadTarget | null>(null);
  const showThreads = useShowThreads();
  const hydrated = source.hydrated === true;
  useEffect(() => window.ogb?.desktopNotifications?.onOpen(setTarget), []);
  useEffect(() => {
    if (!target || !hydrated) return;
    const state = readState(source);
    setTarget(null);
    openThread(dispatch, target, state, showThreads);
  }, [target, hydrated, source, showThreads, dispatch]);
}
