import type { Plugin } from "vite";

export function mergeLocaleWithFallback(
  sourceEn: Record<string, string>,
  targetPack: Record<string, string>,
): Record<string, string>;

export function extractServerEnglishComparison(
  sourceEn: Record<string, string>,
): Record<string, string>;

export function clientLocalePlugin(options?: { mergePacks?: string[] }): Plugin;
