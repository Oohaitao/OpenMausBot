// The bot's side of running and changing Skill Burgers: the internal routes behind the run_workflow and workflow_edit
// tools. A run is the bot's own turn doing the steps, so every step goes through the doors that turn has (executors.ts),
// and each step shows in the chat as it starts and ends, which is what the burger card cooks and stacks from.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";

import { RUN_STEP_MARK } from "../../shared/skill-burger/layers.ts";
import type { WorkflowStep } from "../../shared/skill-burger/format.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { applyEdit, editSchema, editUndo } from "./edit.ts";
import { createExecutors, type ExecutorContext } from "./executors.ts";
import { createRunHistory } from "./history.ts";
import { createRunStates } from "./run-state.ts";
import { resumeRun, startRun, type RunDeps, type RunEnvelope, type StepExecutors, type StepResult } from "./runner.ts";
import { createScriptBurgers, type ScriptTurn } from "./script/burger.ts";
import { createScriptRuns } from "./script/state.ts";
import { findWorkflowSkill, replaceWorkflowSkill } from "./store.ts";
import { burgerTurn, type BurgerHostDeps, type CallingTurn } from "./turn-host.ts";

export const RUN_PATH = "/api/internal/skill-burgers/run";
export const RESUME_PATH = "/api/internal/skill-burgers/resume";
export const EDIT_PATH = "/api/internal/skill-burgers/edit";
export const UNDO_PATH = "/api/internal/skill-burgers/undo";

/** What a run's step rows publish: the chat's own tool events, which the server turns into activity rows. */
export interface StepEvent {
  type: "item.started" | "item.completed";
  itemId: string;
  title?: string;
  input?: string;
  ok?: boolean;
  output?: string;
}

export interface BurgerTurn extends Pick<ExecutorContext, "internal" | "connected" | "desk"> {
  botId: string;
  threadId: string;
  cwd: string;
  publish(event: StepEvent): void;
  /** Saved burgers are everyone's: whether a bot's own turn may change one (not on a Team Cloud, where only whoever saved
   * it, or an admin, does). */
  mayEditBurgers: boolean;
  memoryRefs?: () => readonly string[];
  repairWorkflow?: (input:{name:string;version:string;failedRun:string}) => {skill:import("../../shared/skill-burger/saved.ts").SavedWorkflow}|{error:string;status:number};
  learnWorkflow?: (input:{name:string;summary:string}) => {skill:import("../../shared/skill-burger/saved.ts").SavedWorkflow}|{error:string;status:number};
}

const CANT_EDIT = "On a Team Cloud a bot can't change a saved Skill Burger: whoever saved it, or an admin, can.";
const runBody = z.object({ name: z.string().min(1).max(64), version: z.string().regex(/^[a-f0-9]{64}$/).optional(), args: z.record(z.string(), z.unknown()).optional() }).strict();
const resumeBody = z.object({ run: z.string().min(1).max(64), response: z.string().max(20_000) }).strict();
const repairBody = z.object({action:z.literal("repair"),name:z.string().min(1).max(64),version:z.string().regex(/^[a-f0-9]{64}$/),failedRun:z.uuid()}).strict();
const learnBody = z.object({action:z.literal("learn"),name:z.string().min(1).max(64),summary:z.string().trim().min(1).max(160)}).strict();
const undoBody = z.object({ undo: z.string().min(1).max(64) }).strict();

const DETAIL_MAX = 6_000;
/** A step's detail as its row carries it: a few replies of a few hundred characters, never the whole of them. */
function boundedDetail(detail: StepResult["detail"]): StepResult["detail"] {
  if (!detail?.replies) return detail;
  const each = Math.floor(DETAIL_MAX / Math.max(1, detail.replies.length));
  return { ...detail, replies: detail.replies.slice(0, 8).map((reply) => ({ ...reply, text: reply.text.slice(0, Math.min(600, each)) })) };
}

/** The step rows a run publishes, each started before it ends, even a step the run passed over. */
function stepEvents(turn: BurgerTurn, open: Map<string, Set<string>>): RunDeps["events"] {
  const itemId = (run: string, step: WorkflowStep) => `burger-${run}-${step.id}`;
  const start = (run: string, name: string, step: WorkflowStep) => {
    const seen = open.get(run) ?? new Set<string>();
    open.set(run, seen);
    if (seen.has(step.id)) return;
    seen.add(step.id);
    turn.publish({ type: "item.started", itemId: itemId(run, step), title: step.label, input: JSON.stringify({ [RUN_STEP_MARK]: run, name, step: step.id }) });
  };
  return {
    started: start,
    action(run, name, step, index, update) {
      const id = `${itemId(run, step)}-a${index}`;
      const seen = open.get(run) ?? new Set<string>();
      open.set(run, seen);
      if ("line" in update || !seen.has(id)) {
        seen.add(id);
        turn.publish({ type: "item.started", itemId: id, title: "line" in update ? update.line : step.label, input: JSON.stringify({ [RUN_STEP_MARK]: run, name, step: step.id, action: index }) });
      }
      if (!("line" in update)) turn.publish({ type: "item.completed", itemId: id, ok: update.ok, output: JSON.stringify({ state: update.ok ? "done" : "failed", ...(update.ok ? {} : { error: update.output }) }) });
    },
    ended(run: string, name: string, step: WorkflowStep, result: StepResult) {
      start(run, name, step);
      turn.publish({
        type: "item.completed", itemId: itemId(run, step), ok: result.state !== "failed",
        output: JSON.stringify({ state: result.state, ...(result.case ? { case: result.case } : {}), ...(result.error ? { error: result.error } : {}), ...(result.detail ? { detail: boundedDetail(result.detail) } : {}) }),
      });
    },
  };
}

/** A script Skill Burger the bot may run by this name: its approved program, why it can't run, or null for none. */
export type ScriptLookup = (botId: string, name: string) => { source: string; sha256: string } | { error: string } | null;

export function createSkillBurgerRuns(deps: {
  dataDir: string; root?: string; host?: BurgerHostDeps; executors?: (turn: BurgerTurn) => StepExecutors; scripts?: ScriptLookup;
  ran?: (use: { name: string; botId: string; threadId: string }) => void;
  workflowAllowed?: (botId: string, name: string) => boolean;
}) {
  const states = createRunStates(join(deps.dataDir, "skill-burger-runs"));
  const scriptRuns = createScriptRuns(join(deps.dataDir, "skill-burger-scripts"));
  const scripts = createScriptBurgers(scriptRuns);
  const history = createRunHistory(join(deps.dataDir, "skill-burger-runs"));
  const open = new Map<string, Set<string>>();
  const runDeps = (turn: BurgerTurn, signal: AbortSignal): RunDeps => ({
    exec: deps.executors?.(turn) ?? createExecutors({ botId: turn.botId, cwd: turn.cwd, internal: turn.internal, ...(turn.connected ? { connected: turn.connected } : {}), ...(turn.desk ? { desk: turn.desk } : {}) }),
    events: stepEvents(turn, open),
    save: (state) => states.save(state),
    signal,
  });
  const scriptTurn = (turn: BurgerTurn, signal: AbortSignal): ScriptTurn => ({ botId: turn.botId, threadId: turn.threadId, exec: runDeps(turn, signal).exec, publish: (event) => turn.publish(event), signal });
  const finished = (turn: BurgerTurn, name: string | undefined, envelope: RunEnvelope, sha256?: string, startedAt?: number, args?: Record<string, unknown>) => {
    if (envelope.status !== "needs_input") open.delete(envelope.run);
    if (name) history.record({ name, botId: turn.botId, threadId: turn.threadId, sha256, startedAt, args,
      inputFields: args ? Object.keys(args).filter(key => /^[a-zA-Z_][a-zA-Z0-9_-]{0,39}$/.test(key)).sort() : undefined,
      memoryRefs: turn.memoryRefs?.() }, envelope);
    return { ...envelope, name, ...(sha256 ? { revision: sha256 } : {}) };
  };

  const internalRoutes = (turn: BurgerTurn): RouteHandler => async ({ req, res, path, method, json, readBody }) => {
    if (method !== "POST" || ![RUN_PATH, RESUME_PATH, EDIT_PATH, UNDO_PATH].includes(path)) return PASS;
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    if (res.destroyed) controller.abort();
    const body = await readBody(req);
    if (path === RUN_PATH) {
      const startedAt = Date.now();
      const parsed = runBody.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "run_workflow needs the Skill Burger's name." });
      const found = findWorkflowSkill(turn.botId, parsed.data.name, deps.root);
      if (found && deps.workflowAllowed && !deps.workflowAllowed(turn.botId, parsed.data.name)) return json(res, 404, { error: "This workflow is not enabled for this Agent." });
      if (!found) {
        // A script Skill Burger: a skill of this bot's whose references/script.md holds an approved program.
        const script = deps.scripts?.(turn.botId, parsed.data.name) ?? null;
        if (!script) return json(res, 404, { error: `No Skill Burger named "${parsed.data.name}" here. Check the names in your skills index.` });
        if ("error" in script) return json(res, 422, { error: script.error });
        if (parsed.data.version !== undefined && parsed.data.version !== script.sha256) return json(res, 409, { error: "The selected script version changed; current registered revision: " + script.sha256 });
        deps.ran?.({ name: parsed.data.name, botId: turn.botId, threadId: turn.threadId });
        const envelope = await scripts.start({ name: parsed.data.name, source: script.source, ...(parsed.data.args ? { args: parsed.data.args } : {}) }, scriptTurn(turn, controller.signal));
        return json(res, 200, finished(turn, parsed.data.name, envelope, script.sha256, startedAt, parsed.data.args));
      }
      if (parsed.data.version !== undefined && parsed.data.version !== found.sha256) return json(res, 409, { error: "The selected workflow version changed; current registered revision: " + found.sha256 });
      deps.ran?.({ name: parsed.data.name, botId: turn.botId, threadId: turn.threadId });
      const envelope = await startRun({ name: parsed.data.name, botId: turn.botId, threadId: turn.threadId, sha256: found.sha256, workflow: found.workflow, ...(parsed.data.args ? { args: parsed.data.args } : {}) }, runDeps(turn, controller.signal));
      return json(res, 200, finished(turn, parsed.data.name, envelope, found.sha256, startedAt, parsed.data.args));
    }
    if (path === RESUME_PATH) {
      const parsed = resumeBody.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "Resume needs the run's token and your response." });
      if (scriptRuns.has(parsed.data.run)) {
        const run = scriptRuns.take(parsed.data.run, turn.botId);
        if (!run) return json(res, 404, { error: "That run can't be resumed: it finished, was resumed already, or is more than a day old." });
        // The bot must still have the skill, by the same lookup a new run uses: one taken from it meanwhile (unassigned,
        // switched off, or no longer given to its department) ends the run. A skill that is only broken for now keeps it
        // waiting, so the run goes on once its script is fixed.
        let still: ReturnType<ScriptLookup>;
        try {
          still = deps.scripts ? deps.scripts(turn.botId, run.name) : { source: run.source, sha256: "" };
        } catch (error) {
          console.warn("skill burger: could not look up a paused run's script", error);
          still = { error: "The skill couldn't be read just now." };
        }
        if (!still) return json(res, 404, { error: `No Skill Burger named "${run.name}" here any more, so this run has ended.` });
        if ("error" in still) {
          scriptRuns.save(run);
          return json(res, 422, { error: `${still.error} The run still waits: resume it again once that is fixed.` });
        }
        return json(res, 200, finished(turn, run.name, await scripts.resume(run, parsed.data.response, scriptTurn(turn, controller.signal)), createHash("sha256").update(run.source).digest("hex")));
      }
      const state = states.take(parsed.data.run, turn.botId);
      if (!state) return json(res, 404, { error: "That run can't be resumed: it finished, was resumed already, or is more than a day old." });
      if (deps.workflowAllowed && !deps.workflowAllowed(turn.botId, state.name)) return json(res, 404, { error: "This workflow is no longer enabled for this Agent." });
      return json(res, 200, finished(turn, state.name, await resumeRun({ ...state, threadId: turn.threadId }, parsed.data.response, runDeps(turn, controller.signal)), state.sha256));
    }
    if (path === UNDO_PATH) {
      const parsed = undoBody.safeParse(body);
      if (!turn.mayEditBurgers) return json(res, 403, { error: CANT_EDIT });
      if (!parsed.success) return json(res, 400, { error: "Undo needs the edit id." });
      const kept = history.rollback(parsed.data.undo, turn.botId) ?? editUndo.take(parsed.data.undo);
      if (!kept) return json(res, 404, { error: "There is nothing to undo with that id." });
      const found = findWorkflowSkill(turn.botId, kept.name, deps.root);
      if (!found || (deps.workflowAllowed && !deps.workflowAllowed(turn.botId, kept.name))) return json(res, 404, { error: "That Skill Burger is gone." });
      const restored = replaceWorkflowSkill({ name: kept.name, workflow: kept.previous, sha256: kept.sha256, root: deps.root });
      if ("stale" in restored) return json(res, 409, { error: "The Skill Burger changed since; undo isn't safe now." });
      if ("error" in restored) return json(res, 422, restored);
      history.clearRollback(kept.name, parsed.data.undo);
      return json(res, 200, { skill: restored });
    }
    const raw = body && typeof body === "object" ? body as Record<string, unknown> : {};
    if(raw.action==="repair"){
      const parsed=repairBody.safeParse(raw);
      if(!parsed.success)return json(res,400,{error:"Repair requires the exact failed run and revision."});
      if(!turn.mayEditBurgers||!turn.repairWorkflow)return json(res,403,{error:CANT_EDIT});
      if (deps.workflowAllowed && !deps.workflowAllowed(turn.botId, parsed.data.name)) return json(res, 404, { error: "This workflow is not enabled for this Agent." });
      const {name,version,failedRun}=parsed.data;
      const failed=history.list(name,new Set([turn.botId])).find(run=>run.run===failedRun);
      const old=findWorkflowSkill(turn.botId,name,deps.root);
      if(!failed||failed.status!=="failed"||failed.threadId!==turn.threadId||failed.sha256!==version||old?.sha256!==version||!failed.failed?.step)
        return json(res,409,{error:"Repair needs an actual failed run of this task and current revision."});
      if ((failed.failureType && !["step_failed","runtime_error"].includes(failed.failureType)) ||
          /\b(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|HTTP\s+(?:429|502|503|504)|rate limit|quota exceeded|workspace routing discovery timed out)\b/i.test(failed.failed.error))
        return json(res,409,{error:"Restore the missing connection, runtime or budget before rerunning the original version."});
      const result=turn.repairWorkflow(parsed.data);
      if("error" in result)return json(res,result.status,{error:result.error});
      try {
        const undo = history.linkRevision(name, failedRun, result.skill.sha256, old.workflow);
        return json(res, 200, { skill: result.skill, state: "candidate", undo });
      } catch {
        const restored = replaceWorkflowSkill({ name, workflow: old.workflow, sha256: result.skill.sha256, root: deps.root });
        const error = "sha256" in restored ? "Could not save revision history. Previous version restored." : "Could not save revision history or restore the previous version.";
        return json(res, 500, { error });
      }
    }
    if(raw.action==="learn"){
      const parsed=learnBody.safeParse(raw);
      if(!parsed.success)return json(res,400,{error:"Learning requires a name and concise summary."});
      if(!turn.mayEditBurgers || !turn.learnWorkflow)return json(res,403,{error:CANT_EDIT});
      const result=turn.learnWorkflow(parsed.data);
      return "error" in result ? json(res,result.status,{error:result.error}) : json(res,201,{skill:result.skill,state:"candidate"});
    }
    const name = typeof raw.name === "string" ? raw.name : "";
    const { name: _name, ...rest } = raw;
    const edit = editSchema.safeParse(rest);
    if (!name || !edit.success) return json(res, 400, { error: `workflow_edit needs name and a change: ${edit.success ? "name" : edit.error.issues[0]?.message ?? ""}` });
    const found = findWorkflowSkill(turn.botId, name, deps.root);
    if (!found || (deps.workflowAllowed && !deps.workflowAllowed(turn.botId, name))) return json(res, 404, { error: `No Skill Burger named "${name}" here.` });
    if (!turn.mayEditBurgers) return json(res, 403, { error: CANT_EDIT });
    const next = applyEdit(found.workflow, edit.data);
    if ("error" in next) return json(res, 422, next);
    const saved = replaceWorkflowSkill({ name, workflow: next, sha256: found.sha256, root: deps.root });
    if ("stale" in saved) return json(res, 409, { error: "The Skill Burger changed meanwhile; read it again and retry." });
    if ("error" in saved) return json(res, 422, saved);
    return json(res, 200, { skill: saved, undo: editUndo.keep(name, found.workflow, saved.sha256) });
  };

  /** The routes for one agents tool call: `authorization` is the bearer it came with. */
  const routesFor = (calling: CallingTurn, authorization: string | undefined): RouteHandler => (ctx) =>
    ctx.method === "POST" && [RUN_PATH, RESUME_PATH, EDIT_PATH, UNDO_PATH].includes(ctx.path) && deps.host
      ? internalRoutes(burgerTurn(deps.host, calling, authorization))(ctx)
      : Promise.resolve(PASS);

  /** For a turn the teammates' replies resume: the line that sends it back into the run it paused for them. */
  const waitingNote = (threadId: string, handoffs: readonly string[]): string | null => {
    const waiting = states.waitingIn(threadId, handoffs);
    return waiting ? `These replies are for the Skill Burger "${waiting.name}": first call run_workflow with resume ${JSON.stringify(waiting.id)} and response "back", then do what it says.` : null;
  };

  return { internalRoutes, routesFor, history, waitingNote };
}
export type SkillBurgerRuns = ReturnType<typeof createSkillBurgerRuns>;
