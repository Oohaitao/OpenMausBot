import type { DepartmentReach } from "../../shared/departments.ts";
import { departmentWall, type ReachBot } from "../../shared/department-reach.ts";

export const INVESTMENT_DEPARTMENT = "投资部";
export const ENGINEERING_DEPARTMENT = "工程运维部";

const INVESTMENT_SECTION_ALIASES = new Set([
  INVESTMENT_DEPARTMENT.toLowerCase(),
  "investment",
  "investment department",
]);

export interface CollaboratorRef {
  id: string;
  name: string;
  section?: string;
  role?: "vp" | "chief" | "specialist";
}

export function classifyDepartmentRole(
  bot: Pick<ReachBot, "section" | "chiefOfStaff" | "managedSections">,
): "vp" | "chief" | "specialist" {
  if (bot.chiefOfStaff !== true) return "specialist";
  const hasManagedSections =
    Array.isArray(bot.managedSections) &&
    bot.managedSections.some((name) => typeof name === "string" && name.trim().length > 0);
  if (hasManagedSections || !bot.section?.trim()) return "vp";
  return "chief";
}

/** Filters eligible collaborators using native `departmentWall` (defaults to `"chiefs"`). */
export function filterAllowedCollaborators(
  callerId: string,
  bots: readonly (ReachBot & { name: string; canDelegate?: boolean })[],
  reach: DepartmentReach = "chiefs",
): CollaboratorRef[] {
  const caller = bots.find((bot) => bot.id === callerId);
  if (!caller || caller.hidden === true) return [];

  const allowed: CollaboratorRef[] = [];
  for (const target of bots) {
    if (target.id === caller.id) continue;
    if (target.hidden === true) continue;
    if (target.canDelegate === false) continue;
    if (departmentWall(caller, target, reach, bots) !== null) continue;

    const section = target.section?.trim();
    allowed.push({
      id: target.id,
      name: target.name,
      ...(section ? { section } : {}),
      role: classifyDepartmentRole(target),
    });
  }
  return allowed;
}

/** Only the Investment Department chief may propose portfolio changes or modify monitors. */
export function canMutateInvestmentPortfolio(
  bot: Pick<ReachBot, "id" | "section" | "chiefOfStaff">,
): boolean {
  if (bot.chiefOfStaff !== true) return false;
  const sec = bot.section?.trim().toLowerCase() ?? "";
  return INVESTMENT_SECTION_ALIASES.has(sec);
}
