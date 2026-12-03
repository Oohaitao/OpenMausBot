/** The reviewed local reads of the built-in agents MCP. Names, prefixes or third-party annotations alone must never grant
 * read access; session recall keeps its own-bot scope. */
export const READ_ONLY_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "list_bots",
  "list_team_setup",
  "list_models",
  "list_shared_computers",
  "list_rooms",
  "list_threads",
  "assignment_status",
  "session_search",
  "tool_result_read",
  "trigger_info",
  "list_waits",
  "skills_list",
  "list_unread_notifications",
  "usage_limits",
  "what_changed",
  "board_list",
  "quant_market_read",
  "quant_factor_read",
  "quant_news_signals_read",
]);

export const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const);

export function isReadOnlyAgentTool(name: string): boolean {
  return READ_ONLY_AGENT_TOOL_NAMES.has(name);
}

export function agentToolAnnotations(name: string): typeof READ_ONLY_ANNOTATIONS | undefined {
  return isReadOnlyAgentTool(name) ? READ_ONLY_ANNOTATIONS : undefined;
}

// Owner opt-in for the personal quant workspace. The workbench is mixed-use;
// only roles that the existing server route cannot use for writes may grant
// its entire name. Chief, research and reflection keep normal write approvals.
const QUANT_READ_TOOLS = new Set(["quant_market_read", "quant_factor_read", "quant_news_signals_read", "tool_result_read"]);
const QUANT_READ_ONLY_ROLES = new Set(["analysis", "decision", "news", "approval"]);

export function antigravityQuantPermissionTitle(title: unknown): string | undefined {
  if (typeof title !== "string") return undefined;
  const match = /^(?:Run )?mcp_agents_(quant_market_read|quant_factor_read|quant_news_signals_read|quant_workbench|tool_result_read)$/.exec(title);
  return match ? "mcp__agents__" + match[1] : undefined;
}

export function quantReadGrant(tool: string, role: string | undefined, chief: boolean): boolean {
  if (!role && !chief) return false;
  const prefix = "mcp__agents__";
  if (!tool.startsWith(prefix)) return false;
  const name = tool.slice(prefix.length);
  return QUANT_READ_TOOLS.has(name) ||
    (name === "quant_workbench" && !chief && !!role && QUANT_READ_ONLY_ROLES.has(role));
}
