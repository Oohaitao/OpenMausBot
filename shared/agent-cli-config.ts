import type { ModelSelection } from "./wire.ts";

// A single execution directory for configuration, task routing, repair and the settings menu.
export const CLI_PLATFORMS = {
  codex: { label: "Codex CLI", drivers: ["codex"], executionOnly: true, requireNativeProbe: false },
  agy: { label: "Antigravity CLI", drivers: ["antigravityAgent"], executionOnly: false, requireNativeProbe: true },
  grokBuild: { label: "Grok Build", drivers: ["grokBuild", "grokAgent"], executionOnly: true, requireNativeProbe: false },
};
export type CliEngine = keyof typeof CLI_PLATFORMS;
export const CLI_ENGINES = Object.keys(CLI_PLATFORMS) as CliEngine[];
export function isCliEngine(value: unknown): value is CliEngine {
  return CLI_ENGINES.some(engine => engine === value);
}
export const CLI_DIFFICULTIES = ["normal", "medium", "complex"] as const;
export const CLI_TASK_TYPES = ["quantitative_research", "python", "backend", "database", "operations", "frontend", "visual_design", "independent_review", "reproduction"] as const;
export type CliDifficulty = typeof CLI_DIFFICULTIES[number];
export type CliTaskType = typeof CLI_TASK_TYPES[number];
export type CliExecutionConfig = {
  engines: Record<CliEngine, Record<CliDifficulty, ModelSelection | null>>;
  defaultEngine?: CliEngine | null;
  escalation: boolean;
};

export function emptyCliExecutionConfig(): CliExecutionConfig {
  return {
    engines: Object.fromEntries(CLI_ENGINES.map(engine => [engine,
      Object.fromEntries(CLI_DIFFICULTIES.map(level => [level, null]))])) as CliExecutionConfig["engines"],
    defaultEngine: null, escalation: false,
  };
}

/** Preserve execution tiers. Old per-provider defaults never imply a global choice. */
export function normalizeCliExecutionConfig(saved?: CliExecutionConfig): CliExecutionConfig {
  const defaults = emptyCliExecutionConfig();
  return saved ? { defaultEngine: saved.defaultEngine ?? null, escalation: saved.escalation, engines: { ...defaults.engines, ...saved.engines } } : defaults;
}

export function cliEngineForDriver(driver: string): CliEngine | undefined {
  return CLI_ENGINES.find(engine => CLI_PLATFORMS[engine].drivers.includes(driver));
}

/** A saved execution account cannot answer a new GPT or Grok conversation. */
export function executionOnly(driver: string): boolean {
  const engine = cliEngineForDriver(driver);
  return !!engine && CLI_PLATFORMS[engine].executionOnly;
}
