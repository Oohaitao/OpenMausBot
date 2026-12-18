// Each saved Skill Burger's recent runs, so its card can say how the last ones went: when, in which chat, which step
// stopped a failed one, which saved values a run reused. One small JSON file; at most RUNS_KEPT runs a burger and
// NAMES_KEPT burgers, newest first. A run that pauses (for the bot, for teammates) is updated in place as it goes on.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { canonicalJson } from "../../shared/package-format.ts";
import { join } from "node:path";

import type { Workflow } from "../../shared/skill-burger/format.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { writeFileAtomic } from "../atomic.ts";
import { RUN_STATE_TTL_MS } from "./run-state.ts";
import type { RunEnvelope } from "./runner.ts";

export const RUNS_KEPT = 12;
const NAMES_KEPT = 200;

export interface RunRecord {
  run: string;
  name: string;
  sha256?: string;
  botId: string;
  threadId: string;
  startedAt: number;
  at: number;
  status: "ok" | "failed" | "waiting" | "cancelled";
  steps: Array<{ id: string; label: string; state: string }>;
  /** The step a failed run stopped at, and why. */
  failed?: { step: string; label: string; error: string };
  /** Inputs the request didn't give, so the run used the saved values. */
  defaults?: string[];
  /** A later run of the same burger in that chat went on from the failed step and finished. */
  fixedBy?: string;
  revisedTo?: string;
  /** Field names only. Raw inputs and failed command arguments stay out of the history. */
  inputFields?: string[];
  elapsedMs?: number;
  failureType?: NonNullable<RunEnvelope["error"]>["type"];
  verifiedRevision?: string;
  checkedSteps?: number;
  reusedWithNewInput?: boolean;
  /** Shared engineering source pages actually read in this run’s conversation. */
  memoryRefs?: string[];
}

// Never return the saved workflow or its argument defaults from list().
type StoredRun = RunRecord & { inputDigest?: string; rollback?: { id: string; previous: Workflow } };
type Ledger = Record<string, StoredRun[]>;

export function createRunHistory(dir: string, now: () => number = Date.now) {
  const file = join(dir, "history.json");
  let inputKey: Buffer | undefined;
  const fingerprint = (args: Record<string, unknown>) => {
    if (!inputKey) {
      const path = join(dir, ".input-key");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      inputKey = readFileSync(path);
    }
    return createHmac("sha256", inputKey).update(canonicalJson(args)).digest("hex");
  };
  const read = (): Ledger => {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Ledger : {};
    } catch {
      return {};
    }
  };
  const write = (ledger: Ledger) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const names = Object.entries(ledger).sort(([, a], [, b]) => (b[0]?.at ?? 0) - (a[0]?.at ?? 0)).slice(0, NAMES_KEPT);
    writeFileAtomic(file, JSON.stringify(Object.fromEntries(names)), { mode: 0o600 });
  };
  return {
    /** Notes where the run `envelope` stands. */
    record(context: { name: string; botId: string; threadId: string; sha256?: string; args?: Record<string, unknown>; inputFields?: string[]; startedAt?: number; memoryRefs?: readonly string[] }, envelope: RunEnvelope): void {
      try {
        const ledger = read();
        const runs = ledger[context.name] ?? [];
        const at = runs.findIndex((one) => one.run === envelope.run);
        const before = at >= 0 ? runs[at]! : undefined;
        const steps = envelope.steps.length ? envelope.steps.map((step) => ({ id: step.id, label: step.label, state: step.state })) : before?.steps ?? [];
        const failedStep = envelope.error?.step ? steps.find((step) => step.id === envelope.error!.step) : undefined;
        const status: RunRecord["status"] = envelope.status === "needs_input" ? "waiting" : envelope.error ? "failed" : envelope.status === "cancelled" ? "cancelled" : envelope.ok && envelope.status === "ok" ? "ok" : "failed";
        const memoryRefs = [...new Set([...(before?.memoryRefs ?? []), ...(context.memoryRefs ?? [])])].slice(0, 20);
        const ended = now();
        const startedAt = before?.startedAt ?? context.startedAt ?? ended;
        const fields = context.inputFields ?? before?.inputFields;
        const inputDigest = before?.inputDigest ?? (context.args && Object.keys(context.args).length ? fingerprint(context.args) : undefined);
        const corrected = runs.find(run => run.revisedTo && run.revisedTo === context.sha256 && run.botId === context.botId);
        const independentInput = !corrected?.inputDigest || (inputDigest && inputDigest !== corrected.inputDigest);
        const checkedSteps = envelope.steps.filter(step => step.checked && step.state === "done").length;
        const reusedWithNewInput = status === "ok" && inputDigest && context.sha256 && runs.some(prior =>
          prior.botId === context.botId && prior.sha256 === context.sha256 && prior.status === "ok" &&
          prior.threadId !== context.threadId && prior.inputDigest && prior.inputDigest !== inputDigest);
        const record: StoredRun = {
          ...(checkedSteps ? { checkedSteps } : {}),
          ...(reusedWithNewInput ? { reusedWithNewInput: true } : {}),
          run: envelope.run, name: context.name, ...(context.sha256 || before?.sha256 ? { sha256: context.sha256 ?? before?.sha256 } : {}), botId: context.botId, threadId: context.threadId, startedAt, at: ended, status, steps,
          ...(fields ? { inputFields: fields } : {}),
          ...(inputDigest ? { inputDigest } : {}),
          ...(context.startedAt !== undefined || before?.elapsedMs !== undefined ? { elapsedMs: Math.max(0, ended - startedAt) } : {}),
          ...(envelope.error ? { failureType: envelope.error.type } : {}),
          ...(corrected && independentInput && corrected.threadId !== context.threadId && status === "ok" &&
            steps.some(s => s.state === "done") ? { verifiedRevision: context.sha256 } : {}),
          ...(status === "failed" && envelope.error ? { failed: { step: envelope.error.step ?? "", label: failedStep?.label ?? "", error: redactSecretsInText(envelope.error.message).slice(0, 300) } } : {}),
          ...(envelope.defaults?.length ? { defaults: envelope.defaults.map((one) => one.name) } : before?.defaults ? { defaults: before.defaults } : {}),
          ...(before?.fixedBy ? { fixedBy: before.fixedBy } : {}),
          ...(before?.revisedTo ? { revisedTo: before.revisedTo, rollback: before.rollback } : {}),
          ...(memoryRefs.length ? { memoryRefs } : {}),
        };
        // A run that went on from its failed step, and that step then worked, was fixed in its chat: the card can offer to
        // keep the fix, whether or not the run has finished since.
        const failedBefore = before?.failed?.step;
        if (failedBefore && steps.find((step) => step.id === failedBefore)?.state === "done") record.fixedBy = failedBefore;
        const recent = [record, ...runs.filter(one => one.run !== envelope.run)];
        const kept = recent.slice(0, RUNS_KEPT);
        // Repeated retries of a repair in its original task cannot age out the independent-use requirement.
        const pending = recent.find(row => row.rollback && row.revisedTo);
        if (pending && !kept.includes(pending) && !recent.some(row => row.botId === pending.botId && row.verifiedRevision === pending.revisedTo)) {
          kept[kept.length - 1] = pending;
        }
        ledger[context.name] = kept;
        write(ledger);
      } catch {
        // A run never fails because its history couldn't be written.
      }
    },
    linkRevision(name: string, run: string, revision: string, previous: Workflow): string {
      const ledger = read();
      const rows = ledger[name] ?? [];
      const source = rows.find(row => row.run === run && row.status === "failed");
      if (!source) throw new Error("The failed run is no longer available.");
      const prior = rows.find(row => row.rollback && row.revisedTo === source.sha256 && row.botId === source.botId);
      const pending = prior && !rows.some(row => row.botId === source.botId && row.verifiedRevision === prior.revisedTo);
      const rollback = { id: randomUUID(), previous: pending ? prior.rollback!.previous : previous };
      for (const row of rows) delete row.rollback;
      source.revisedTo = revision;
      source.rollback = rollback;
      write(ledger);
      return rollback.id;
    },
    rollback(id: string, botId?: string) {
      for (const rows of Object.values(read())) {
        const row = rows.find(one => one.rollback?.id === id && (!botId || one.botId === botId));
        if (row?.rollback && row.revisedTo) return { name: row.name, sha256: row.revisedTo, previous: row.rollback.previous };
      }
      return null;
    },
    rollbackId(name: string, revision: string, visible: ReadonlySet<string>) {
      return read()[name]?.find(row => row.revisedTo === revision && visible.has(row.botId))?.rollback?.id;
    },
    clearRollback(name: string, id: string) {
      const ledger = read();
      const row = ledger[name]?.find(one => one.rollback?.id === id);
      if (row) {
        delete row.rollback;
        write(ledger);
      }
    },
    /** The burger's recent runs, newest first, by the bots in `botIds` (every bot when absent). */
    list(name: string, botIds?: ReadonlySet<string>): RunRecord[] {
      // A run still waiting after its pause can no longer be resumed (a day) never finished: it shows as stopped.
      return (read()[name] ?? []).filter((one) => !botIds || botIds.has(one.botId))
        .map(({ rollback: _private, inputDigest: _input, ...one }) => (one.status === "waiting" && now() - one.at > RUN_STATE_TTL_MS ? { ...one, status: "cancelled" as const } : one));
    },
  };
}
export type RunHistory = ReturnType<typeof createRunHistory>;
