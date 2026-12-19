import type { ModelSelection } from "./wire.ts";

export const CLI_ENGINES = ["codex", "agy", "grokBuild"] as const;
export const CLI_DIFFICULTIES = ["normal", "medium", "complex"] as const;
export const CLI_TASK_TYPES = ["quantitative_research", "python", "backend", "database", "operations", "frontend", "visual_design", "independent_review", "reproduction"] as const;
export type CliEngine = typeof CLI_ENGINES[number];
export type CliDifficulty = typeof CLI_DIFFICULTIES[number];
export type CliTaskType = typeof CLI_TASK_TYPES[number];
export type CliExecutionConfig = {
  engines: Record<CliEngine, Record<CliDifficulty, ModelSelection | null>>;
  defaultEngine?: CliEngine | null;
  escalation: boolean;
};

export function emptyCliExecutionConfig(): CliExecutionConfig {
  return {
    engines: { codex: { normal: null, medium: null, complex: null }, agy: { normal: null, medium: null, complex: null }, grokBuild: { normal: null, medium: null, complex: null } },
    defaultEngine: null, escalation: false,
  };
}

/** Preserve execution tiers. Old per-provider defaults never imply a global choice. */
export function normalizeCliExecutionConfig(saved?: CliExecutionConfig): CliExecutionConfig {
  const defaults = emptyCliExecutionConfig();
  return saved ? { defaultEngine: saved.defaultEngine ?? null, escalation: saved.escalation, engines: { ...defaults.engines, ...saved.engines } } : defaults;
}

export function cliEngineForDriver(driver: string): CliEngine | undefined {
  return driver === "codex" ? "codex" : driver === "antigravityAgent" ? "agy" : (driver === "grokBuild" || driver === "grokAgent") ? "grokBuild" : undefined;
}

/** A saved execution account cannot answer a new GPT or Grok conversation. */
export function executionOnly(driver: string): boolean {
  const engine = cliEngineForDriver(driver);
  return engine === "codex" || engine === "grokBuild";
}
