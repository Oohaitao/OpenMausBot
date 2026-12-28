import { describe, expect, it } from "vitest";

import { departmentWall, type ReachBot } from "../../shared/department-reach.ts";
import { authorizedLead, boundRole, repairTeam, type RoleBot } from "./role-bindings.ts";
import {
  ENGINEERING_DEPARTMENT,
  INVESTMENT_DEPARTMENT,
  canMutateInvestmentPortfolio,
  classifyDepartmentRole,
  filterAllowedCollaborators,
} from "./department-policy.ts";

type OrgBot = ReachBot & { name: string; canDelegate?: boolean };

const vp: OrgBot = {
  id: "1087aacb-f2fb-4fa4-aa98-2c50d286501b",
  name: "大总管",
  chiefOfStaff: true,
  managedSections: [INVESTMENT_DEPARTMENT, ENGINEERING_DEPARTMENT],
  canDelegate: true,
};

const investChief: OrgBot = {
  id: "4cdd601e-b9af-426f-8f15-46cef6ed1207",
  name: "投资负责人",
  section: INVESTMENT_DEPARTMENT,
  chiefOfStaff: true,
  canDelegate: true,
};

const intelSpecialist: OrgBot = {
  id: "5b86b511-a653-526f-adb2-a28193a26f0b",
  name: "情报负责人",
  section: INVESTMENT_DEPARTMENT,
  chiefOfStaff: false,
  canDelegate: true,
};

const marketScout: OrgBot = {
  id: "market-scout",
  name: "盘面哨兵",
  section: INVESTMENT_DEPARTMENT,
  chiefOfStaff: false,
  canDelegate: true,
};

const engChief: OrgBot = {
  id: "c94f93c3-fd48-40cf-b304-e636346f8f06",
  name: "研发运维智能体",
  section: ENGINEERING_DEPARTMENT,
  chiefOfStaff: true,
  canDelegate: true,
};

const org: OrgBot[] = [vp, investChief, intelSpecialist, marketScout, engChief];

describe("department-policy", () => {
  it("classifies VP, chief, and specialist roles accurately", () => {
    expect(classifyDepartmentRole(vp)).toBe("vp");
    expect(classifyDepartmentRole(investChief)).toBe("chief");
    expect(classifyDepartmentRole(engChief)).toBe("chief");
    expect(classifyDepartmentRole(intelSpecialist)).toBe("specialist");
    expect(classifyDepartmentRole(marketScout)).toBe("specialist");
  });

  it("allows VP to reach every active bot and every bot to reach VP", () => {
    const vpTargets = filterAllowedCollaborators(vp.id, org);
    expect(vpTargets.map((c) => c.id)).toEqual([
      investChief.id,
      intelSpecialist.id,
      marketScout.id,
      engChief.id,
    ]);
    for (const bot of [investChief, intelSpecialist, marketScout, engChief]) {
      const targets = filterAllowedCollaborators(bot.id, org);
      expect(targets.some((c) => c.id === vp.id && c.role === "vp")).toBe(true);
    }
  });

  it("lets Investment Chief talk to own specialists, Engineering Chief, and VP", () => {
    const targets = filterAllowedCollaborators(investChief.id, org);
    expect(targets.map((c) => c.id)).toEqual([
      vp.id,
      intelSpecialist.id,
      marketScout.id,
      engChief.id,
    ]);
  });

  it("blocks Investment specialists from crossing directly to Engineering via through-own-chief", () => {
    for (const specialist of [intelSpecialist, marketScout]) {
      expect(departmentWall(specialist, engChief, "chiefs", org)).toBe("through-own-chief");
      const targets = filterAllowedCollaborators(specialist.id, org);
      const ids = targets.map((c) => c.id);
      expect(ids).toContain(vp.id);
      expect(ids).toContain(investChief.id);
      expect(ids).not.toContain(engChief.id);
      expect(ids).not.toContain(specialist.id);
    }
    expect(filterAllowedCollaborators(intelSpecialist.id, org).map((c) => c.id)).toContain(marketScout.id);
    expect(filterAllowedCollaborators(marketScout.id, org).map((c) => c.id)).toContain(intelSpecialist.id);
  });

  it("respects canDelegate, hidden, missing caller, open, and closed reach rules", () => {
    const withFlags: OrgBot[] = [
      ...org,
      { id: "paused", name: "暂停专员", section: INVESTMENT_DEPARTMENT, canDelegate: false },
      { id: "archived", name: "归档专员", section: INVESTMENT_DEPARTMENT, hidden: true, canDelegate: true },
    ];
    const investIds = filterAllowedCollaborators(investChief.id, withFlags).map((c) => c.id);
    expect(investIds).not.toContain("paused");
    expect(investIds).not.toContain("archived");
    expect(filterAllowedCollaborators("missing", withFlags)).toEqual([]);
    expect(filterAllowedCollaborators("archived", withFlags)).toEqual([]);

    expect(filterAllowedCollaborators(marketScout.id, org, "open").map((c) => c.id)).toContain(engChief.id);
    expect(filterAllowedCollaborators(investChief.id, org, "closed").map((c) => c.id)).not.toContain(engChief.id);
    expect(filterAllowedCollaborators(vp.id, org, "closed").map((c) => c.id)).toContain(engChief.id);
    expect(filterAllowedCollaborators(vp.id, org, "closed").map((c) => c.id)).toContain(investChief.id);
  });

  it("restricts investment portfolio mutations strictly to the Investment Chief", () => {
    expect(canMutateInvestmentPortfolio(investChief)).toBe(true);
    for (const section of ["Investment", "Investment Department", " 投资部 "]) {
      expect(canMutateInvestmentPortfolio({ ...investChief, section })).toBe(true);
      expect(canMutateInvestmentPortfolio({ ...investChief, section, id: "en-chief" })).toBe(false);
    }
    for (const patch of [{ hidden: true }, { movedTo: {} }, { home: {} }, { reportsTo: "member" },
      { chiefOfStaff: false }, { section: ENGINEERING_DEPARTMENT }, { id: "4cdd601e" }, { id: vp.id }]) {
      expect(canMutateInvestmentPortfolio({ ...investChief, ...patch })).toBe(false);
    }

    expect(canMutateInvestmentPortfolio(vp)).toBe(false);
    expect(canMutateInvestmentPortfolio(engChief)).toBe(false);
    expect(canMutateInvestmentPortfolio(intelSpecialist)).toBe(false);
    expect(canMutateInvestmentPortfolio(marketScout)).toBe(false);
    expect(canMutateInvestmentPortfolio({ id: "no-sec", chiefOfStaff: true })).toBe(false);
  });

  it("binds three chiefs independently, ignoring display names and rejecting stale or ambiguous records", () => {
    const renamed = org.map((b, i) => ({ ...b, name: "role " + i })).reverse();
    expect(repairTeam(renamed)).toEqual({ chief: vp.id, engineer: engChief.id });
    expect(boundRole(renamed, "investChief")?.id).toBe(investChief.id);
    expect(boundRole(renamed, "intelSpecialist")?.id).toBe(intelSpecialist.id);
    expect(boundRole(renamed, "marketScout")?.id).toBe(marketScout.id);
    expect(boundRole([...org, investChief], "investChief")).toBeUndefined();
    const duplicate = { ...investChief, id: "unbound", name: " 投资负责人 " };
    expect(boundRole([...org, duplicate], "investChief")).toBeUndefined();
    expect(boundRole([...org, { ...duplicate, hidden: true }], "investChief")).toBe(investChief);
    expect(repairTeam(org.map(b => ({ ...b, name: "same" })))).toEqual({ chief: undefined, engineer: undefined });
    for (const patch of [{ managedSections: [INVESTMENT_DEPARTMENT] }, { hidden: true }, { home: {} },
      { movedTo: {} }, { createdBy: "member" }, { id: "1087aacb" }, { chiefOfStaff: false }]) {
      const roster: RoleBot[] = org.map(b => b === vp ? { ...b, ...patch } : b);
      expect(repairTeam(roster).chief).toBeUndefined();
    }
    expect(repairTeam(org.map(b => b === engChief ? { ...b, section: INVESTMENT_DEPARTMENT } : b)).engineer).toBeUndefined();
    expect(repairTeam([engChief, { ...vp, id: "lookalike" }]).chief).toBeUndefined();
  });
  it("rechecks the saved assignment and configuration health on each write", () => {
    let agent = investChief.id, problem: string | undefined;
    const host = { investmentLead: () => investChief.id, defaults: () => ({ agent }), settingsError: () => problem };
    expect(authorizedLead(host, agent)).toBe(true);
    agent = engChief.id;
    expect(authorizedLead(host, investChief.id)).toBe(false);
    agent = investChief.id;
    problem = "unreadable";
    expect(authorizedLead(host, agent)).toBe(false);
  });
});
