import type { ModelSelection } from "./wire.ts";

export const CLI_ENGINES = ["codex", "agy", "grokBuild"] as const;
export const CLI_DIFFICULTIES = ["normal", "medium", "complex"] as const;
export const CLI_TASK_TYPES = ["quantitative_research", "python", "backend", "database", "operations", "frontend", "visual_design", "independent_review", "reproduction"] as const;
export type CliEngine = typeof CLI_ENGINES[number];
export type CliDifficulty = typeof CLI_DIFFICULTIES[number];
export type CliTaskType = typeof CLI_TASK_TYPES[number];
export type CliExecutionConfig = {
  engines: Record<CliEngine, Record<CliDifficulty, ModelSelection | null>>;
  grokDefault: CliEngine;
  otherDefault?: CliEngine | null;
  grokTasks: Partial<Record<CliTaskType, CliEngine>>;
  fallback: boolean;
  escalation: boolean;
};

export function emptyCliExecutionConfig(): CliExecutionConfig {
  return {
    engines: { codex: { normal: null, medium: null, complex: null }, agy: { normal: null, medium: null, complex: null }, grokBuild: { normal: null, medium: null, complex: null } },
    grokDefault: "agy",
    grokTasks: { quantitative_research: "codex", python: "codex", backend: "codex", database: "codex", operations: "codex",
      frontend: "agy", visual_design: "agy", independent_review: "agy", reproduction: "agy" },
    fallback: true, escalation: true,
  };
}

/** Preserve old saved settings and supply the newly introduced engine. */
export function normalizeCliExecutionConfig(saved?: CliExecutionConfig): CliExecutionConfig {
  const defaults = emptyCliExecutionConfig();
  return saved ? { ...saved, engines: { ...defaults.engines, ...saved.engines } } : defaults;
}

export function cliEngineForDriver(driver: string): CliEngine | undefined {
  return driver === "codex" ? "codex" : driver === "antigravityAgent" ? "agy" : (driver === "grokBuild" || driver === "grokAgent") ? "grokBuild" : undefined;
}
