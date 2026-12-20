import { Coins, Globe2, Landmark, ShieldAlert, TrendingUp } from "lucide-react";

export type TimelineCardItem = {
  id: string;
  at?: number;
  severity: "HIGH" | "MEDIUM" | "LOW" | "";
  category: string;
  title: string;
  summary: string;
  sourceCount: number;
  timeText: string;
  sourceIds: string[];
};

type Translate = (en: string, zh: string, tw?: string) => string;

function severityMeta(sev: TimelineCardItem["severity"], tr: Translate) {
  if (sev === "HIGH") {
    return {
      label: tr("High", "高", "高"),
      dot: "bg-danger",
      text: "text-danger",
      border: "border-danger/35",
    };
  }
  if (sev === "MEDIUM") {
    return {
      label: tr("Med", "中", "中"),
      dot: "bg-warning",
      text: "text-warning",
      border: "border-warning/35",
    };
  }
  return {
    label: sev === "LOW" ? tr("Low", "低", "低") : tr("Info", "常规", "常規"),
    dot: "bg-accent",
    text: "text-accent-text",
    border: "border-hairline",
  };
}

function CategoryGlyph({ category }: { category: string }) {
  const up = category.toUpperCase();
  if (up.includes("CRYPTO") || up.includes("BTC") || up.includes("ETH")) {
    return <Coins size={15} className="text-warning" aria-hidden="true" />;
  }
  if (up.includes("POLICY") || up.includes("FED") || up.includes("SEC") || up.includes("REG")) {
    return <Landmark size={15} className="text-accent-text" aria-hidden="true" />;
  }
  if (up.includes("YIELD") || up.includes("RATE") || up.includes("MACRO") || up.includes("NASDAQ") || up.includes("EQUITY")) {
    return <TrendingUp size={15} className="text-success" aria-hidden="true" />;
  }
  if (up.includes("RISK") || up.includes("GEO") || up.includes("WAR")) {
    return <ShieldAlert size={15} className="text-danger" aria-hidden="true" />;
  }
  return <Globe2 size={15} className="text-accent-text" aria-hidden="true" />;
}

export function MacroEventCards({ cards, tr, onOpen }: {
  cards: TimelineCardItem[];
  tr: Translate;
  onOpen: (card: TimelineCardItem) => void;
}) {
  return (
    <div className="macro-events grid grid-cols-2 gap-1.5 sm:grid-cols-3 xl:grid-cols-6">
      {cards.map((card) => {
        const meta = severityMeta(card.severity, tr);
        return (
          <button
            key={card.id}
            type="button"
            onClick={() => onOpen(card)}
            className={`flex h-24 flex-col justify-between rounded-lg border ${meta.border} bg-control/90 p-2 text-start transition hover:border-accent-border hover:bg-raised`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className={`inline-flex items-center gap-1 text-[10px] font-semibold ${meta.text}`}>
                <span className={`size-1.5 rounded-full ${meta.dot}`} />
                {meta.label}
              </span>
              <CategoryGlyph category={card.category} />
            </div>
            <div className="min-w-0">
              <p className="line-clamp-1 text-[11px] font-semibold text-ink">{card.title}</p>
              <p className="mt-0.5 line-clamp-2 text-[10px] leading-tight text-ink-secondary">
                {card.summary || card.category}
              </p>
            </div>
            <div className="flex items-center justify-between gap-1 font-mono text-[9px] text-ink-tertiary">
              <span className="truncate">
                {card.sourceCount} {tr("src", "条新闻来源", "條新聞來源")}
              </span>
              <span className="shrink-0">{card.timeText}</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}
