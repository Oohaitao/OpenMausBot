import type { DepartmentReach } from "../../shared/departments.ts";
import { departmentWall, type ReachBot } from "../../shared/department-reach.ts";

import { localMember, matchesRole, type RoleBot } from "./role-bindings.ts";
export { INVESTMENT_DEPARTMENT, ENGINEERING_DEPARTMENT } from "./role-bindings.ts";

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
  if (!localMember(caller)) return [];

  const allowed: CollaboratorRef[] = [];
  for (const target of bots) {
    if (target.id === caller.id) continue;
    if (!localMember(target)) continue;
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
export function canMutateInvestmentPortfolio(bot: RoleBot): boolean {
  return matchesRole(bot, "investChief");
}
