import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractServerEnglishComparison, mergeLocaleWithFallback } from "./client-locale-plugin.mjs";

const LOCALES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "locales");
const en = JSON.parse(readFileSync(join(LOCALES_DIR, "en.json"), "utf8"));
const zh = JSON.parse(readFileSync(join(LOCALES_DIR, "zh.json"), "utf8"));

describe("client-locale-plugin", () => {
  it("merges all missing English fallback keys into zh without dropping translations or adding unknown keys", () => {
    const merged = mergeLocaleWithFallback(en, { ...zh, "extra.unknown": "nope" });
    expect(Object.keys(merged).length).toBe(Object.keys(en).length);
    expect(Object.hasOwn(merged, "extra.unknown")).toBe(false);
    for (const [key, value] of Object.entries(zh)) {
      if (Object.hasOwn(en, key)) {
        expect(merged[key]).toBe(value);
      }
    }
    const missing = Object.keys(en).filter((key) => !Object.hasOwn(zh, key));
    expect(missing.length).toBeGreaterThan(0);
    for (const key of missing) {
      expect(merged[key]).toBe(en[key]);
    }
  });

  it("extracts only the minimal English reference subset for server-text comparisons", () => {
    const subset = extractServerEnglishComparison(en);
    const keys = Object.keys(subset);
    expect(keys.length).toBeGreaterThan(100);
    expect(keys.length).toBeLessThan(400);
    expect(subset["engines.defaultName.claudeApi"]).toBe(en["engines.defaultName.claudeApi"]);
    expect(subset["engines.defaultName.chatgpt"]).toBe(en["engines.defaultName.chatgpt"]);
    expect(subset["engines.defaultName.openaiCompat"]).toBe(en["engines.defaultName.openaiCompat"]);
    for (const key of keys) {
      expect(
        key.startsWith("routines.server.") ||
        key.startsWith("chat.notice.") ||
        key.startsWith("engines.defaultName."),
      ).toBe(true);
    }
  });
});
