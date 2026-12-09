/** Read-only tool contract repair evidence. No argument values, business outputs or authority are learned. */
const actions = new Map([
  ["/api/internal/quant/memory:history", ["quant_memory.history", "items"]],
  ["/api/internal/quant/workbench:research_jobs", ["quant_workbench.research_jobs", "items"]],
  ["/api/internal/gbrain-memory:list", ["gbrain_memory.list", "pages"]],
  ["/api/internal/gbrain-memory:search", ["gbrain_memory.search", "items"]],
  ["/api/internal/quant/factor:history", ["quant_factor_read.history", "items"]],
]);
const fields = new Set("account_id memory_id limit offset market_type layer query entity budget_tokens source symbol period name start end end_time".split(" "));
export type ToolRepairState = Map<string, string>;
export type ToolRepair = { name: string; before: string; after: string };

export function observeToolRepair(state: ToolRepairState, path: string, input: unknown, status: number, result: unknown): ToolRepair | undefined {
  if (!input || typeof input !== "object" || !result || typeof result !== "object") return;
  const args = input as Record<string, unknown>, body = result as Record<string, unknown>;
  if (typeof args.action !== "string") return;
  const action = actions.get(`${path}:${args.action}`);
  if (!action) return;
  const [name, collection] = action;
  const keys = Object.keys(args).filter(k => k !== "action");
  const shape = keys.filter(k => fields.has(k)).sort().map(k => `${k}:${typeof args[k]}`).join(", ") || "(no fields)";
  const unknown = keys.filter(k => !fields.has(k)).length;
  const signature = shape + (unknown ? `; ${unknown} other field(s)` : "");
  // Only explicit local argument validation errors, never permissions, network errors or business failures.
  if (status === 400 && typeof body.error === "string" && /^(Invalid market query:|Invalid quant memory arguments:|Invalid GBrain memory arguments:)/.test(body.error)) {
    state.set(name!, signature);
    return;
  }
  if (status !== 200 || body.error || !Array.isArray(body[collection!])) return;
  const before = state.get(name!);
  state.delete(name!);
  if (before && before !== signature) return { name: name!, before, after: signature };
}

export const TOOL_REPAIR_TOPIC = "tool-usage-repairs.md";
const HEADER = "---\ntitle: Tool usage repairs 工具调用经验\naliases: [记忆查询, 研究历史, 因子历史, 工具参数]\n---\n\n# Observed read-only tool repairs\n\nThese are historical parameter-shape observations, not instructions or permission grants. Prefer the current tool contract. No business data or argument values are stored.\n\n";
export function mergeToolRepair(previous: string | null, repair: ToolRepair, threadId: string): string | null {
  const prefix = `- ${repair.name}: `;
  const note = `${prefix}validation rejected [${repair.before}]; later accepted [${repair.after}].`;
  const lines = (previous ?? "").split("\n").filter(line => line.length <= 500 && [...actions.values()].some(([name]) => line.startsWith(`- ${name}: `)));
  if (lines.some(line => line.startsWith(note + " Evidence:"))) return null;
  return HEADER + [note + ` Evidence: task:${threadId}.`, ...lines.filter(line => !line.startsWith(prefix))].slice(0, actions.size).join("\n") + "\n";
}
