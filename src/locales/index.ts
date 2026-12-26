import { selfContainedPacks } from "virtual:openmausbot-locale-meta";
import type enCatalog from "./en.json";

export type LocaleKey = keyof typeof enCatalog;
export type LocalePack = Partial<Record<LocaleKey, string>>;

const packLoaders = {
  en: () => import("./en.json"),
  de: () => import("./de.json"),
  es: () => import("./es.json"),
  fr: () => import("./fr.json"),
  hi: () => import("./hi.json"),
  id: () => import("./id.json"),
  ja: () => import("./ja.json"),
  "pt-br": () => import("./pt-br.json"),
  zh: () => import("./zh.json"),
  "zh-tw": () => import("./zh-tw.json"),
  uk: () => import("./uk.json"),
  vi: () => import("./vi.json"),
  tr: () => import("./tr.json"),
  pl: () => import("./pl.json"),
  ru: () => import("./ru.json"),
  it: () => import("./it.json"),
  ko: () => import("./ko.json"),
  th: () => import("./th.json"),
  fa: () => import("./fa.json"),
} satisfies Record<string, () => Promise<{ default: LocalePack }>>;

export type PackName = keyof typeof packLoaders;

/** Every language tag the app answers to, and the pack it shows. */
export const localePacks: Readonly<Record<string, PackName>> = {
  en: "en",
  de: "de",
  es: "es",
  fr: "fr",
  hi: "hi",
  id: "id",
  ja: "ja",
  pt: "pt-br",
  "pt-br": "pt-br",
  zh: "zh",
  "zh-hant": "zh-tw",
  "zh-hk": "zh-tw",
  "zh-mo": "zh-tw",
  "zh-tw": "zh-tw",
  uk: "uk",
  vi: "vi",
  tr: "tr",
  pl: "pl",
  ru: "ru",
  it: "it",
  ko: "ko",
  th: "th",
  fa: "fa",
};

/** The packs this page has loaded, under every tag that shows them.
 * In Vitest, `src/testing/all-locales.ts` populates lazy getters for every tag including `en`. */
export const locales: Record<string, LocalePack> = {};

/** Live proxy over `locales.en` so tests that import `{ en }` stay compatible without bundling `en.json` eagerly. */
export const en: Record<LocaleKey, string> = new Proxy({} as Record<LocaleKey, string>, {
  get(_target, prop) {
    const base = locales.en;
    return base && typeof prop === "string" ? base[prop as LocaleKey] : undefined;
  },
  has(_target, prop) {
    const base = locales.en;
    return Boolean(base && prop in base);
  },
  ownKeys() {
    return Reflect.ownKeys(locales.en ?? {});
  },
  getOwnPropertyDescriptor(_target, prop) {
    const base = locales.en;
    if (!base) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(base, prop);
    return descriptor ? { ...descriptor, configurable: true } : undefined;
  },
});

const completePacks = new Set<string>(selfContainedPacks);

/** True when a pack already contains merged English fallback keys at build time. */
export function isSelfContainedPack(tagOrName: string): boolean {
  const name = localePacks[tagOrName] ?? tagOrName;
  return completePacks.has(name);
}

export async function loadLocalePack(tag: string): Promise<LocalePack | undefined> {
  const name = localePacks[tag];
  if (!name) return undefined;
  const loaded = locales[tag];
  if (loaded) {
    if (name !== "en" && !isSelfContainedPack(name) && !locales.en) {
      locales.en = (await packLoaders.en()).default;
    }
    return loaded;
  }
  if (name === "en") {
    const pack: LocalePack = (await packLoaders.en()).default;
    locales.en = pack;
    return pack;
  }
  const needEnglishFallback = !isSelfContainedPack(name) && !locales.en;
  const [packModule, enModule] = await Promise.all([
    packLoaders[name](),
    needEnglishFallback ? packLoaders.en() : Promise.resolve(undefined),
  ]);
  if (enModule) locales.en = enModule.default;
  const pack: LocalePack = packModule.default;
  for (const [alias, shown] of Object.entries(localePacks)) if (shown === name) locales[alias] ??= pack;
  return pack;
}

export const localeChoices: ReadonlyArray<{ code: string; label: string }> = [
  { code: "en", label: "English" },
  { code: "de", label: "Deutsch" },
  { code: "es", label: "Español" },
  { code: "fr", label: "Français" },
  { code: "hi", label: "हिन्दी" },
  { code: "id", label: "Bahasa Indonesia" },
  { code: "ja", label: "日本語" },
  { code: "pt-br", label: "Português (Brasil)" },
  { code: "zh", label: "简体中文" },
  { code: "zh-tw", label: "繁體中文（台灣）" },
  { code: "uk", label: "Українська" },
  { code: "vi", label: "Tiếng Việt" },
  { code: "tr", label: "Türkçe" },
  { code: "pl", label: "Polski" },
  { code: "ru", label: "Русский" },
  { code: "it", label: "Italiano" },
  { code: "ko", label: "한국어" },
  { code: "th", label: "ไทย" },
  { code: "fa", label: "فارسی" },
];
