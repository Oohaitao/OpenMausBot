// Finder is a view and editor of the existing registered Skills Library. No second copy of a registered skill.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { ALL_BOTS_SCOPE, normalizeSkillScope, type SkillScope, type WorkspaceSkillItem } from "../shared/workspace-skills.ts";
import { SKILL_NAME_MAX } from "../shared/skill-md.ts";
import { DATA_DIR } from "./config.ts";
import { readDepartmentSkills } from "./department-skills.ts";
import { installLibrarySkill, librarySkillDirectory, librarySkillOptOuts, listLibrarySkills, readLibrarySkillFile, readSkillLibraryIndex, setLibrarySkillDepartments, setLibrarySkillEveryBot, setLibrarySkillOptOut, setLibrarySkillReviewState, skillsLibraryRoot, retireLibrarySkill, replaceFinderLibraryFolder, renameLibrarySkill } from "./skill-library.ts";
import { librarySkillFiles } from "./skill-side-files.ts";
import { prepareSkillFolder, skillFilePathProblem, type SkillFolderFile } from "./skill-folder.ts";
import { renameSkillUsage, skillUsageFor } from "./skill-usage.ts";
import type { Store } from "./store.ts";
import { rewriteSkillNameInFrontmatter, type installWorkspaceSkillFolder } from "./workspace-skills.ts";

export function finderLibrary(store: Pick<Store, "bots" | "bot" | "patchBot">, dataDir = DATA_DIR) {
  const root = skillsLibraryRoot(dataDir);
  const items = (): WorkspaceSkillItem[] => {
    const index = readSkillLibraryIndex(root), departments = readDepartmentSkills(root), usage = skillUsageFor(root);
    return listLibrarySkills(root).map(skill => {
      const entry = index[skill.name]!, assigned = store.bots.filter(bot => bot.assignedSkills?.includes(skill.name)).map(bot => bot.id);
      const scope = normalizeSkillScope({ allBots: skill.everyBot, departments: departments.withSkill(skill.name), bots: assigned });
      return { id: `library:${skill.name}`, name: skill.name, description: skill.description, origin: "workspace", source: skill.source,
        sourceKind: entry.finder?.sourceKind ?? "local", enabled: skill.enabled, scope,
        botOff: store.bots.filter(bot => !assigned.includes(bot.id) && librarySkillOptOuts(bot.id, dataDir).has(skill.name)).map(bot => bot.id),
        editable: Boolean(entry.finder), readOnly: false, warnings: skill.warnings, files: ["SKILL.md", ...(skill.files ?? [])],
        importedAt: skill.importedAt, ...(entry.finder?.plugin ? { plugin: entry.finder.plugin } : {}),
        ...(usage[skill.name] ? { usageCount: usage[skill.name].uses, lastUsedAt: usage[skill.name].lastUsedAt } : {}) };
    });
  };
  const get = (name: string) => items().find(item => item.name === name);
  const scopeTo = (name: string, raw: Partial<SkillScope>) => {
    const scope = normalizeSkillScope(raw);
    if (scope.devices?.length) return { error: "Choose a team or specific agents to share a registered skill." };
    if (scope.bots.some(id => !store.bot(id))) return { error: "Unknown agent in skill scope." };
    const departments = setLibrarySkillDepartments(name, scope.departments, root);
    if ("error" in departments || "absent" in departments) return { error: "Could not set skill departments." };
    const all = setLibrarySkillEveryBot(name, scope.allBots, root);
    if ("error" in all) return all;
    for (const bot of store.bots) {
      const names = new Set(bot.assignedSkills ?? []);
      const wanted = scope.allBots ? names.has(name) : scope.bots.includes(bot.id);
      if (names.has(name) !== wanted) {
        if (wanted) names.add(name); else names.delete(name);
        store.patchBot(bot.id, { assignedSkills: [...names] });
      }
      if (!scope.allBots && wanted) setLibrarySkillOptOut(bot.id, name, false, dataDir);
    }
    return { ok: true as const };
  };
  const files = (name: string): SkillFolderFile[] | null => {
    const md = readLibrarySkillFile(name, root), side = librarySkillFiles(name, root);
    if (md === null || side === null) return null;
    const dir = librarySkillDirectory(root, name);
    return [{ path: "SKILL.md", content: md }, ...side.map(file => ({ ...file, executable: (statSync(join(dir, file.path)).mode & 0o100) !== 0 }))];
  };
  const register: typeof installWorkspaceSkillFolder = input => {
    const prepared = prepareSkillFolder(input.files);
    if ("error" in prepared) return prepared;
    const name = prepared.parsed.name, existing = get(name);
    if (existing) {
      const stored = files(name);
      const digest = (f: SkillFolderFile[]) => createHash("sha256").update(JSON.stringify(f.map(v => [v.path, !!v.executable, createHash("sha256").update(v.content).digest("hex")]).sort((a,b) => String(a[0]).localeCompare(String(b[0]))))).digest("hex");
      if (!stored || digest(stored) !== digest([{ path: "SKILL.md", content: prepared.skillMd }, ...prepared.files])) return { error: `A different version of ${name} is already registered. Update it through the existing library review flow.` };
      // An explicit import of identical bytes shares the existing registration, without changing prior scope.
      const wanted = normalizeSkillScope(input.scope ?? ALL_BOTS_SCOPE);
      const current = existing.scope;
      if (current.allBots) return existing;
      const result = scopeTo(name, { allBots: wanted.allBots || current.allBots, departments: [...wanted.departments, ...current.departments], bots: [...wanted.bots, ...current.bots], devices: wanted.devices });
      return "error" in result ? result : get(name)!;
    }
    const scope = normalizeSkillScope(input.scope ?? ALL_BOTS_SCOPE);
    if (scope.devices?.length) return { error: "Choose a team or specific agents to share a registered skill." };
    if (scope.bots.some(id => !store.bot(id))) return { error: "Unknown agent in skill scope." };
    const registered = installLibrarySkill({ name, instructions: prepared.skillMd, description: prepared.parsed.description, source: input.source,
      license: prepared.parsed.license, compatibility: prepared.parsed.compatibility, tags: prepared.parsed.tags, warnings: [...prepared.warnings, ...prepared.skipped.map(file => `Skipped: ${file.path}`)],
      reviewState: "disabled", files: prepared.files, finder: { sourceKind: input.sourceKind, plugin: input.plugin }, root });
    if ("error" in registered) return registered;
    const result = scopeTo(name, scope);
    return "error" in result ? result : get(name)!;
  };
  const toggle = (name: string, botId: string, enabled: boolean) => {
    const bot = store.bot(botId), item = get(name);
    if (!bot || !item) return { error: "Unknown agent or skill." };
    const names = new Set(bot.assignedSkills ?? []);
    if (!enabled) names.delete(name);
    else if (!item.scope.allBots && !item.scope.departments.includes(bot.section ?? "") && !names.has(name)) names.add(name);
    store.patchBot(botId, { assignedSkills: [...names] });
    setLibrarySkillOptOut(botId, name, !enabled, dataDir);
    return { ok: true as const };
  };
  const remove = (name: string) => {
    const entry = readSkillLibraryIndex(root)[name];
    if (!entry) return { error: "Unknown library skill." };
    // Do not delete a reviewed version; the existing library retirement flow archives its files.
    const result = retireLibrarySkill(name, entry.sha256, root);
    if ("error" in result) return result;
    if ("stale" in result) return { error: "Skill changed after review." };
    for (const bot of store.bots) if (bot.assignedSkills?.includes(name)) store.patchBot(bot.id, { assignedSkills: bot.assignedSkills.filter(one => one !== name) });
    return { ok: true as const };
  };
  const edit = (name: string, path: string, content: string | null) => {
    if (skillFilePathProblem(path) || (path === "SKILL.md" && content === null)) return { error: "Invalid skill file path." };
    const current = files(name);
    if (!current) return { error: "Skill files changed after review." };
    const next = current.filter(file => file.path !== path);
    if (content !== null) next.push({ path, content, executable: current.find(file => file.path === path)?.executable });
    const result = replaceFinderLibraryFolder(name, next, root);
    return "error" in result ? result : get(name)!;
  };
  const rename = (name: string, to: string) => {
    const entry = readSkillLibraryIndex(root)[name];
    if (!entry?.finder) return { error: "Use the existing reviewed capability rename workflow for this skill." };
    const result = renameLibrarySkill({ from: name, to, expectSha256: entry.sha256, root, dataDir, bots: store.bots, patchAssigned: (id, assignedSkills) => { store.patchBot(id, { assignedSkills }); } });
    if ("error" in result) return result;
    if ("stale" in result) return { error: "Skill changed after review." };
    renameSkillUsage(name, to, root);
    return get(to)!;
  };
  const duplicate = (name: string, scope?: Partial<SkillScope>) => {
    const item = get(name), source = files(name);
    if (!item || !source) return { error: "Library skill not found or changed." };
    const index = readSkillLibraryIndex(root);
    let n = 1, next = "";
    do { const suffix = n === 1 ? "-copy" : `-copy-${n}`; next = name.slice(0, SKILL_NAME_MAX - suffix.length).replace(/-+$/, "") + suffix; n++; } while (index[next]);
    return register({ source: item.source, sourceKind: item.sourceKind, files: source.map(file => file.path === "SKILL.md" ? { ...file, content: rewriteSkillNameInFrontmatter(Buffer.from(file.content).toString("utf8"), next) } : file), scope: scope ?? item.scope });
  };
  return { items, get, register, scopeTo, toggle, remove, files, edit, rename, duplicate, enable: (name: string, enabled: boolean) => setLibrarySkillReviewState(name, enabled ? "approved" : "disabled", root) };
}
