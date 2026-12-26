import { describe, expect, it } from "vitest";

import { departmentWall, type ReachBot } from "../../shared/department-reach.ts";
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
    expect(canMutateInvestmentPortfolio({ id: "en-chief", section: "Investment", chiefOfStaff: true })).toBe(true);
    expect(canMutateInvestmentPortfolio({ id: "en-dept", section: "Investment Department", chiefOfStaff: true })).toBe(true);

    expect(canMutateInvestmentPortfolio(vp)).toBe(false);
    expect(canMutateInvestmentPortfolio(engChief)).toBe(false);
    expect(canMutateInvestmentPortfolio(intelSpecialist)).toBe(false);
    expect(canMutateInvestmentPortfolio(marketScout)).toBe(false);
    expect(canMutateInvestmentPortfolio({ id: "no-sec", chiefOfStaff: true })).toBe(false);
  });
});
