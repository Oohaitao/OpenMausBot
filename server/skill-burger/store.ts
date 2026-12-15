// Saved burgers are ordinary skill folders (SKILL.md + workflow.json) in the shared skills library, tagged "workflow" and
// on for every bot: whoever saves one, every chat and every bot can use it. They are listed to every bot whether or not
// the library is switched on. Undo, rename and remove act on the exact copy they saw and refuse one that changed since.
// Burgers once kept as one bot's own skills move into the library once (migrateBotBurgers).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { burgerBotOf, burgerSource, isBurgerSource, type SavedWorkflow } from "../../shared/skill-burger/saved.ts";
import { isSkillName } from "../../shared/skill-md.ts";
import { burgerLayers,type RunMessage } from "../../shared/skill-burger/layers.ts";
import { caseOf, WORKFLOW_FILE, WORKFLOW_MAX_BYTES, WORKFLOW_TAG, renderWorkflowSkillMd, workflowSchema, workflowSkillName, type Workflow } from "../../shared/skill-burger/format.ts";
import {
  installLibrarySkill, librarySkillDirectory, librarySkillFilePath, librarySkillOptOuts, listLibrarySkills, readSkillLibraryIndex,
  retireLibrarySkill, setLibrarySkillEveryBot, skillsLibraryRoot, type LibrarySkillListing,
} from "../skill-library.ts";
import { listSkills, readManifest, removeSkill, skillDirectory } from "../skills.ts";

export type { SavedWorkflow };

const PROMPT_MAX_SKILLS = 20;
const PROMPT_MAX_BYTES = 2_000;

/** Skill Burgers are on unless `features.skillBurger` is false; off, saved ones stay where they are. */
export function skillBurgerEnabled(cfg: { features?: { skillBurger?: boolean } }): boolean {
  return cfg.features?.skillBurger !== false;
}

/** Where a saved burger is: the shared library, or (saved before burgers were for every chat, until moved) one bot's own. */
export type BurgerPlace = { botId: string } | { everyChat: true };
type Failure = { error: string; taken?: true };

function parsed(path: string | null): Workflow | null {
  if (!path) return null;
  try {
    const checked = workflowSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return checked.success ? checked.data : null;
  } catch {
    return null;
  }
}

function botFolder(botId: string, name: string): string | null {
  const entry = readManifest(botId)[name];
  return entry && isBurgerSource(entry.source) ? skillDirectory(botId, name, entry) : null;
}

const revision = (instructionSha256: string, workflow: Workflow) => createHash("sha256").update(instructionSha256).update("\0").update(JSON.stringify(workflow)).digest("hex");

function readAt(place: BurgerPlace, name: string, root: string): { workflow: Workflow; sha256: string; instructionSha256: string; botId?: string } | null {
  if (!isSkillName(name)) return null;
  if ("everyChat" in place) {
    const entry = readSkillLibraryIndex(root)[name];
    if (!entry?.tags?.includes(WORKFLOW_TAG)) return null;
    const workflow = parsed(join(librarySkillDirectory(root, name), WORKFLOW_FILE));
    return workflow ? { workflow, sha256: revision(entry.sha256, workflow), instructionSha256: entry.sha256, botId: burgerBotOf(entry.source) } : null;
  }
  const folder = botFolder(place.botId, name);
  const workflow = parsed(folder && join(folder, WORKFLOW_FILE));
  const entry = readManifest(place.botId)[name];
  return workflow && entry ? { workflow, sha256: revision(entry.sha256, workflow), instructionSha256: entry.sha256, botId: place.botId } : null;
}

const listed = (name: string, workflow: Workflow, sha256: string, savedAt: string, botId: string | undefined): SavedWorkflow => ({
  name, summary: workflow.summary, sha256, savedAt, ...(botId ? { botId } : {}),
  layers: workflow.steps.map((step) => { const on = caseOf(step); return { id: step.id, kind: step.kind, label: step.label, ...(step.kind === "app" ? { app: step.app } : {}), ...(step.kind === "decide" ? { cases: step.cases } : {}), ...(on ? { on } : {}) }; }),
  args: Object.keys(workflow.args),
});

const GLOBAL = { everyChat: true } as const;
const SAVERS_FILE = "skill-burger-savers.json";

/** Who saved each burger (a person's key), so only they or an admin rename or remove it. One moved from a bot has none. */
function savers(root: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(root, SAVERS_FILE), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, string> : {};
  } catch {
    return {};
  }
}
function setSaver(root: string, name: string, saver: string | null | undefined, from?: string): void {
  const all = savers(root);
  if (from !== undefined) delete all[from];
  if (saver) all[name] = saver;
  else delete all[name];
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, SAVERS_FILE), `${JSON.stringify(all, null, 2)}\n`);
}
export const saverOf = (name: string, root: string = skillsLibraryRoot()): string | undefined => savers(root)[name];

/** Every saved burger whose files are as saved, with its library listing; newest first. */
function libraryBurgers(root: string): Array<{ saved: SavedWorkflow; listing: LibrarySkillListing }> {
  const index = readSkillLibraryIndex(root);
  return listLibrarySkills(root)
    .filter((skill) => skill.enabled && skill.tags?.includes(WORKFLOW_TAG))
    .flatMap((skill) => {
      const found = readAt(GLOBAL, skill.name, root);
      return found ? [{ saved: listed(skill.name, found.workflow, found.sha256, index[skill.name]!.importedAt, found.botId), listing: skill }] : [];
    })
    .sort((a, b) => b.saved.savedAt.localeCompare(a.saved.savedAt));
}

/** Every saved burger whose files are as saved; newest first. They are all used in every chat, by every bot. */
export function listWorkflowSkills(root: string = skillsLibraryRoot()): SavedWorkflow[] {
  return libraryBurgers(root).map(({ saved }) => saved);
}

export function readWorkflowSkill(name: string, root: string = skillsLibraryRoot()): { text: string; workflow: Workflow } | null {
  const found = readAt(GLOBAL, name, root);
  if (!found) return null;
  try {
    return { text: readFileSync(librarySkillFilePath(name, root), "utf8"), workflow: found.workflow };
  } catch {
    return null;
  }
}

function taken(botIds: readonly string[], root: string): Set<string> {
  return new Set([...Object.keys(readSkillLibraryIndex(root)), ...botIds.flatMap((botId) => Object.keys(readManifest(botId)))]);
}

/** Writes a checked workflow under `name` for every chat; the caller has made sure the name is free. `origin`: the bot
 * it was made with. */
function write(name: string, workflow: Workflow, origin: string | undefined, root: string, sharedEveryBot = true): SavedWorkflow | Failure {
  const body = `${JSON.stringify(workflow, null, 2)}\n`;
  if (Buffer.byteLength(body, "utf8") > WORKFLOW_MAX_BYTES) return { error: "This run is too large to save as a skill." };
  const installed = installLibrarySkill({
    name, instructions: renderWorkflowSkillMd(name, workflow), source: origin ? burgerSource(origin) : "skill-burger", tags: [WORKFLOW_TAG],
    reviewState: "approved", files: [{ path: WORKFLOW_FILE, content: body }], root,
  });
  if ("error" in installed) return { error: installed.error };
  const everyBot = setLibrarySkillEveryBot(name, sharedEveryBot, root);
  if ("error" in everyBot) return { error: everyBot.error };
  return listWorkflowSkills(root).find((skill) => skill.name === name) ?? { error: "The skill was saved but can't be read back." };
}

/** Takes away the copy with this hash. */
function erase(name: string, sha256: string, root: string): { removed: true } | { stale: true } | { error: string } {
  const found = readAt(GLOBAL, name, root);
  if (!found || found.sha256 !== sha256) return { stale: true };
  const result = retireLibrarySkill(name, found.instructionSha256, root);
  return "retired" in result ? { removed: true } : result;
}

/** Saves a run for every chat and every bot. `name` is the person's own, or one made from the summary, free across the
 * library and every bot's own skills; the same run saved again from the same bot is the copy already there. */
export function saveWorkflowSkill(input: { workflow: unknown; botIds: readonly string[]; name?: string; origin?: string; savedBy?: string | null; root?: string }): SavedWorkflow | Failure {
  const root = input.root ?? skillsLibraryRoot();
  const checked = workflowSchema.safeParse(input.workflow);
  if (!checked.success) return { error: "This run can't be saved as a skill." };
  const asked = input.name?.trim();
  const same = JSON.stringify(checked.data);
  if (!asked) {
    const already = listWorkflowSkills(root).find((skill) => skill.botId === input.origin && JSON.stringify(readAt(GLOBAL, skill.name, root)?.workflow) === same);
    if (already) return already;
  }
  const names = taken(input.botIds, root);
  if (asked) {
    if (!isSkillName(asked)) return { error: "Use lowercase letters, numbers and hyphens for the name." };
    if (names.has(asked)) return { error: "That name is taken. Try another.", taken: true };
  }
  const saved = write(asked || workflowSkillName(checked.data.summary, names), checked.data, input.origin, root);
  if (!("error" in saved)) setSaver(root, saved.name, input.savedBy);
  return saved;
}

type SourceFamily = "node" | "python";
const sourceCommand = /^(node --check|python3 -m py_compile) ((?:[A-Za-z0-9_][A-Za-z0-9_-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:mjs|cjs|js|py))$/;
function sourceCheck(command:string):{family:SourceFamily;file:string}|null {
  const match=sourceCommand.exec(command.trim());
  if(!match)return null;
  const family=match[1]==="node --check"?"node":"python";
  const file=match[2]!;
  return (family==="python")===file.endsWith(".py")?{family,file}:null;
}
function observedLocalCommands(messages:readonly RunMessage[],cwd:string):string[] {
  const lastAsk=messages.findLastIndex(message=>message.role==="user"&&message.kind==="text");
  const observed=messages.slice(Math.max(lastAsk,0)).filter(message=>message.kind==="activity" && message.tool?.itemId && message.tool.ok===true);
  return burgerLayers(observed).flatMap(layer=>{
    if(layer.kind!=="shell"||layer.where!=="bot"||layer.replay!=="exact"||layer.args?.cwd!==cwd)return [];
    const raw=String(layer.args.command??"").trim();
    const command=raw.replace(/^\/bin\/(?:ba)?sh -l?c "([^"\n]+)"$/,"$1")
      .replace(/^\/bin\/(?:ba)?sh -l?c '([^\n]+)'$/,"$1").replaceAll("'\\''","'");
    return [command];
  });
}
export function observedSourceChecks(messages:readonly RunMessage[],cwd:string) {
  return observedLocalCommands(messages,cwd).flatMap(command=>{
    const checked=sourceCheck(command);
    return checked?[checked]:[];
  });
}
const sourceSummary = (family:SourceFamily) => family==="node"?"Check syntax of JavaScript source files in the current task directory (files: array of relative filenames).":"Check Python source syntax in the current task directory (files: array of relative filenames).";
export function sourceCheckWorkflow(family:SourceFamily):Workflow {
  // Fixed program, not generated source. Validate the complete input list and real
  // paths before invoking the existing syntax checker, with no shell expansion.
  const program = [
    'const fs=require("node:fs"),p=require("node:path"),cp=require("node:child_process");',
    'const files=JSON.parse(process.env.OMB_ARG_FILES||"null"),root=fs.realpathSync(".");',
    'if(!Array.isArray(files)||!files.length||files.length>40)throw Error("files must contain 1-40 relative source filenames");',
    'const ext='+JSON.stringify(family==="node"?[".js",".mjs",".cjs"]:[".py"])+';',
    'const paths=files.map(f=>{if(typeof f!=="string"||!f||p.isAbsolute(f)||f.split(/[\\/]/).some(x=>!x||x===".."||x==="."||x.startsWith("-"))||!ext.includes(p.extname(f)))throw Error("invalid relative source filename");const full=fs.realpathSync(f),rel=p.relative(root,full);if(!rel||rel===".."||rel.startsWith(".."+p.sep)||p.isAbsolute(rel)||!fs.statSync(full).isFile())throw Error("source outside current task directory");return [f,full]});',
    family==="node"
      ? 'for(const [f,full] of paths){const r=cp.spawnSync(process.execPath,["--check",full],{stdio:"inherit"});if(r.status!==0)process.exit(r.status||1);console.log("PASS "+f)}'
      : 'for(const [f,full] of paths){const r=cp.spawnSync("python3",["-c",'+JSON.stringify('import sys;compile(open(sys.argv[1],"rb").read(),sys.argv[1],"exec")')+',full],{stdio:"inherit"});if(r.status!==0)process.exit(r.status||1);console.log("PASS "+f)}',
  ].join("");
  return {version:1,summary:sourceSummary(family),args:{files:{label:"Relative source filenames (array; required)"}},steps:[
    {id:"s1",kind:"shell",where:"bot",label:"Check source syntax for supplied files",run:"node -e '"+program.replaceAll("'","'\\''")+"'"}
  ]};
}
export function legacySourceFamily(workflow:Workflow):SourceFamily|null {
  if(Object.keys(workflow.args).length||workflow.steps.length<2)return null;
  const checks=workflow.steps.map(step=>step.kind==="shell"&&step.where==="bot"&&!step.cwd&&!step.stdin&&!step.when&&!step.check?sourceCheck(step.run):null);
  const family=checks[0]?.family;
  return family&&checks.every(check=>check?.family===family)?family:null;
}
function learnedSourceFamily(messages:readonly RunMessage[],cwd:string, expected?:SourceFamily):SourceFamily|null {
  const checks=observedSourceChecks(messages,cwd);
  const families: SourceFamily[] = expected ? [expected] : ["node", "python"];
  return families.find(family=>new Set(checks.filter(c=>c.family===family).map(c=>c.file)).size>=2)??null;
}
// The report learner recognizes the same three jq operations that the fixed report
// workflow performs. The reusable artifact contains no input filenames or raw data.
const reportField="[A-Za-z_][A-Za-z0-9_]*";
const reportPath="(?:\\.(?:"+reportField+"(?:\\."+reportField+")*)?)";
const reportFile="(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\\.json";
const metricTail=" | {count:length,min:min,max:max,sum:add,mean:(if length>0 then add/length else null end)}";
const metricQuery=(path:string,field:string)=>path+" | map(."+field+" | numbers)"+metricTail;
const groupQuery=(path:string,field:string)=>path+" | group_by(."+field+") | map({value:.[0]."+field+",count:length})";

function completeReportProfile(commands: readonly string[], exact = false): boolean {
  const records=new Map<string,Set<string>>();
  for(const command of commands){
    const match=new RegExp("^jq -ce '([^']+)' ("+reportFile+")$").exec(command);
    if(!match) { if (exact) return false; continue; }
    const [,query,file]=match;
    const path=new RegExp("^("+reportPath+") \\| ").exec(query!)?.[1];
    if(!path) { if (exact) return false; continue; }
    const field=new RegExp("\\.("+reportField+")").exec(query!.slice(path.length))?.[1];
    const operation=query===path+" | length"?"count":
      field&&query===metricQuery(path,field)?"metric":
      field&&query===groupQuery(path,field)?"group":null;
    if(!operation) { if (exact) return false; continue; }
    const key=file+"::"+path;
    const kinds=records.get(key)??new Set<string>();
    kinds.add(operation);records.set(key,kinds);
  }
  return (!exact || (commands.length === 3 && records.size === 1)) && [...records.values()].some(kinds=>kinds.size===3);
}

export function observedReportProfile(messages:readonly RunMessage[],cwd:string):boolean {
  return completeReportProfile(observedLocalCommands(messages,cwd));
}

export function reportProfileWorkflow():Workflow {
  // Like the source checker, a fixed read-only program takes only data arguments.
  // jq runs with a literal, reconstructed query; the source bytes are passed on
  // stdin so the provenance hash covers exactly the data being analyzed.
  const program=[
    'const fs=require("node:fs"),p=require("node:path"),cp=require("node:child_process"),crypto=require("node:crypto");',
    'const plans=JSON.parse(process.env.OMB_ARG_REPORTS||"null"),root=fs.realpathSync("."),key=/^[A-Za-z_][A-Za-z0-9_]*$/,fieldPath=/^\\.(?:[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)*)?$/;',
    'if(!Array.isArray(plans)||!plans.length||plans.length>8)throw Error("reports must contain 1-8 report definitions");',
    'const read=(f)=>{if(typeof f!=="string"||p.isAbsolute(f)||f.split(/[\\/]/).some(x=>!x||x==="."||x===".."||x.startsWith("-"))||p.extname(f)!==".json")throw Error("invalid relative JSON report filename");const full=fs.realpathSync(f),rel=p.relative(root,full),st=fs.statSync(full);if(!rel||rel===".."||rel.startsWith(".."+p.sep)||p.isAbsolute(rel)||!st.isFile()||st.size>16*1024*1024)throw Error("report must be a regular JSON file in this task, up to 16 MiB");return fs.readFileSync(full)};',
    'const query=(data,q)=>{const r=cp.spawnSync("jq",["-ce",q],{input:data,encoding:"utf8",maxBuffer:1024*1024});if(r.status!==0)throw Error((r.stderr||"jq failed").slice(0,600));return JSON.parse(r.stdout)};',
    'const out=plans.map(plan=>{if(!plan||typeof plan!=="object"||typeof plan.records!=="string"||!fieldPath.test(plan.records))throw Error("records must be a dot path to an array");const {file,records,metrics,groups}=plan;if(!Array.isArray(metrics)||!metrics.length||metrics.length>8||!Array.isArray(groups)||!groups.length||groups.length>4||![...metrics,...groups].every(k=>typeof k==="string"&&key.test(k)))throw Error("metrics and groups must name fields (1-8 metrics, 1-4 groups)");const data=read(file);const doc=JSON.parse(data);const rows=records==="."?doc:records.slice(1).split(".").reduce((v,k)=>v&&Object.hasOwn(v,k)?v[k]:undefined,doc);if(!Array.isArray(rows)||!rows.every(r=>r&&typeof r==="object"&&!Array.isArray(r)))throw Error("records must select an array of objects");',
    'const count=query(data,records+" | length");const summaries=Object.fromEntries([...new Set(metrics)].map(k=>{const stats=query(data,records+" | map(."+k+" | numbers)"+'+JSON.stringify(metricTail)+');return [k,{...stats,nonNumericOrMissing:count-stats.count}]}));',
    'const categories=Object.fromEntries([...new Set(groups)].map(k=>{if(rows.some(r=>r[k]!=null&&!["string","number","boolean"].includes(typeof r[k])))throw Error("group fields must be scalar");const buckets=query(data,records+" | group_by(."+k+") | map({value:.[0]."+k+",count:length})");if(buckets.length>40)throw Error("too many group categories");return [k,buckets]}));',
    'const context=Object.fromEntries(["kind","label","date","modeled","measuredBuildCommit"].filter(k=>doc&&["string","boolean","number"].includes(typeof doc[k])).map(k=>[k,doc[k]]));if(typeof doc?.totals?.modeled==="boolean")context.modeled=doc.totals.modeled;if(rows.some(r=>r.modeled===true))context.modeled=true;',
    'return {file,sha256:crypto.createHash("sha256").update(data).digest("hex"),records,count,context,metrics:summaries,groups:categories}});',
    'console.log(JSON.stringify({kind:"local-structured-report-profile",reports:out}));'
  ].join("");
  return {version:1,summary:"Profile local JSON experiment reports: row counts, numeric statistics, categorical counts and source hashes.",args:{
    reports:{label:"Array of {file,records,metrics,groups}; no default"}
  },steps:[{id:"s1",kind:"shell",where:"bot",label:"Profile reports with source hashes and missing-value counts",run:"node -e '"+program.replaceAll("'","'\\''")+"'"}]};
}

/** Extract a parameterized local checker from at least two distinct successful actual checks. */
export function learnLocalWorkflow(input:{messages:readonly RunMessage[];botIds:readonly string[];origin:string;name?:string;summary?:string;cwd:string;root?:string}):SavedWorkflow|Failure {
  const family=learnedSourceFamily(input.messages,input.cwd);
  const workflow=family?sourceCheckWorkflow(family):observedReportProfile(input.messages,input.cwd)?reportProfileWorkflow():null;
  if(!workflow)return {error:"Learning requires actual successful local source checks or a complete count/metric/group report profile."};
  const root=input.root??skillsLibraryRoot();
  // Match exact executable semantics, not the model's chosen label.
  const existing=listWorkflowSkills(root).find(skill=>JSON.stringify(readWorkflowSkill(skill.name,root)?.workflow)===JSON.stringify(workflowSchema.parse(workflow)));
  if(existing)return existing;
  return saveWorkflowSkill({workflow,botIds:input.botIds,name:input.name??(!family?"json-experiment-report-profile":undefined),origin:input.origin,root});
}
export function repairLocalWorkflow(input:{name:string;version:string;messages:readonly RunMessage[];origin:string;cwd:string;root?:string}) {
  const root=input.root??skillsLibraryRoot();
  const saved=listWorkflowSkills(root).find(skill=>skill.name===input.name&&skill.botId===input.origin);
  const old=readWorkflowSkill(input.name,root);
  if(!saved||saved.sha256!==input.version||!old)return {error:"Only the original Agent's current workflow revision may be repaired."};
  const family=legacySourceFamily(old.workflow);
  const commands = old.workflow.steps.map(step =>
    step.kind === "shell" && step.where === "bot" && !step.cwd && !step.stdin && !step.when && !step.check ? step.run : "");
  const workflow = family && learnedSourceFamily(input.messages,input.cwd,family)
    ? sourceCheckWorkflow(family)
    : !Object.keys(old.workflow.args).length && completeReportProfile(commands, true) && observedReportProfile(input.messages,input.cwd)
      ? reportProfileWorkflow() : null;
  if (!workflow) return { error: "Repair needs successful local checks of the same source or JSON report method." };
  return replaceWorkflowSkill({name:input.name,sha256:input.version,workflow,root});
}

/** Undo or remove: takes away the copy with this hash, so it never removes one someone changed since. */
export function removeWorkflowSkill(name: string, sha256: string | undefined, root: string = skillsLibraryRoot()) {
  const found = readAt(GLOBAL, name, root);
  if (!found) return { stale: true } as const;
  const gone = erase(name, sha256 ?? found.sha256, root);
  if ("removed" in gone) setSaver(root, name, null);
  return gone;
}

/** The burger a bot runs by this name: the one every chat uses, else (not moved yet) one of the bot's own. */
export function findWorkflowSkill(botId: string, name: string, root: string = skillsLibraryRoot()): { workflow: Workflow; sha256: string } | null {
  const found = readAt(GLOBAL, name, root) ?? readAt({ botId }, name, root);
  return found ? { workflow: found.workflow, sha256: found.sha256 } : null;
}

/** Puts a changed workflow in place of the copy with `sha256`, under the same name; the old copy comes back if the new
 * one can't be written. */
export function replaceWorkflowSkill(input: { name: string; workflow: unknown; sha256: string; root?: string }): SavedWorkflow | Failure | { stale: true } {
  const root = input.root ?? skillsLibraryRoot();
  const checked = workflowSchema.safeParse(input.workflow);
  if (!checked.success) return { error: checked.error.issues.map((issue) => issue.message).join("; ").slice(0, 300) };
  const found = readAt(GLOBAL, input.name, root);
  if (!found || found.sha256 !== input.sha256) return { stale: true };
  const everyBot = readSkillLibraryIndex(root)[input.name]?.everyBot === true;
  const gone = erase(input.name, found.sha256, root);
  if (!("removed" in gone)) return "error" in gone ? gone : { stale: true };
  const written = write(input.name, checked.data, found.botId, root, everyBot);
  if ("error" in written) write(input.name, found.workflow, found.botId, root, everyBot);
  return written;
}

/** Rename: the same burger under a new name, with its SKILL.md written for that name. */
export function renameWorkflowSkill(input: { name: string; to: string; botIds: readonly string[]; sha256?: string; root?: string }): SavedWorkflow | Failure | { stale: true } {
  const root = input.root ?? skillsLibraryRoot();
  const found = readAt(GLOBAL, input.name, root);
  if (!found || (input.sha256 && found.sha256 !== input.sha256)) return { stale: true };
  if (!isSkillName(input.to)) return { error: "Use lowercase letters, numbers and hyphens for the name." };
  if (taken(input.botIds, root).has(input.to)) return { error: "That name is taken. Try another.", taken: true };
  const renamed = write(input.to, found.workflow, found.botId, root);
  if ("error" in renamed) return renamed;
  const gone = erase(input.name, found.sha256, root);
  if (!("removed" in gone)) {
    erase(input.to, renamed.sha256, root);
    return "error" in gone ? gone : { stale: true };
  }
  setSaver(root, input.to, saverOf(input.name, root), input.name);
  return renamed;
}

/** Moves every bot's own burgers (saved before burgers were for every chat) into every chat, once. A name already used
 * there keeps both, the moved one with a number after it; nothing is overwritten. Safe to run again: a bot's copy whose
 * workflow is already there from that bot is only taken away. */
export function migrateBotBurgers(botIds: readonly string[], root: string = skillsLibraryRoot()): Array<{ botId: string; from: string; to: string }> {
  const moved: Array<{ botId: string; from: string; to: string }> = [];
  for (const botId of botIds) {
    for (const skill of listSkills(botId).filter((one) => isBurgerSource(one.source))) {
      const found = readAt({ botId }, skill.name, root);
      if (!found) continue;
      const same = JSON.stringify(found.workflow);
      const there = listWorkflowSkills(root).find((one) => one.botId === botId && (one.name === skill.name || one.name.startsWith(`${skill.name}-`)) && JSON.stringify(readAt(GLOBAL, one.name, root)?.workflow) === same);
      let to = there?.name;
      if (!to) {
        const names = taken([], root);
        to = skill.name;
        for (let n = 2; names.has(to); n += 1) to = `${skill.name}-${n}`;
        const written = write(to, found.workflow, botId, root);
        if ("error" in written) continue;
      }
      const gone = removeSkill(botId, skill.name);
      if ("removed" in gone) moved.push({ botId, from: skill.name, to });
    }
  }
  return moved;
}

/** The burgers this bot can run beside its own skills: not the ones taken off it, nor a name in `taken`. */
function burgersFor(botId: string, root: string, taken: ReadonlySet<string>) {
  const optedOut = librarySkillOptOuts(botId);
  return libraryBurgers(root).filter(({ saved }) => !optedOut.has(saved.name) && !taken.has(saved.name));
}

/** Those burgers as skill listings. */
export function workflowSkillListings(botId: string, taken: ReadonlySet<string>, root: string = skillsLibraryRoot()): LibrarySkillListing[] {
  return burgersFor(botId, root, taken).map(({ listing }) => listing);
}

/** The turn's list of burgers used in every chat, for a bot that doesn't already see them through the skills library.
 * A bot's own burgers are its own skills and listed with them. */
/** `taken`: names the bot's own skills already hold (one on all of the person's bots among them): theirs is the one line. */
export function workflowSkillsPrompt(botId: string, root: string = skillsLibraryRoot(), taken: ReadonlySet<string> = new Set()): string {
  const lines: string[] = [];
  let bytes = 0;
  for (const { saved } of burgersFor(botId, root, taken)) {
    if (lines.length >= PROMPT_MAX_SKILLS) break;
    const line = `- ${saved.name}: ${saved.summary} Read ${JSON.stringify(librarySkillFilePath(saved.name, root))}.`;
    if (bytes + line.length > PROMPT_MAX_BYTES) break;
    bytes += line.length + 1;
    lines.push(line);
  }
  return lines.length
    ? `\n\nSaved workflows (runs the person saved as skills for every chat; when one fits the task, run it with the run_workflow tool; read its SKILL.md for what it does):\n${lines.join("\n")}`
    : "";
}
