import { createHash } from "node:crypto";

import { BOARD_LIMITS } from "../../shared/board.ts";
import { closesCycle } from "../board/state.ts";
import type { RuntimeStore } from "./store.ts";
import { isTerminal } from "./tree.ts";
import type { Assignment, AssignmentReceipt, EnqueueRequest } from "./types.ts";

export function assignmentReceipt(node: Assignment): AssignmentReceipt {
  const files = node.evidence?.returnedFiles;
  const digest = createHash("sha256").update(JSON.stringify([node.result, files?.map(file => file.digest)])).digest("hex");
  return { assignmentId: node.id, revision: node.revision ?? 1, attempt: node.executions, digest, ...(files?.length ? { files } : {}) };
}

type PlannedChanges = { needs: string[]; prior?: Assignment; stale: Assignment[] };

export function planDependencies(store: RuntimeStore, parent: Assignment, req: EnqueueRequest): PlannedChanges | string {
  const prior = req.revises ? store.get(req.revises) : undefined;
  const owns = (row: Assignment) => row.parentId === parent.id || (row.requester.threadId === parent.assignee.destination.threadId &&
    row.requester.botId === parent.assignee.botId && row.origin.kind === parent.origin.kind &&
    row.origin.onBehalfOf === parent.origin.onBehalfOf && !!row.parentId && !parent.parentId &&
    row.depth === 1 && row.origin.kind === "person" && store.get(row.parentId)?.status === "completed");
  if (req.revises && (!prior || !req.rework || !owns(prior) || prior.status === "cancelled" || !isTerminal(prior) ||
    prior.supersededBy || prior.assignee.botId !== req.assignee.botId || prior.assignee.destination.groupId !== req.assignee.destination.groupId ||
    prior.mode !== (req.mode ?? "work") || prior.reply === "none")) {
    return "revises must name the latest finished assignment to that teammate in this conversation. Use rework=true.";
  }
  const needs = [...new Set(req.needs ?? prior?.needs ?? [])];
  if (needs.length > BOARD_LIMITS.needsMax || req.reply === "none" || req.mode === "notify") return "Use up to ten required assignments with reply=resume.";
  const stale: Assignment[] = [];
  if (prior) {
    const rows = store.all({ ownerThreadId: parent.assignee.destination.threadId })
      .filter(row => row.parentId && !row.supersededBy && row.needs?.length && owns(row));
    if (closesCycle(rows.map(row => ({ threadId: row.id, needs: row.needs! })), prior.id, needs)) return "An assignment cannot depend on itself or its successors.";
    const affected = new Set([prior.id]);
    for (const id of affected) {
      for (const row of rows) {
        if (affected.has(row.id) || !row.needs?.includes(id)) continue;
        affected.add(row.id);
        if (row.status !== "cancelled" && !row.invalidatedBy) stale.push(row);
      }
    }
  }
  const resolved = new Set<string>();
  for (const id of needs) {
    let source = store.get(id);
    if (prior?.needs?.includes(id)) {
      while (source?.supersededBy) source = store.get(source.supersededBy);
    }
    if (!source || !owns(source) || (source.parentId !== parent.id && !prior?.needs?.includes(id)) ||
      source.invalidatedBy || source.supersededBy || source.reply === "none" || source.id === prior?.id ||
      stale.some(row => row.id === source?.id)) return "Each need must be a current assignment receipt from this request. Circular dependencies are not allowed.";
    resolved.add(source.id);
  }
  return { needs: [...resolved], prior, stale };
}

export function dependencyState(node: Assignment, store: RuntimeStore) {
  const waiting: string[] = [], blocked: string[] = [], ready: Assignment[] = [];
  for (const id of node.needs ?? []) {
    const source = store.get(id);
    if (!source || source.invalidatedBy || source.supersededBy || source.status === "failed" || source.status === "cancelled") blocked.push(id);
    else if (source.status !== "completed" || source.reportedAt === undefined) waiting.push(id);
    else ready.push(source);
  }
  return { waiting, blocked, ready };
}
