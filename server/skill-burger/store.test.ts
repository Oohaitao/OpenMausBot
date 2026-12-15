import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { renderWorkflowSkillMd, WORKFLOW_FILE, type Workflow } from "../../shared/skill-burger/format.ts";
import { burgerSource } from "../../shared/skill-burger/saved.ts";
import { librarySkillDirectory, readSkillLibraryIndex } from "../skill-library.ts";
import { installSkill, listSkills, setSkillEnabled } from "../skills.ts";
import { reportProfileWorkflow, observedReportProfile, sourceCheckWorkflow, observedSourceChecks, repairLocalWorkflow, learnLocalWorkflow, findWorkflowSkill, listWorkflowSkills, migrateBotBurgers, readWorkflowSkill, removeWorkflowSkill, renameWorkflowSkill, saveWorkflowSkill, saverOf, workflowSkillsPrompt } from "./store.ts";

const workflow: Workflow = {
  version: 1,
  summary: "Email the weekly sales sheet to Priya",
  args: { recipient: { default: "priya@example.com", label: "recipient email" } },
  steps: [
    { id: "s1", kind: "app", app: "googlesheets", tool: "GOOGLESHEETS_BATCH_GET", label: "Read from Google Sheets", args: { spreadsheet_id: "1AbC" } },
    { id: "s2", kind: "ai", deterministic: false, label: "Write the body", prompt: "Write it.", input: { $step: "s1" } },
    { id: "s3", kind: "app", app: "gmail", tool: "GMAIL_SEND_EMAIL", label: "Send email", args: { recipient_email: { $arg: "recipient" }, body: { $step: "s2" } } },
  ],
};

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "burger-"));
  const bot = `burger-bot-${Math.random().toString(36).slice(2, 10)}`;
  return { root, bot, botIds: [bot] };
};

/** A burger the way one bot kept it as its own skill, before burgers were for every chat. */
function oldBotBurger(bot: string, name: string, saved: Workflow = workflow) {
  installSkill(bot, burgerSource(bot), [{ path: "SKILL.md", content: renderWorkflowSkillMd(name, saved) }, { path: WORKFLOW_FILE, content: JSON.stringify(saved) }]);
  setSkillEnabled(bot, name, true);
}

describe("saved burgers", () => {
  it("saves a run for every chat and every bot, remembering the bot it was made with and who saved it", () => {
    const { root, bot, botIds } = fixture();
    const saved = saveWorkflowSkill({ workflow, origin: bot, savedBy: "ada@acme.test", botIds, root });
    if ("error" in saved) throw new Error(saved.error);
    expect(saved).toMatchObject({ name: "email-the-weekly-sales-sheet-to", botId: bot, args: ["recipient"] });
    expect(saved.layers.map((layer) => [layer.kind, layer.app])).toEqual([["app", "googlesheets"], ["ai", undefined], ["app", "gmail"]]);
    expect(readSkillLibraryIndex(root)[saved.name]).toMatchObject({ everyBot: true, reviewState: "approved", tags: ["workflow"], source: `skill-burger:${bot}`, files: [WORKFLOW_FILE] });
    expect(JSON.parse(readFileSync(join(librarySkillDirectory(root, saved.name), WORKFLOW_FILE), "utf8"))).toEqual(workflow);
    expect(listSkills(bot)).toEqual([]);
    expect(saverOf(saved.name, root)).toBe("ada@acme.test");
    expect(readWorkflowSkill(saved.name, root)).toMatchObject({ workflow });
    expect(workflowSkillsPrompt("any-other-bot", root)).toContain(`- ${saved.name}: ${workflow.summary} Read`);
    // Any bot finds it to run.
    expect(findWorkflowSkill("any-other-bot", saved.name, root)).toMatchObject({ workflow });
    expect(listWorkflowSkills(root).map((skill) => skill.name)).toEqual([saved.name]);
  });

  it("refuses a taken or malformed name and a workflow that isn't one", () => {
    const { root, bot, botIds } = fixture();
    saveWorkflowSkill({ workflow, name: "sales-email", origin: bot, botIds, root });
    expect(saveWorkflowSkill({ workflow, name: "sales-email", origin: bot, botIds, root })).toMatchObject({ taken: true });
    expect(saveWorkflowSkill({ workflow, name: "Sales Email", origin: bot, botIds, root })).toHaveProperty("error");
    expect(saveWorkflowSkill({ workflow: { ...workflow, steps: [] }, origin: bot, botIds, root })).toHaveProperty("error");
    expect(saveWorkflowSkill({ workflow, origin: bot, botIds, root })).toMatchObject({ name: "sales-email" });
  });

  it("renames in place, keeping who saved it, and undoes a save, but never a copy that changed since", () => {
    const { root, bot, botIds } = fixture();
    const saved = saveWorkflowSkill({ workflow, origin: bot, savedBy: "ada@acme.test", botIds, root });
    if ("error" in saved) throw new Error(saved.error);
    const renamed = renameWorkflowSkill({ name: saved.name, to: "weekly-sales", botIds, root });
    if ("error" in renamed || "stale" in renamed) throw new Error("rename failed");
    expect(readWorkflowSkill("weekly-sales", root)?.text).toContain("name: weekly-sales");
    expect(saverOf("weekly-sales", root)).toBe("ada@acme.test");
    expect(saverOf(saved.name, root)).toBeUndefined();
    expect(removeWorkflowSkill("weekly-sales", "0".repeat(64), root)).toEqual({ stale: true });
    expect(removeWorkflowSkill("weekly-sales", renamed.sha256, root)).toEqual({ removed: true });
    expect(listWorkflowSkills(root)).toEqual([]);

    const again = saveWorkflowSkill({ workflow, origin: bot, botIds, root });
    if ("error" in again) throw new Error(again.error);
    writeFileSync(join(librarySkillDirectory(root, again.name), WORKFLOW_FILE), "{}");
    expect(listWorkflowSkills(root)).toEqual([]);
    expect(removeWorkflowSkill(again.name, again.sha256, root)).toEqual({ stale: true });
  });

  it("moves each bot's own burgers into every chat once, keeping both on a name clash and overwriting nothing", () => {
    const { root, bot } = fixture();
    const other = `${bot}-b`;
    const changed: Workflow = { ...workflow, summary: "Email the sales sheet to Sam" };
    // One already used in every chat holds the name the first bot's burger has.
    const there = saveWorkflowSkill({ workflow: changed, name: "sales-email", origin: other, botIds: [], root });
    if ("error" in there) throw new Error(there.error);
    oldBotBurger(bot, "sales-email");
    oldBotBurger(other, "weekly-numbers", changed);
    expect(findWorkflowSkill(bot, "sales-email", root)).toMatchObject({ workflow: changed });

    const moved = migrateBotBurgers([bot, other], root);
    expect(moved).toEqual([{ botId: bot, from: "sales-email", to: "sales-email-2" }, { botId: other, from: "weekly-numbers", to: "weekly-numbers" }]);
    expect(listSkills(bot)).toEqual([]);
    expect(listSkills(other)).toEqual([]);
    expect(readWorkflowSkill("sales-email", root)?.workflow).toEqual(changed);
    expect(readWorkflowSkill("sales-email-2", root)?.workflow).toEqual(workflow);
    expect(listWorkflowSkills(root).map((skill) => [skill.name, skill.botId]).sort()).toEqual([["sales-email", other], ["sales-email-2", bot], ["weekly-numbers", other]]);
    // Again: nothing left to move, nothing written twice.
    expect(migrateBotBurgers([bot, other], root)).toEqual([]);
    expect(listWorkflowSkills(root)).toHaveLength(3);
    // A move cut off after writing (the bot's copy still there) only takes the bot's copy away on the next start.
    oldBotBurger(bot, "sales-email-2");
    expect(migrateBotBurgers([bot], root)).toEqual([{ botId: bot, from: "sales-email-2", to: "sales-email-2" }]);
    expect(listWorkflowSkills(root)).toHaveLength(3);
  });
});

it("saving the same run again from the same bot gives back the burger it already saved", () => {
  const root = mkdtempSync(join(tmpdir(), "burger-"));
  const bot = `burger-bot-${Math.random().toString(36).slice(2, 10)}`;
  const first = saveWorkflowSkill({ workflow, origin: bot, botIds: [bot], root });
  const again = saveWorkflowSkill({ workflow, origin: bot, botIds: [bot], root });
  expect(again).toEqual(first);
  expect(listWorkflowSkills(root)).toHaveLength(1);
});


it("learns actual local syntax checks without capturing external or failed operations",()=>{
  const {root,bot,botIds}=fixture();
  const cwd="/task/source";
  const call=(id:string,command:string,ok=true)=>({id,role:"bot",kind:"activity",tool:{name:"exec_command",itemId:id,ok,input:JSON.stringify({command,cwd})}});
  const messages=[{id:"u",role:"user",kind:"text",text:"/learn workflow check source syntax"},
    call("a","/bin/bash -lc 'node --check first.mjs'"),call("b","/bin/bash -c 'node --check second.mjs'"),
    call("compound","/bin/bash -c 'node --check third.mjs && echo done'"),
    call("c","node --check broken.mjs",false),call("d","git push origin main"),call("e","node --check ../other.mjs")];
  const saved=learnLocalWorkflow({messages,botIds,origin:bot,name:"source-checks",summary:"Check source syntax",cwd,root});
  if("error" in saved)throw new Error(saved.error);
  expect(observedSourceChecks(messages,cwd).map(check=>check.file)).toEqual(["first.mjs","second.mjs"]);
  expect(readWorkflowSkill(saved.name,root)?.workflow).toEqual(sourceCheckWorkflow("node"));
  expect(saved.args).toEqual(["files"]);
  expect(learnLocalWorkflow({messages,botIds,origin:bot,cwd,root})).toEqual(saved);
  const old=saveWorkflowSkill({name:"legacy",origin:bot,botIds,root,workflow:{version:1,summary:"Old fixed filenames",args:{},steps:[
    {id:"s1",kind:"shell",where:"bot",label:"First",run:"node --check old.mjs"},
    {id:"s2",kind:"shell",where:"bot",label:"Second",run:"node --check old-two.mjs"}]}});
  if("error" in old)throw new Error(old.error);
  const repaired=repairLocalWorkflow({name:old.name,version:old.sha256,origin:bot,messages,cwd,root});
  expect(repaired).toMatchObject({name:"legacy",args:["files"]});
  expect(repaired).not.toMatchObject({sha256:old.sha256});
  expect(repairLocalWorkflow({name:old.name,version:old.sha256,origin:bot,messages,cwd,root})).toHaveProperty("error");
  expect(learnLocalWorkflow({messages:messages.slice(0,2),botIds,origin:bot,name:"insufficient",summary:"Check source",cwd,root})).toHaveProperty("error");
});

it("learns a structured report profile only from all three successful operations on the same report",()=>{
  const {root,bot,botIds}=fixture();
  const cwd="/task/report";
  const call=(id:string,command:string,ok=true)=>({id,role:"bot",kind:"activity",tool:{name:"exec_command",itemId:id,ok,input:JSON.stringify({command,cwd})}});
  const count="jq -ce '.replies | length' report.json";
  const metric="jq -ce '.replies | map(.latency | numbers) | {count:length,min:min,max:max,sum:add,mean:(if length>0 then add/length else null end)}' report.json";
  const group="jq -ce '.replies | group_by(.shape) | map({value:.[0].shape,count:length})' report.json";
  const messages=[{id:"u",role:"user",kind:"text",text:"Analyze report"},call("a",count),
    call("b",'/bin/bash -lc "'+metric+'"'),call("c",group)];
  expect(observedReportProfile(messages,cwd)).toBe(true);
  expect(observedReportProfile(messages.slice(0,3),cwd)).toBe(false);
  expect(observedReportProfile([...messages.slice(0,3),call("d",group,false)],cwd)).toBe(false);
  expect(observedReportProfile([...messages.slice(0,3),call("d",group.replace("report.json","other.json"))],cwd)).toBe(false);
  const saved=learnLocalWorkflow({messages,botIds,origin:bot,cwd,root});
  if("error" in saved)throw new Error(saved.error);
  expect(saved.args).toEqual(["reports"]);
  expect(readWorkflowSkill(saved.name,root)?.workflow).toEqual(reportProfileWorkflow());
  expect(learnLocalWorkflow({messages,botIds,origin:bot,cwd,root})).toEqual(saved);
  const fixed = (name: string, commands: string[]) => {
    const old = saveWorkflowSkill({ name, origin: bot, botIds, root, workflow: { version: 1, summary: "Fixed report",
      args: {}, steps: commands.map((run, i) => ({ id: "s" + i, kind: "shell", where: "bot", label: "Report", run })) } });
    if ("error" in old) throw new Error(old.error);
    return { name, version: old.sha256, origin: bot, messages, cwd, root };
  };
  const old = fixed("fixed-report", [count,metric,group].map(command => command.replace(".replies", ".expenses")));
  expect(repairLocalWorkflow({ ...old, messages: messages.slice(0,3) })).toHaveProperty("error");
  expect(repairLocalWorkflow(fixed("mixed-report", [count,metric,group,"echo keep"]))).toHaveProperty("error");
  expect(repairLocalWorkflow(old)).toMatchObject({ name: old.name, args: ["reports"] });
  expect(readWorkflowSkill(old.name,root)?.workflow).toEqual(reportProfileWorkflow());
});
