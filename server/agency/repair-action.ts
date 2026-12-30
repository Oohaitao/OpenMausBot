import { z } from "zod";
import { sources } from "../../shared/agency.ts";
import { componentChecks } from "../../shared/telegram.ts";

// Parsing a saved model response must not initialize the repair runtime.
export const repairServices = [
  "gbrain", "openmausbot.service", "openmausbot-quant-api.service", "openmausbot-quant-worker@market.service",
  "openmausbot-quant-worker@news.service", "openmausbot-quant-worker@factor.service", "openmausbot-quant-worker@signal.service",
] as const;

const line=z.string().trim().min(1).max(350);
export const repairAction=z.object({
  kind:z.literal("repair"), problem:line, impact:line, scope:line, interruption:line, refs:z.array(line).min(1),
  service:z.enum(repairServices), check:z.object({source:z.enum(["capital","catalog",...sources,...componentChecks]),product:line.optional(),field:line.optional()}),
});
