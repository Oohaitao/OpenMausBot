import { intlLocale, t } from "./i18n";

export interface TeamMapBot {
  id: string;
  name: string;
  hidden?: boolean;
  section?: string;
  chiefOfStaff?: boolean;
  busy?: boolean;
  activity?: "working" | "waiting-on-you" | "idle" | "no-signal" | "dead" | "parked.computer";
}

export interface MapAssignment {
  sourceBotId: string; targetBotId: string; threadId: string; groupId?: string; phase: string;
  assignmentId?: string; sourceThreadId?: string; parentId?: string; changedAt?: number; attempts?: number;
  outcome?: string; plannedModel?: string; actualModel?: string; dependency?: boolean;
  needs?: string[]; blockedBy?: string[]; revision?: number; returnedFiles?: number; delivered?: boolean;
  digest?: string; inputVersions?: Array<{ assignmentId: string; revision: number }>;
  continuity?: "new" | "native" | "replay" | "recovered";
}

export interface TeamMapSnapshot {
  assignments?: MapAssignment[];
  dependencies?: MapAssignment[];
  collaborations: Array<{ groupId: string; botIds: [string, string]; lastAt: number }>;
  queued: Array<{ sourceBotId: string; targetBotId: string; reason?: string; threadId?: string; groupId?: string }>;
  running: Array<{ sourceBotId: string; targetBotId: string; threadId: string; groupId?: string }>;
}

export interface TeamMapSection<T extends TeamMapBot = TeamMapBot> {
  key: string;
  name: string;
  chiefs: T[];
  members: T[];
}

export type TeamMapEdge = {
  sourceBotId: string;
  targetBotId: string;
  state: "running" | "queued" | "connected";
  reason?: string;
  phase?: string;
  dependency?: boolean;
  groupId?: string;
  threadId?: string;
  lastAt?: number;
};

export function assignmentStatus(phase: string) {
  const labels: Record<string, [string, string]> = {
    queued: ["Queued", "排队中"], running: ["Running", "执行中"], waiting: ["Waiting", "等待协作"],
    needs_input: ["Needs input", "等待补充"], needs_person: ["Needs input", "等待确认"], resume: ["Resuming", "准备接续"],
    completed: ["Completed", "已完成"], done: ["Done", "已完成"], failed: ["Failed", "失败"],
    cancelled: ["Cancelled", "已取消"], ready: ["Ready", "可开始"], blocked: ["Blocked by input", "前置任务受阻"],
    waiting_inputs: ["Waiting for inputs", "等待前置任务"], obsolete: ["Superseded", "已失效"], delivered: ["Delivered", "已交付"],
  };
  return labels[phase]?.[intlLocale().startsWith("zh") ? 1 : 0] ?? phase;
}

export interface TeamMapStatus {
  label: string;
  tone: "success" | "warning" | "danger" | "idle";
  /** Set when the line names the site the bot's browser shows; clicking the line opens that browser. */
  browsing?: string;
}

export const EMPTY_TEAM_MAP_SNAPSHOT: TeamMapSnapshot = {
  collaborations: [],
  queued: [],
  running: [],
};

export function buildTeamMapSections<T extends TeamMapBot>(bots: T[], names: string[] = []): TeamMapSection<T>[] {
  const sections = new Map<string, T[]>();
  for (const bot of bots) {
    if (bot.hidden) continue;
    const key = bot.section?.trim() || "";
    sections.set(key, [...(sections.get(key) ?? []), bot]);
  }
  for (const name of names) {
    const key = name.trim();
    if (key && !sections.has(key)) sections.set(key, []);
  }
  return [...sections].map(([key, sectionBots]) => ({
    key,
    name: key || t("teamSettings.general"),
    chiefs: sectionBots.filter((bot) => bot.chiefOfStaff),
    members: sectionBots.filter((bot) => !bot.chiefOfStaff),
  }));
}

export function buildTeamMapEdges(bots: TeamMapBot[], snapshot: TeamMapSnapshot): TeamMapEdge[] {
  const visible = new Set(bots.filter((bot) => !bot.hidden).map((bot) => bot.id));
  const edges = new Map<string, TeamMapEdge>();
  const key = (sourceBotId: string, targetBotId: string) => [sourceBotId, targetBotId].sort().join(":");
  for (const collaboration of snapshot.collaborations) {
    const [sourceBotId, targetBotId] = collaboration.botIds;
    if (!visible.has(sourceBotId) || !visible.has(targetBotId)) continue;
    edges.set(key(sourceBotId, targetBotId), {
      sourceBotId,
      targetBotId,
      state: "connected",
      groupId: collaboration.groupId,
      lastAt: collaboration.lastAt,
    });
  }
  for (const delegation of snapshot.queued) {
    if (!visible.has(delegation.sourceBotId) || !visible.has(delegation.targetBotId)) continue;
    edges.set(key(delegation.sourceBotId, delegation.targetBotId), {
      sourceBotId: delegation.sourceBotId,
      targetBotId: delegation.targetBotId,
      state: "queued",
      reason: delegation.reason,
      groupId: delegation.groupId,
      threadId: delegation.threadId,
    });
  }
  for (const delegation of snapshot.running) {
    if (!visible.has(delegation.sourceBotId) || !visible.has(delegation.targetBotId)) continue;
    edges.set(key(delegation.sourceBotId, delegation.targetBotId), {
      sourceBotId: delegation.sourceBotId,
      targetBotId: delegation.targetBotId,
      state: "running",
      groupId: delegation.groupId,
      threadId: delegation.threadId,
    });
  }
  for (const row of snapshot.dependencies ?? []) {
    if (row.sourceBotId === row.targetBotId || !visible.has(row.sourceBotId) || !visible.has(row.targetBotId)) continue;
    const pair = key(row.sourceBotId, row.targetBotId);
    const previous = edges.get(pair);
    if (!previous || previous.state === "connected" && !previous.dependency) {
      edges.set(pair, { ...row, dependency: true, state: "connected" });
    }
  }
  for (const edge of edges.values()) {
    const active = snapshot.assignments?.find(row => row.threadId === edge.threadId && row.sourceBotId === edge.sourceBotId &&
      row.targetBotId === edge.targetBotId && !["completed","failed","cancelled","obsolete","blocked"].includes(row.phase));
    if (active) edge.phase = active.phase;
  }
  return [...edges.values()].sort((a, b) => {
    const priority = { running: 0, queued: 1, connected: 2 } as const;
    return priority[a.state] - priority[b.state] || (b.lastAt ?? 0) - (a.lastAt ?? 0);
  });
}

/** The card's one status line; a working bot whose browser shows `browsing` says so instead of plain "Working". */
export function teamMapStatus(bot: TeamMapBot, browsing?: string): TeamMapStatus {
  if (bot.activity === "waiting-on-you") return { label: t("canvas.status.waiting"), tone: "warning" };
  if (bot.activity === "dead" || bot.activity === "no-signal") return { label: t("canvas.status.noSignal"), tone: "danger" };
  if (bot.busy || bot.activity === "working") return browsing
    ? { label: t("canvas.browsing", { site: browsing }), tone: "success", browsing }
    : { label: t("canvas.status.working"), tone: "success" };
  return { label: t("canvas.status.ready"), tone: "idle" };
}

export function teamMapBotCount(count: number): string {
  return count === 1 ? t("canvas.botCountOne") : t("canvas.botCount", { count });
}
