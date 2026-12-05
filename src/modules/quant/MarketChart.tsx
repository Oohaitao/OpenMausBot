
import { useEffect, useRef } from "react";
import {
  AreaSeries, CandlestickSeries, ColorType, HistogramSeries, LineSeries, PriceScaleMode,
  createChart, createSeriesMarkers, type SeriesMarker, type Time, type UTCTimestamp,
} from "lightweight-charts";
import type { QuantCandle, QuantEquityBar, QuantEquityInstrumentData, QuantMarketChart, QuantMarketEvidence } from "../../../shared/quant-market";
import { useColorScheme } from "@/lib/color-scheme";

export const CHART_TYPES = ["candles", "line", "area"] as const;
export const OVERLAYS = ["EMA7", "EMA25", "EMA99", "BOLL", "VOL", "RSI", "MACD", "CVD"] as const;
export type ChartType = typeof CHART_TYPES[number];
export type Overlay = typeof OVERLAYS[number];

const periodSeconds = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400 };

export function MarketChart({ data, comparison, type, overlays, evidence, markers, log, levels, onInspect, label, locale, signalTimes }:  {
  data: QuantMarketChart;
  comparison?: QuantMarketChart;
  type: ChartType;
  overlays: Overlay[];
  evidence?: QuantMarketEvidence;
  signalTimes?:number[];
  markers: boolean;
  log: boolean;
  levels: number[];
  onInspect: (bar: QuantCandle | null) => void;
  label: string;
  locale: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const theme = useColorScheme();

  useEffect(() => {
    const element = host.current;
    if (!element || data.klines.length === 0) return;
    const style = getComputedStyle(element);
    const color = (name: string) => style.getPropertyValue("--color-" + name).trim();
    const background = color("card");
    const grid = color("hairline");
    const ink = color("ink-secondary");
    const up = color("success");
    const down = color("danger");
    const accent = color("accent");
    const warning = color("warning");
    const focus = color("focus");
    const price = new Intl.NumberFormat(locale, { maximumSignificantDigits: 8 });
    const clock = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

    const chart = createChart(element, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: background }, textColor: ink, fontSize: 12 },
      grid: { vertLines: { color: grid }, horzLines: { color: grid } },
      rightPriceScale: { borderColor: grid, mode: log ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal },
      timeScale: { borderColor: grid, timeVisible: true },
      localization: { locale, priceFormatter: (value: number) => price.format(value), timeFormatter: (time: Time) => typeof time === "number" ? clock.format(time * 1_000) : "" },
    });

    const bars = data.klines;
    const byTime = new Map(bars.map((bar) => [bar.timestamp, bar]));
    const indexByTime = new Map(bars.map((bar, index) => [bar.timestamp, index]));
    const period = periodSeconds[data.period];
    const from = bars[0]!.timestamp;
    const until = bars.at(-1)!.timestamp;
    const timeline = Array.from({ length: Math.floor((until - from) / period) + 1 }, (_, i) => (from + period * i) as UTCTimestamp);
    const closes = timeline.map((time) => {
      const bar = byTime.get(time);
      return bar ? { time, value: bar.close } : { time };
    });
    const planned = evidence?.decision;
    const eventTime = evidence ? Math.floor(evidence.observed_at / period) * period : undefined;
    const eventMarkers: SeriesMarker<Time>[] = [];
    if (markers && planned && eventTime !== undefined && byTime.has(eventTime) &&
        (planned.operation === "buy" || planned.operation === "sell" || planned.operation === "close")) {
      eventMarkers.push({
        time: eventTime as UTCTimestamp,
        position: planned.operation === "buy" ? "belowBar" : "aboveBar",
        shape: planned.operation === "buy" ? "arrowUp" : "arrowDown",
        color: planned.operation === "buy" ? up : down,
        text: planned.operation,
      });
    }
    for(const at of signalTimes??[]){
      const time=Math.floor((at-1)/period)*period;
      if(byTime.has(time)&&!eventMarkers.some(marker=>marker.time===time))
        eventMarkers.push({time:time as UTCTimestamp,position:"aboveBar",shape:"circle",color:accent,text:""});
    }
    eventMarkers.sort((a,b)=>Number(a.time)-Number(b.time));
    function mainSeries() {
      if (type === "candles") {
        const series = chart.addSeries(CandlestickSeries, { upColor: up, downColor: down, borderVisible: false, wickUpColor: up, wickDownColor: down });
        series.setData(timeline.map((time) => {
          const bar = byTime.get(time);
          return bar ? { time, open: bar.open, high: bar.high, low: bar.low, close: bar.close } : { time };
        }));
        if (eventMarkers.length) createSeriesMarkers(series, eventMarkers);
        return series;
      }
      if (type === "area") {
        const series = chart.addSeries(AreaSeries, { lineColor: accent, topColor: accent, bottomColor: background });
        series.setData(closes);
        if (eventMarkers.length) createSeriesMarkers(series, eventMarkers);
        return series;
      }
      const series = chart.addSeries(LineSeries, { color: accent });
      series.setData(closes);
      if (eventMarkers.length) createSeriesMarkers(series, eventMarkers);
      return series;
    }
    const main = mainSeries();
    if (markers && planned && eventMarkers.length) {
      if (planned.stop_loss !== null) main.createPriceLine({ price: planned.stop_loss, color: down, lineWidth: 1, axisLabelVisible: true });
      if (planned.take_profit !== null) main.createPriceLine({ price: planned.take_profit, color: up, lineWidth: 1, axisLabelVisible: true });
    }
    for (const level of levels) main.createPriceLine({ price: level, color: focus, lineWidth: 1, axisLabelVisible: true });

    const indicators = data.indicators;
    const addLine = (values: Array<number | null> | undefined, stroke: string, pane = 0) => {
      const series = chart.addSeries(LineSeries, { color: stroke, lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, pane);
      series.setData(timeline.map((time) => {
        const index = indexByTime.get(time);
        const value = index === undefined ? undefined : values?.[index];
        return typeof value === "number" && Number.isFinite(value) ? { time, value } : { time };
      }));
      return series;
    };
    if (overlays.includes("EMA7")) addLine(indicators.EMA7, accent);
    if (overlays.includes("EMA25")) addLine(indicators.EMA25, warning);
    if (overlays.includes("EMA99")) addLine(indicators.EMA99, ink);
    if (overlays.includes("BOLL") && indicators.BOLL) {
      for (const band of Object.values(indicators.BOLL)) addLine(band, focus);
    }
    if (comparison) {
      const other = new Map(comparison.klines.map((bar) => [bar.timestamp, bar.close]));
      const common = bars.find((bar) => (other.get(bar.timestamp) ?? 0) > 0);
      if (common) {
        const scale = common.close / other.get(common.timestamp)!;
        addLine(bars.map((bar) => other.has(bar.timestamp) ? other.get(bar.timestamp)! * scale : null), warning);
      }
    }

    let pane = 0;
    if (overlays.includes("VOL")) {
      const series = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceLineVisible: false }, ++pane);
      series.setData(bars.map((bar) => ({ time: bar.timestamp as UTCTimestamp, value: bar.volume, color: bar.close >= bar.open ? up : down })));
    }
    if (overlays.includes("RSI")) {
      const rsi = addLine(indicators.RSI14, accent, ++pane);
      rsi.applyOptions({ autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }) });
    }
    if (overlays.includes("MACD")) {
      addLine(indicators.MACD?.macd, accent, ++pane);
      addLine(indicators.MACD?.signal, warning, pane);
      const histogram = chart.addSeries(HistogramSeries, { priceLineVisible: false }, pane);
      histogram.setData(timeline.map((time) => {
        const index = indexByTime.get(time);
        const value = index === undefined ? undefined : indicators.MACD?.histogram[index];
        return typeof value === "number" && Number.isFinite(value) ? { time, value, color: value >= 0 ? up : down } : { time };
      }));
    }
    if (overlays.includes("CVD")) {
      const series = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceLineVisible: false }, ++pane);
      series.setData(data.cvd.filter((point) => byTime.has(point.time)).map((point) => ({ ...point, time: point.time as UTCTimestamp, color: point.value >= 0 ? up : down })));
    }
    chart.panes().forEach((item, index) => item.setStretchFactor(index === 0 ? 4 : 1));
    chart.timeScale().fitContent();
    chart.subscribeCrosshairMove(({ time }) => onInspect(typeof time === "number" ? byTime.get(time) ?? null : null));
    return () => { chart.remove(); };
  }, [comparison, data, evidence, levels, locale, log, markers, onInspect, overlays, theme, type, signalTimes]);

  return <div ref={host} role="img" aria-label={label} className="h-[300px] w-full sm:h-[380px]" />;
}

export function EquityCandlesChart({ klines, flows, label, locale, onInspect }: {
  klines: QuantEquityBar[];
  flows?: QuantEquityInstrumentData["flows"];
  label: string;
  locale: string;
  onInspect: (bar: QuantEquityBar | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const theme = useColorScheme();

  useEffect(() => {
    const element = host.current;
    if (!element || klines.length === 0) return;
    const style = getComputedStyle(element);
    const color = (name: string) => style.getPropertyValue("--color-" + name).trim();
    const background = color("card");
    const grid = color("hairline");
    const ink = color("ink-secondary");
    const up = color("success");
    const down = color("danger");
    const chart = createChart(element, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: background }, textColor: ink },
      grid: { vertLines: { color: grid }, horzLines: { color: grid } },
      rightPriceScale: { borderColor: grid },
      timeScale: { borderColor: grid, timeVisible: true },
      localization: { locale },
    });
    const byTime = new Map(klines.map((bar) => [bar.timestamp, bar]));
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: up, downColor: down, borderUpColor: up, borderDownColor: down, wickUpColor: up, wickDownColor: down,
    });
    candles.setData(klines.map((bar) => ({
      time: bar.timestamp as UTCTimestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
    })));
    let nextPane = 0;
    if (klines.some((bar) => bar.volume != null)) {
      const volume = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceLineVisible: false }, ++nextPane);
      volume.setData(klines.flatMap((bar) => bar.volume == null ? [] : [{
        time: bar.timestamp as UTCTimestamp, value: bar.volume, color: bar.close >= bar.open ? up : down,
      }]));
    }
    const flowPoints = (flows ?? []).flatMap((point) =>
      byTime.has(point.timestamp) && point.cvd_delta != null && Number.isFinite(point.cvd_delta)
        ? [{ time: point.timestamp as UTCTimestamp, value: point.cvd_delta, color: point.cvd_delta >= 0 ? up : down }]
        : [],
    );
    if (flowPoints.length > 0) {
      const cvd = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceLineVisible: false }, ++nextPane);
      cvd.setData(flowPoints);
    }
    if (nextPane > 0) {
      chart.panes().forEach((pane, index) => pane.setStretchFactor(index === 0 ? 4 : 1));
    }
    chart.timeScale().fitContent();
    chart.subscribeCrosshairMove(({ time }) => onInspect(typeof time === "number" ? byTime.get(time) ?? null : null));
    return () => { chart.remove(); };
  }, [flows, klines, locale, onInspect, theme]);

  return <div ref={host} role="img" aria-label={label} className="h-[300px] w-full sm:h-[360px]" />;
}
