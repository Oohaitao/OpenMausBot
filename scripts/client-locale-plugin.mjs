// Build-time locale optimizations for the browser client:
// 1. Merges missing English fallback keys into `src/locales/zh.json` during Vite builds/dev
//    so Simplified Chinese loads a single self-contained pack instead of fetching both `en` and `zh`.
// 2. Exposes `virtual:openmausbot-locale-en-compare` containing only the small subset of English
//    reference strings used for server-line equality checks (`routines.server.*`, `chat.notice.*`,
//    and `engines.defaultName.*`), avoiding a static import of the full 1 MB `en.json`.
// 3. Keeps raw JSON files on disk untouched so Vitest locale validation tests stay authoritative.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOCALES_DIR = fileURLToPath(new URL("../src/locales/", import.meta.url));
const EN_PATH = path.join(LOCALES_DIR, "en.json");
const VIRTUAL_EN_COMPARE_ID = "virtual:openmausbot-locale-en-compare";
const RESOLVED_EN_COMPARE_ID = "\0" + VIRTUAL_EN_COMPARE_ID;
const VIRTUAL_META_ID = "virtual:openmausbot-locale-meta";
const RESOLVED_META_ID = "\0" + VIRTUAL_META_ID;

const EN_COMPARE_PREFIXES = ["routines.server.", "chat.notice."];
const EN_COMPARE_EXACT = new Set([
  "engines.defaultName.claudeApi",
  "engines.defaultName.chatgpt",
  "engines.defaultName.openaiCompat",
]);

/** Merge missing keys from English into a target locale pack, dropping unknown keys. */
export function mergeLocaleWithFallback(sourceEn, targetPack) {
  const merged = { ...sourceEn };
  for (const [key, value] of Object.entries(targetPack)) {
    if (Object.hasOwn(sourceEn, key) && typeof value === "string" && value.trim().length > 0) {
      merged[key] = value;
    }
  }
  return merged;
}

/** Extract the minimal English reference subset needed for server-text equality comparisons. */
export function extractServerEnglishComparison(sourceEn) {
  const out = {};
  for (const [key, value] of Object.entries(sourceEn)) {
    if (EN_COMPARE_EXACT.has(key) || EN_COMPARE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      out[key] = value;
    }
  }
  return out;
}

export function clientLocalePlugin({ mergePacks = ["zh"] } = {}) {
  const isVitest = Boolean(process.env.VITEST);
  const activeMergePacks = isVitest ? [] : mergePacks;
  const mergeFileRes = activeMergePacks.map((name) => new RegExp(`[\\\\/]src[\\\\/]locales[\\\\/]${name}\\.json$`));

  let cachedEn = null;
  const readEn = () => {
    if (!cachedEn) cachedEn = JSON.parse(readFileSync(EN_PATH, "utf8"));
    return cachedEn;
  };

  return {
    name: "client-locale",
    buildStart() {
      cachedEn = null;
    },
    resolveId(id) {
      if (id === VIRTUAL_EN_COMPARE_ID) return RESOLVED_EN_COMPARE_ID;
      if (id === VIRTUAL_META_ID) return RESOLVED_META_ID;
      return null;
    },
    load(id) {
      if (id === RESOLVED_EN_COMPARE_ID) {
        const subset = extractServerEnglishComparison(readEn());
        return `export const enCompare = ${JSON.stringify(subset)};\n`;
      }
      if (id === RESOLVED_META_ID) {
        return `export const selfContainedPacks = ${JSON.stringify(activeMergePacks)};\n`;
      }
      const cleanId = id.split("?")[0];
      if (mergeFileRes.some((re) => re.test(cleanId))) {
        const target = JSON.parse(readFileSync(cleanId, "utf8"));
        return JSON.stringify(mergeLocaleWithFallback(readEn(), target));
      }
      return null;
    },
  };
}
