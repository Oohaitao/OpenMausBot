import type { ReactNode } from "react";
import { Palette, Moon, Sun, Sparkles } from "lucide-react";
import { intlLocale } from "@/lib/i18n";
import { QUANT_THEMES, useQuantTheme, type QuantTheme } from "./location";

export function qtr(en: string, zhHans: string, zhHant?: string): string {
  const locale = intlLocale().toLowerCase();
  if (locale.startsWith("zh-tw") || locale.startsWith("zh-hk") || locale.startsWith("zh-mo") || locale.includes("hant")) {
    return zhHant ?? zhHans;
  }
  if (locale.startsWith("zh")) return zhHans;
  return en;
}

const THEME_META: Record<QuantTheme, { en: string; zh: string; zhHant: string; swatch: string; descEn: string; descZh: string }> = {
  obsidian: {
    en: "Obsidian Dark",
    zh: "深海暗色",
    zhHant: "深海暗色",
    swatch: "#040d18",
    descEn: "Alpha-X deep obsidian-navy command palette",
    descZh: "Alpha-X 原型深海曜石蓝命令台背景",
  },
  daylight: {
    en: "Daylight Light",
    zh: "清透浅色",
    zhHant: "清透淺色",
    swatch: "#f3f7fc",
    descEn: "Clean high-contrast daylight workspace",
    descZh: "高对比度清透浅白工作台背景",
  },
  slate: {
    en: "Midnight Slate",
    zh: "极夜石墨",
    zhHant: "極夜石墨",
    swatch: "#11161f",
    descEn: "Neutral dark slate trading surface",
    descZh: "中性柔和极夜石墨暗色背景",
  },
};

export function quantThemeLabel(theme: QuantTheme): string {
  const meta = THEME_META[theme];
  return qtr(meta.en, meta.zh, meta.zhHant);
}

export function QuantThemeQuickButton({ compact = false }: { compact?: boolean }) {
  const { theme, cycleTheme } = useQuantTheme();
  const next = QUANT_THEMES[(QUANT_THEMES.indexOf(theme) + 1) % QUANT_THEMES.length];
  return (
    <button
      type="button"
      data-testid="quant-theme-toggle"
      onClick={cycleTheme}
      className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-accent-border/60 bg-raised px-3.5 py-2 text-sm font-medium text-ink shadow-sm transition hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-focus"
      title={qtr(
        `Switch quant module background to ${THEME_META[next].en}`,
        `点击一键切换量化模块背景为「${THEME_META[next].zh}」`,
        `點擊一鍵切換量化模組背景為「${THEME_META[next].zhHant}」`,
      )}
    >
      {theme === "daylight" ? <Sun size={15} className="text-warning" aria-hidden="true" /> : theme === "slate" ? <Sparkles size={15} className="text-accent-text" aria-hidden="true" /> : <Moon size={15} className="text-accent-text" aria-hidden="true" />}
      <span>{compact ? qtr("Switch Background", "一键换背景", "一鍵換背景") : qtr("One-Click Background Color", "一键切换量化模块背景色", "一鍵切換量化模組背景色")}</span>
      <span className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-0.5 text-xs text-ink-secondary">
        <span className="inline-block size-2.5 rounded-full border border-hairline" style={{ background: THEME_META[theme].swatch }} />
        {quantThemeLabel(theme)}
      </span>
    </button>
  );
}

export function QuantThemeAppearanceCard() {
  const { theme, setTheme, cycleTheme } = useQuantTheme();
  return (
    <section className="qx-card qx-card-glow p-4" aria-label={qtr("Module Background Theme", "量化模块背景主题", "量化模組背景主題")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 grid size-10 shrink-0 place-items-center rounded-xl border border-accent-border/50 bg-raised text-accent-text">
            <Palette size={18} aria-hidden="true" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-ink">{qtr("Quant Module Background Color", "量化交易模块背景色", "量化交易模組背景色")}</h3>
            <p className="mt-0.5 text-xs text-ink-secondary">
              {qtr(
                "One click switches the background, card surfaces, and contrast tokens across all 10 quant pages without affecting chat.",
                "一键切换全部 10 个量化交易页面的全局背景色与卡片配色，实时生效并自动记住，不影响主聊天窗口。",
                "一鍵切換全部 10 個量化交易頁面的全局背景色與卡片配色，即時生效並自動記住，不影響主聊天視窗。",
              )}
            </p>
          </div>
        </div>
        <button
          type="button"
          data-testid="quant-theme-cycle-card-btn"
          onClick={cycleTheme}
          className="qx-pill-active inline-flex min-h-10 items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-focus"
        >
          <Palette size={15} aria-hidden="true" />
          <span>{qtr("One-Click Switch Background", "一键切换背景色", "一鍵切換背景色")}</span>
        </button>
      </div>
      <div className="mt-3 grid gap-2.5 sm:grid-cols-3">
        {QUANT_THEMES.map((item) => {
          const meta = THEME_META[item];
          const active = theme === item;
          return (
            <button
              key={item}
              type="button"
              aria-pressed={active}
              data-testid={`quant-theme-preset-${item}`}
              onClick={() => setTheme(item)}
              className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 text-start transition focus-visible:outline-2 focus-visible:outline-focus ${
                active ? "border-accent bg-raised shadow-sm" : "border-hairline bg-card/70 hover:bg-raised/70"
              }`}
            >
              <span
                className="size-7 shrink-0 rounded-lg border border-hairline shadow-inner"
                style={{ background: meta.swatch }}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-ink">{qtr(meta.en, meta.zh, meta.zhHant)}</span>
                <span className="block truncate text-xs text-ink-secondary">{qtr(meta.descEn, meta.descZh)}</span>
              </span>
              {active && <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[11px] font-medium text-accent-text">{qtr("Active", "当前", "目前")}</span>}
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function QuantKpiTile({
  label,
  value,
  sub,
  tone = "cyan",
  bars,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: "cyan" | "mint" | "violet" | "amber" | "coral";
  bars?: number[];
}) {
  const toneColor: Record<string, string> = {
    cyan: "var(--qx-cyan)",
    mint: "var(--qx-mint)",
    violet: "var(--qx-violet)",
    amber: "var(--qx-amber)",
    coral: "var(--qx-coral)",
  };
  return (
    <div className="qx-kpi relative overflow-hidden" data-tone={tone}>
      <span className="block text-xs text-ink-secondary">{label}</span>
      <strong className="mt-1 block text-xl font-semibold tracking-tight text-ink tabular-nums">{value}</strong>
      {sub && <span className="mt-1 block text-xs text-ink-tertiary">{sub}</span>}
      {bars && bars.length > 0 && (
        <div className="pointer-events-none absolute right-3 bottom-2.5 flex h-7 items-end gap-0.5 opacity-60" aria-hidden="true">
          {bars.map((h, i) => (
            <span key={i} className="w-1 rounded-xs" style={{ height: `${Math.max(18, Math.min(100, h))}%`, background: toneColor[tone] }} />
          ))}
        </div>
      )}
    </div>
  );
}

export function QuantPageBanner({
  icon,
  title,
  badge,
  subtitle,
  actions,
}: {
  icon?: ReactNode;
  title: string;
  badge?: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="qx-card flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
      <div className="flex min-w-0 items-center gap-3">
        {icon && (
          <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-accent-border/45 bg-raised text-accent-text">
            {icon}
          </span>
        )}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold tracking-tight text-ink">{title}</h2>
            {badge && <span className="rounded-md border border-accent-border/40 bg-raised px-2 py-0.5 text-xs font-medium text-accent-text">{badge}</span>}
          </div>
          {subtitle && <p className="mt-0.5 text-xs text-ink-secondary">{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
