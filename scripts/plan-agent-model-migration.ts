// Read-only inspection. Apply confirmed default choices through the existing Agent update API,
// never overwrite a running server's bots.json. Role-only binding migration can be applied during deployment.
import { resolve, join } from "node:path";
import { readFileSync } from "node:fs";
import type { ModelSelection } from "../shared/wire.ts";
import { sameModelSelection } from "../shared/thread-model.ts";

const path = process.argv[2];
if (!path) { console.error("Usage: node --experimental-strip-types scripts/plan-agent-model-migration.ts <data-dir>"); process.exit(2); }
const dataDir = resolve(path);
process.env.OMB_DATA_DIR = dataDir;
const { readProfessionalBindings, roleBudgetBindings } = await import("../server/professional-task.ts");
const { readStartupModelCacheEntry } = await import("../server/startup-model-catalog.ts");
const bots = JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8")) as Array<{ id: string; name: string; modelSelection: ModelSelection; newThreadModel?: ModelSelection }>;
const stored = readProfessionalBindings(dataDir);
const clean = roleBudgetBindings(stored);
const availableInCache = (selection: ModelSelection): boolean | null => {
  const entry = readStartupModelCacheEntry(selection.instanceId);
  if (!entry?.checkedAt) return null;
  const model = entry.catalog.options.find(option => option.id === selection.model);
  return Boolean(model && !model.orgBlocked && !model.needsCliUpdate &&
    (selection.variant === undefined || model.variants?.some(variant => variant.id === selection.variant)) &&
    (selection.effort === undefined || !model.effortLevels || model.effortLevels.includes(selection.effort)));
};
const candidates = bots.flatMap(bot => {
  if (!stored[bot.id]) return [];
  const current = bot.modelSelection;
  const preferred = bot.newThreadModel;
  const changed = preferred && !sameModelSelection(current, preferred);
  return [{ id: bot.id, name: bot.name, current, currentInCachedCatalog: availableInCache(current),
    ...(changed ? { proposed: preferred, proposedInCachedCatalog: availableInCache(preferred), action: "confirm_preferred_then_update_default" } :
      { action: availableInCache(current) === false ? "choose_available_model" : "keep_default" }) }];
});
console.log(JSON.stringify({ mode: "read_only", catalogEvidence: "cached_not_live", candidates,
  roleBindings: Object.keys(clean).length, legacyBindingsToClean: Object.keys(stored).filter(id => JSON.stringify(stored[id]) !== JSON.stringify(clean[id])).length }, null, 2));
