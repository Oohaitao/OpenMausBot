import { botOwner } from "../../shared/bot-owner.ts";
import type { ReachBot } from "../../shared/department-reach.ts";

export const ROLE_IDS = Object.freeze({
  vp: "1087aacb-f2fb-4fa4-aa98-2c50d286501b",
  investChief: "4cdd601e-b9af-426f-8f15-46cef6ed1207",
  intelSpecialist: "5b86b511-a653-526f-adb2-a28193a26f0b",
  engChief: "c94f93c3-fd48-40cf-b304-e636346f8f06",
  marketScout: "market-scout",
});
export const INVESTMENT_DEPARTMENT = "投资部";
export const ENGINEERING_DEPARTMENT = "工程运维部";
export type RoleBot = ReachBot & { name?: string; home?: unknown; movedTo?: unknown };
type Role = keyof typeof ROLE_IDS;

export function investmentSection(name?: string) {
  return [INVESTMENT_DEPARTMENT, "investment", "investment department"].includes(name?.trim().toLowerCase() ?? "");
}

export function localMember(bot: RoleBot | null | undefined): bot is RoleBot {
  return !!bot && !bot.hidden && !bot.home && !bot.movedTo;
}

/** A name, a department title or a migrated stand-in never confer authority. */
export function matchesRole(bot: RoleBot | null | undefined, role: Role): boolean {
  if (!localMember(bot) || bot.id !== ROLE_IDS[role] || botOwner(bot)) return false;
  const chief = bot.chiefOfStaff === true;
  switch (role) {
    case "vp":
      return chief && !!bot.managedSections?.some(investmentSection) &&
        bot.managedSections.some(s => s.trim() === ENGINEERING_DEPARTMENT);
    case "engChief":
      return chief && bot.section?.trim() === ENGINEERING_DEPARTMENT;
    case "investChief":
      return chief && investmentSection(bot.section);
    case "marketScout":
    case "intelSpecialist":
      return !chief && investmentSection(bot.section);
  }
}

export function boundRole<T extends RoleBot>(bots: readonly T[], role: Role): T | undefined {
  const matches = bots.filter(b => b.id === ROLE_IDS[role]);
  if (matches.length !== 1 || !matchesRole(matches[0], role)) return;
  const candidate = matches[0];
  const name = (b: RoleBot) => b.name?.normalize("NFKC").trim().toLowerCase();
  if (name(candidate) && bots.some(b => b !== candidate && localMember(b) && name(b) === name(candidate))) return;
  return candidate;
}

export function repairTeam(bots: readonly RoleBot[]) {
  return { chief: boundRole(bots, "vp")?.id, engineer: boundRole(bots, "engChief")?.id };
}

export function authorizedLead(host: {
  investmentLead?(): string | undefined;
  defaults?(): {agent: string} | undefined;
  settingsError?(): string | undefined;
}, agent: string) {
  const saved = host.defaults?.();
  return agent === ROLE_IDS.investChief && host.investmentLead?.() === agent &&
    (!saved || saved.agent === agent) && !host.settingsError?.();
}
