import { useCallback, useEffect, useState, type ComponentType } from "react";
import { isPlaceId } from "../../../shared/place-ids";
import { botUnreadCount, showBrowserUnread, titleWithUnread } from "../../lib/bot-unread";
import { t } from "../../lib/i18n";
import { useSessionEnded } from "../../lib/session-ended";
import { PairPage } from "../../pair/PairPage";
import { api } from "../../state/api";
import { startFirstSnapshot } from "../../state/first-snapshot";
import { PersonalDesk } from "./PersonalDesk";

const URGENT_NOTIFICATION_KINDS = new Set([
  "incident",
  "approval",
  "question",
  "sign-in",
  "secret",
  "turn-failed",
  "routine-failed",
]);

const FIRST_POLL_DELAY_MS = 1_200;
const POLL_INTERVAL_MS = 30_000;

interface LightBot {
  id: string;
  hidden?: boolean;
  unread?: boolean;
  tasks?: ReadonlyArray<{ unread?: boolean; botApi?: boolean; routineRunId?: string; archivedAt?: number; openAsks?: number }> | null;
}

interface LightGroup {
  unread?: boolean;
}

interface LightNotification {
  kind?: string;
  read?: boolean;
}

export const isDirectTradePath = (pathname: string): boolean => /^\/trade\/?$/.test(pathname);

/** Pure redirect helper matching `tradingDestination` without pulling quant workspace modules. */
export function normalizeLegacyTradeDestination(hash: string, pathname: string, search = ""): string | undefined {
  const match = /^#quant(?:\/([^?]*))?(?:\?(.*))?$/.exec(hash);
  const legacy = /^\/quant(?:\/([^/?]*))?\/?$/.exec(pathname);
  if (!match && !legacy) return undefined;
  const page = match?.[1] ?? legacy?.[1] ?? "trader";
  const query = new URLSearchParams(match?.[2] ?? (legacy ? search : ""));
  const aliases: Record<string, string> = {
    settings: "settings",
    risk: "settings",
    exchanges: "settings",
    macro: "macro",
    collection: "collection",
    diagnostics: "settings",
    strategy: "lab",
    signals: "signals",
    factors: "lab",
    attribution: "lab",
  };
  let target = aliases[page] ?? "home";
  if (page === "risk" || page === "exchanges") query.set("section", page);
  if (page === "diagnostics") query.set("section", "runtime");
  if (target === "lab") query.set("kind", page === "strategy" ? "studies" : page === "attribution" ? "outcomes" : "values");
  if (query.get("section") === "records") target = "records";
  return "/trade#" + target + (query.size ? "?" + query.toString() : "");
}

function summarizeUnread(botsPayload: { bots?: LightBot[]; groups?: LightGroup[] } | null): number {
  const bots = Array.isArray(botsPayload?.bots) ? botsPayload.bots : [];
  const groups = Array.isArray(botsPayload?.groups) ? botsPayload.groups : [];
  return (
    bots.filter((bot) => !bot.hidden && !isPlaceId(bot.id)).reduce((sum, bot) => sum + botUnreadCount(bot), 0) +
    groups.filter((group) => group.unread).length
  );
}

function summarizeAlerts(notificationsPayload: { notifications?: LightNotification[] } | null): { unread: number; urgent: number } {
  const rows = Array.isArray(notificationsPayload?.notifications) ? notificationsPayload.notifications : [];
  let unread = 0;
  let urgent = 0;
  for (const row of rows) {
    if (row.read) continue;
    unread += 1;
    if (row.kind && URGENT_NOTIFICATION_KINDS.has(row.kind)) urgent += 1;
  }
  return { unread, urgent };
}

export function TradeShell() {
  const ended = useSessionEnded();
  const [ChatApp, setChatApp] = useState<ComponentType | null>(null);
  const [loadingChat, setLoadingChat] = useState(false);
  const [chatError, setChatError] = useState("");
  const [unreadCount, setUnreadCount] = useState(0);
  const [alertCount, setAlertCount] = useState(0);
  const [urgentCount, setUrgentCount] = useState(0);

  const openChat = useCallback((targetPath = "/agents") => {
    if (ChatApp || loadingChat) return;
    if (targetPath && typeof location !== "undefined" && isDirectTradePath(location.pathname)) {
      history.pushState(history.state, "", targetPath);
    }
    setChatError("");
    setLoadingChat(true);
    startFirstSnapshot();
    void import("../../App")
      .then((mod) => {
        setChatApp(() => mod.default);
      })
      .catch((error: unknown) => {
        setLoadingChat(false);
        setChatError(error instanceof Error ? error.message : "暂时无法加载聊天模块，请重试。");
      });
  }, [ChatApp, loadingChat]);

  useEffect(() => {
    if (ChatApp) return;
    const onPopState = () => {
      if (!isDirectTradePath(location.pathname)) openChat("");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [ChatApp, openChat]);

  useEffect(() => {
    if (ChatApp || ended) return;
    let live = true;
    let running = false;

    const refresh = async () => {
      if (!live || running || document.hidden) return;
      running = true;
      try {
        const [botsRes, alertsRes] = await Promise.allSettled([
          api<{ bots?: LightBot[]; groups?: LightGroup[] }>("/api/bots?messages=0", { background: true }),
          api<{ notifications?: LightNotification[] }>("/api/notifications", { background: true }),
        ]);
        if (!live) return;
        if (botsRes.status === "fulfilled") {
          const nextUnread = summarizeUnread(botsRes.value);
          setUnreadCount(nextUnread);
          if (window.ogb?.setUnreadCount) window.ogb.setUnreadCount(nextUnread);
          else showBrowserUnread(nextUnread);
        }
        if (alertsRes.status === "fulfilled") {
          const next = summarizeAlerts(alertsRes.value);
          setAlertCount(next.unread);
          setUrgentCount(next.urgent);
        }
      } finally {
        running = false;
      }
    };

    const delay = setTimeout(() => { void refresh(); }, FIRST_POLL_DELAY_MS);
    const interval = setInterval(() => { void refresh(); }, POLL_INTERVAL_MS);
    const onVisible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      live = false;
      clearTimeout(delay);
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ChatApp, ended]);

  useEffect(() => {
    if (ChatApp || ended) return;
    document.title = titleWithUnread("交易系统 · OpenMausBot", unreadCount);
  }, [ChatApp, ended, unreadCount]);

  if (ended) return <PairPage initialCode={null} reason={t("pair.sessionEnded")} />;
  if (ChatApp) return <ChatApp />;

  return (
    <div className="om-trade-shell">
      {chatError && (
        <div className="om-trade-alert-bar" role="alert">
          <span>{chatError}</span>
          <button type="button" onClick={() => openChat("/agents")}>重试</button>
        </div>
      )}
      {!chatError && urgentCount > 0 && (
        <div className="om-trade-alert-bar" role="status">
          <span>有 {urgentCount} 条待处理告警或审批通知</span>
          <a
            href="/agents"
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              openChat("/agents");
            }}
          >
            前往聊天处理 →
          </a>
        </div>
      )}
      {loadingChat && (
        <div className="om-trade-alert-bar" role="status">
          <span>正在加载智能体聊天…</span>
        </div>
      )}
      <PersonalDesk
        embedded={false}
        onOpenChat={openChat}
        unreadCount={unreadCount}
        alertCount={alertCount}
      />
    </div>
  );
}
