import { describe, expect, it } from "vitest";
import { agentToolAnnotations, isReadOnlyAgentTool, READ_ONLY_AGENT_TOOL_NAMES, antigravityQuantPermissionTitle, quantReadGrant } from "./agent-tool-policy.ts";

describe("built-in agent tool read policy", () => {
  it("includes only the reviewed local reads", () => {
    expect([...READ_ONLY_AGENT_TOOL_NAMES]).toEqual([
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
    for (const name of READ_ONLY_AGENT_TOOL_NAMES) {
      expect(isReadOnlyAgentTool(name)).toBe(true);
      expect(agentToolAnnotations(name)).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it.each([
    "shared_computer", "ask_bot", "delegate_bot", "check_delegation", "wait_delegation", "start_thread", "close_thread", "rename_thread", "set_main_thread", "chat_folders", "post_to_room",
    // These post into the chat: never read-only.
    "attach_file", "show_widget", "update_widget", "show_html", "update_html",
    "create_bot", "request_credential", "request_sign_in", "memory_update", "trigger", "delete_trigger", "create_trigger",
    "manage_trigger", "memory_log", "manage_room", "create_room", "wait_until", "cancel_wait", "propose_profile", "skill_manage",
    // Read through their action tools, never as read-only names of their own.
    "list_triggers", "list_trigger_events", "session_read",
    "propose_team_setup", "propose_bot_deletion",
    "list_secrets", "read_credentials", "list_bots_and_delete", "unknown", "",
    "mcp__agents__list_bots", "agents.list_bots", "LIST_BOTS", " list_bots",
  ])("does not infer read access for %s", (name) => {
    expect(isReadOnlyAgentTool(name)).toBe(false);
    expect(agentToolAnnotations(name)).toBeUndefined();
  });
});

describe("owner-enabled quant read permission", () => {
  it("normalizes the exact Antigravity permission titles", () => {
    for (const name of ["quant_market_read", "quant_factor_read", "quant_news_signals_read", "quant_workbench", "tool_result_read"]) {
      expect(antigravityQuantPermissionTitle("Run mcp_agents_" + name)).toBe("mcp__agents__" + name);
    }
    for (const title of ["Run mcp_agents_quant_memory", "Run mcp_agents_quant_workbench_extra", "shell", "Run mcp_other_quant_market_read"]) {
      expect(antigravityQuantPermissionTitle(title)).toBeUndefined();
    }
  });
  it("allows only read-only roles on the mixed workbench", () => {
    for (const role of ["analysis", "decision", "news", "approval"]) {
      expect(quantReadGrant("mcp__agents__quant_workbench", role, false)).toBe(true);
      expect(quantReadGrant("mcp__agents__quant_workbench", role, true)).toBe(false);
    }
    for (const role of ["research", "reflection", undefined]) {
      expect(quantReadGrant("mcp__agents__quant_workbench", role, false)).toBe(false);
    }
    expect(quantReadGrant("mcp__agents__quant_market_read", "research", false)).toBe(true);
    expect(quantReadGrant("mcp__agents__quant_market_read", undefined, true)).toBe(true);
    expect(quantReadGrant("mcp__agents__quant_market_read", undefined, false)).toBe(false);
    expect(quantReadGrant("mcp__agents__quant_memory", "analysis", false)).toBe(false);
    expect(quantReadGrant("mcp__other__quant_market_read", "analysis", false)).toBe(false);
    expect(quantReadGrant("shell", "analysis", false)).toBe(false);
  });
});
