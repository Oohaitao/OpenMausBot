import type { DepartmentReach } from "../../shared/departments.ts";
import type { ReachBot } from "../../shared/department-reach.ts";
import type { Host } from "./host.ts";
import type { InvestmentHooks } from "./runner.ts";
import {
  INVESTMENT_DEPARTMENT,
  canMutateInvestmentPortfolio,
  filterAllowedCollaborators,
} from "./department-policy.ts";
import {
  LIGHTWEIGHT_SCOUT_MODELS,
  buildMarketScoutPrompt,
  evaluateMonitorGuardrail,
  parseMarketScoutDecision,
  shouldSkipIdleScan,
  validateScoutModel,
} from "./market-scout.ts";

const INVESTMENT_SECTIONS = new Set([
  INVESTMENT_DEPARTMENT.toLowerCase(),
  "investment",
  "investment department",
]);

export function isInvestmentDepartmentBot(
  bot: Pick<ReachBot, "id" | "section" | "chiefOfStaff"> | undefined,
): boolean {
  if (!bot) return false;
  if (canMutateInvestmentPortfolio(bot)) return true;
  const sec = bot.section?.trim().toLowerCase() ?? "";
  return INVESTMENT_SECTIONS.has(sec);
}

export function createInvestmentHooks(deps: {
  bot: (id: string) => ReachBot | undefined;
  departmentReach?: DepartmentReach;
  host: Pick<Host, "models" | "infer" | "agents">;
  scoutBotId?: string;
}): InvestmentHooks {
  const scoutBotId = deps.scoutBotId ?? "market-scout";
  return {
    departmentBot: (id) => deps.bot(id),
    departmentReach: deps.departmentReach ?? "chiefs",
    filterAllowedCollaborators,
    canMutateInvestmentPortfolio,
    shouldSkipIdleScan,
    evaluateMonitorGuardrail,
    async marketScout(evidence, infer) {
      const availableModels = deps.host.models();
      let pick: { instanceId: string; model: string } | undefined;
      for (const preferred of LIGHTWEIGHT_SCOUT_MODELS) {
        if (!validateScoutModel(preferred).allowed) continue;
        const hit = availableModels.find((m) => m.model.toLowerCase() === preferred.toLowerCase());
        if (hit && validateScoutModel(hit.model).allowed) {
          pick = { instanceId: hit.instanceId, model: hit.model };
          break;
        }
      }
      if (!pick) {
        return {
          verdict: "escalate",
          summaryEn: "No approved lightweight scout model is currently available; escalate to chief.",
          escalationReason: "no_lightweight_model_available",
          citedRefs: ["0.bars"],
          modelTier: "lightweight",
        };
      }
      const agents = deps.host.agents();
      const caller =
        agents.find((a) => a.id === scoutBotId)?.id ??
        agents.find((a) => {
          const b = deps.bot(a.id);
          return b && canMutateInvestmentPortfolio(b);
        })?.id;
      if (!caller) {
        return {
          verdict: "escalate",
          summaryEn: "No active investment scout identity available; escalate to chief.",
          escalationReason: "scout_identity_unavailable",
          citedRefs: ["0.bars"],
          modelTier: "lightweight",
        };
      }
      const { system, user } = buildMarketScoutPrompt(evidence);
      const receipt = "scout:" + Date.now();
      const response = await (infer ?? deps.host.infer.bind(deps.host))(
        caller,
        pick,
        {
          model: pick.model,
          actionStep: true,
          responseSchema: {},
          outputReserveTokens: 500,
          outputTokenParameter: "max_completion_tokens",
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        },
        { event: receipt, trigger: "scout", receipt },
      );
      if (response.error || !response.text?.trim()) {
        return {
          verdict: "escalate",
          summaryEn: "Market scout inference returned an error; escalate to chief.",
          escalationReason: response.error || "empty_scout_response",
          citedRefs: ["0.bars"],
          modelTier: "lightweight",
        };
      }
      return parseMarketScoutDecision(response.text);
    },
  };
}
