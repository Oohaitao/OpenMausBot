import { memo, useEffect, useId, useRef } from "react";

export interface HallBar {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface HallFlowPoint {
  time: number;
  value: number;
}

export interface HallDepthMetrics {
  bestBid: number | null;
  bestAsk: number | null;
  bidDepth: number | null;
  askDepth: number | null;
  spreadBps: number | null;
  imbalance: number | null;
}

function useCanvasSize(ref: React.RefObject<HTMLCanvasElement | null>) {
  const sizeRef = useRef({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      sizeRef.current = { w: Math.max(1, Math.floor(rect.width)), h: Math.max(1, Math.floor(rect.height)) };
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return sizeRef;
}

function prepareCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.floor(rect.width));
  const h = Math.max(1, Math.floor(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function formatAxisPrice(v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 10_000) return Math.round(v).toLocaleString("en-US");
  if (Math.abs(v) >= 100) return v.toFixed(2);
  if (Math.abs(v) >= 1) return v.toFixed(3);
  return v.toFixed(4);
}

function formatAxisTime(ts: number): string {
  const ms = ts > 1e12 ? ts : ts * 1_000;
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function computeMovingAverage(values: number[], period: number): number[] {
  const out: number[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    out.push(sum / Math.min(i + 1, period));
  }
  return out;
}

export const OrderflowProfileChart = memo(function OrderflowProfileChart({
  bars,
  cvd,
  ema7,
  ema25,
  livePrice,
  isLight,
  flowTick,
  emptyText,
}: {
  bars: HallBar[];
  cvd: HallFlowPoint[];
  ema7?: Array<number | null>;
  ema25?: Array<number | null>;
  livePrice: number | null;
  isLight: boolean;
  flowTick: number;
  emptyText: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useCanvasSize(canvasRef);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const prep = prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, w, h } = prep;
      const axisW = 58;
      const chartR = Math.max(80, w - axisW);
      const bottomAxisH = 16;
      const cvdH = Math.max(30, Math.floor(h * 0.19));
      const chartH = Math.max(70, h - cvdH - bottomAxisH - 12);
      const cvdTop = chartH + 10;

      const gridColor = isLight ? "rgba(15, 76, 129, 0.11)" : "rgba(56, 189, 248, 0.09)";
      const axisText = isLight ? "#4c6482" : "#6f8fb3";

      // Background grid
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      for (let i = 0; i <= 5; i++) {
        const y = 8 + ((chartH - 12) * i) / 5;
        ctx.beginPath();
        ctx.moveTo(2, y);
        ctx.lineTo(chartR, y);
        ctx.stroke();
      }
      for (let i = 0; i <= 6; i++) {
        const x = 10 + ((chartR - 18) * i) / 6;
        ctx.beginPath();
        ctx.moveTo(x, 6);
        ctx.lineTo(x, cvdTop + cvdH);
        ctx.stroke();
      }

      const sample = bars.slice(-48);
      if (sample.length < 2) {
        ctx.fillStyle = axisText;
        ctx.font = '11px system-ui, -apple-system, sans-serif';
        ctx.textAlign = "center";
        ctx.fillText(emptyText, chartR / 2, chartH / 2);
        ctx.textAlign = "left";
        return;
      }

      let minP = Infinity;
      let maxP = -Infinity;
      let maxVol = 1;
      for (const b of sample) {
        if (b.low < minP) minP = b.low;
        if (b.high > maxP) maxP = b.high;
        if (b.volume > maxVol) maxVol = b.volume;
      }
      const pad = (maxP - minP) * 0.08 || Math.abs(maxP) * 0.01 || 1;
      minP -= pad;
      maxP += pad;
      const span = maxP - minP || 1;
      const toY = (v: number) => 10 + (chartH - 18) * (1 - (v - minP) / span);

      // Right price axis labels
      ctx.fillStyle = axisText;
      ctx.font = '9.5px ui-monospace, Consolas, monospace';
      for (let i = 0; i <= 5; i++) {
        const y = 8 + ((chartH - 12) * i) / 5;
        const pVal = maxP - (span * i) / 5;
        ctx.fillText(formatAxisPrice(pVal), chartR + 6, y + 3);
      }

      // Compute real VPVR (Volume Profile Visible Range) from sample OHLCV bars
      const bucketCount = 16;
      const buckets = Array.from({ length: bucketCount }, () => ({ buy: 0, sell: 0 }));
      for (const b of sample) {
        const mid = (b.high + b.low + b.close) / 3;
        const idx = Math.max(0, Math.min(bucketCount - 1, Math.floor(((maxP - mid) / span) * bucketCount)));
        const vol = Math.max(0.0001, b.volume || Math.abs(b.close - b.open) + 0.001);
        const up = b.close >= b.open;
        if (up) {
          buckets[idx].buy += vol * 0.68;
          buckets[idx].sell += vol * 0.32;
        } else {
          buckets[idx].sell += vol * 0.68;
          buckets[idx].buy += vol * 0.32;
        }
      }
      const maxBucket = Math.max(1e-6, ...buckets.map((b) => b.buy + b.sell));
      const maxProfileW = Math.min(92, chartR * 0.22);
      const bucketH = (chartH - 20) / bucketCount;

      let pocIdx = 0;
      let pocVal = 0;
      buckets.forEach((bk, idx) => {
        const total = bk.buy + bk.sell;
        if (total > pocVal) {
          pocVal = total;
          pocIdx = idx;
        }
        const totalW = (total / maxBucket) * maxProfileW;
        const buyW = (bk.buy / maxBucket) * maxProfileW;
        const sellW = Math.max(0, totalW - buyW);
        const y = 10 + idx * bucketH;
        const barH = Math.max(3, bucketH - 2.5);
        ctx.fillStyle = isLight ? "rgba(217, 119, 6, 0.36)" : "rgba(245, 158, 11, 0.48)";
        ctx.fillRect(chartR - totalW, y, sellW, barH);
        ctx.fillStyle = isLight ? "rgba(2, 132, 199, 0.42)" : "rgba(14, 165, 233, 0.56)";
        ctx.fillRect(chartR - buyW, y, buyW, barH);
      });

      // Highlight real high-volume POC / liquidity demand & supply bands
      const pocY = 10 + pocIdx * bucketH;
      ctx.fillStyle = isLight ? "rgba(14, 165, 233, 0.09)" : "rgba(45, 212, 191, 0.10)";
      ctx.fillRect(8, pocY - 2, chartR - 14, Math.max(10, bucketH + 3));
      ctx.strokeStyle = isLight ? "rgba(14, 165, 233, 0.28)" : "rgba(45, 212, 191, 0.32)";
      ctx.strokeRect(8, pocY - 2, chartR - 14, Math.max(10, bucketH + 3));

      ctx.fillStyle = isLight ? "rgba(2, 132, 199, 0.8)" : "rgba(125, 211, 252, 0.72)";
      ctx.font = '9.5px system-ui, sans-serif';
      ctx.fillText("VWAP / VPVR", 8, 18);

      // Draw Candlesticks + bottom CVD / volume delta histogram
      const plotW = chartR - 24;
      const step = plotW / sample.length;
      const bodyW = Math.max(2.5, Math.min(7, step * 0.62));
      const cvdSample = cvd.slice(-sample.length);
      const maxAbsCvd = Math.max(
        1e-6,
        ...cvdSample.map((c) => Math.abs(c.value)),
        ...sample.map((b) => Math.max(0.001, b.volume)),
      );

      sample.forEach((b, i) => {
        const cx = 10 + i * step + step * 0.5;
        const up = b.close >= b.open;
        const col = up ? (isLight ? "#059669" : "#2dd4bf") : (isLight ? "#dc2626" : "#f43f5e");
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(cx, toY(b.high));
        ctx.lineTo(cx, toY(b.low));
        ctx.stroke();

        const yO = toY(b.open);
        const yC = toY(b.close);
        ctx.fillStyle = col;
        ctx.fillRect(cx - bodyW / 2, Math.min(yO, yC), bodyW, Math.max(2, Math.abs(yC - yO)));

        // CVD or signed volume bar at bottom
        const cvdPt = cvdSample[i];
        const mag = cvdPt ? Math.abs(cvdPt.value) / maxAbsCvd : Math.max(0.12, (b.volume || 0) / maxVol);
        const bh = Math.max(3, Math.min(cvdH - 8, mag * (cvdH - 8)));
        const cvdUp = cvdPt ? cvdPt.value >= 0 : up;
        ctx.fillStyle = cvdUp
          ? (isLight ? "rgba(5, 150, 105, 0.65)" : "rgba(45, 212, 191, 0.72)")
          : (isLight ? "rgba(220, 38, 38, 0.62)" : "rgba(244, 63, 94, 0.68)");
        ctx.fillRect(cx - bodyW / 2, cvdTop + cvdH - bh, bodyW, bh);
      });

      // Rolling VWAP & EMA curves
      const closes = sample.map((b) => b.close);
      const fastSeries = ema7 && ema7.length >= sample.length
        ? ema7.slice(-sample.length).map((v, i) => (v != null && Number.isFinite(v) ? v : closes[i]))
        : computeMovingAverage(closes, 7);
      const slowSeries = ema25 && ema25.length >= sample.length
        ? ema25.slice(-sample.length).map((v, i) => (v != null && Number.isFinite(v) ? v : closes[i]))
        : computeMovingAverage(closes, 18);

      let cumPV = 0;
      let cumV = 0;
      const vwapSeries = sample.map((b) => {
        const typical = (b.high + b.low + b.close) / 3;
        const v = Math.max(1e-6, b.volume || 1);
        cumPV += typical * v;
        cumV += v;
        return cumPV / cumV;
      });

      const drawCurve = (vals: number[], color: string, width: number) => {
        ctx.save();
        if (!isLight) {
          ctx.shadowColor = color;
          ctx.shadowBlur = 5;
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.beginPath();
        vals.forEach((val, i) => {
          const cx = 10 + i * step + step * 0.5;
          const cy = toY(val);
          if (i === 0) ctx.moveTo(cx, cy);
          else ctx.lineTo(cx, cy);
        });
        ctx.stroke();
        ctx.restore();
      };
      drawCurve(fastSeries, isLight ? "#0284c7" : "#38bdf8", 1.6);
      drawCurve(vwapSeries, isLight ? "#d97706" : "#fbbf24", 1.4);
      drawCurve(slowSeries, isLight ? "#7c3aed" : "#a78bfa", 1.3);

      // Subtle animated vertical scan shimmer across active chart
      const scanX = 10 + ((flowTick * 9) % Math.max(20, plotW));
      const scanGrad = ctx.createLinearGradient(scanX - 18, 0, scanX + 18, 0);
      scanGrad.addColorStop(0, "rgba(56, 189, 248, 0)");
      scanGrad.addColorStop(0.5, isLight ? "rgba(2, 132, 199, 0.06)" : "rgba(56, 189, 248, 0.08)");
      scanGrad.addColorStop(1, "rgba(56, 189, 248, 0)");
      ctx.fillStyle = scanGrad;
      ctx.fillRect(scanX - 18, 8, 36, chartH - 12);

      // Active live price horizontal hairline + badge
      const lastClose = livePrice ?? sample[sample.length - 1].close;
      const lastY = Math.max(12, Math.min(chartH - 8, toY(lastClose)));
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = isLight ? "rgba(2, 132, 199, 0.65)" : "rgba(56, 189, 248, 0.68)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(6, lastY);
      ctx.lineTo(chartR, lastY);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = isLight ? "#0284c7" : "#0284c7";
      ctx.fillRect(chartR + 2, lastY - 8, axisW - 4, 16);
      ctx.fillStyle = "#ffffff";
      ctx.font = 'bold 9.5px ui-monospace, Consolas, monospace';
      ctx.fillText(formatAxisPrice(lastClose), chartR + 5, lastY + 3);

      // CVD label & time ticks
      ctx.fillStyle = axisText;
      ctx.font = '9px ui-monospace, Consolas, monospace';
      ctx.fillText("CVD / VOL", 6, cvdTop + 9);
      const tickStep = Math.max(1, Math.floor(sample.length / 5));
      for (let i = 0; i < sample.length; i += tickStep) {
        const cx = 10 + i * step;
        const lbl = formatAxisTime(sample[i].timestamp);
        if (lbl && cx < chartR - 26) {
          ctx.fillText(lbl, cx, h - 3);
        }
      }
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [bars, cvd, ema7, ema25, livePrice, isLight, flowTick, emptyText]);

  return <canvas ref={canvasRef} className="block h-full w-full min-h-0 flex-1" />;
});

export const DepthAreaChart = memo(function DepthAreaChart({
  depth,
  midPrice,
  wide = false,
  isLight,
  flowTick,
}: {
  depth: HallDepthMetrics;
  midPrice: number | null;
  wide?: boolean;
  isLight: boolean;
  flowTick: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const prep = prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, w, h } = prep;
      const mid = w * 0.5;
      const base = h - 16;

      ctx.strokeStyle = isLight ? "rgba(15, 76, 129, 0.10)" : "rgba(56, 189, 248, 0.08)";
      ctx.lineWidth = 1;
      for (let i = 1; i <= 3; i++) {
        const y = (base * i) / 4;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      const bidWeight = depth.bidDepth && depth.askDepth
        ? Math.max(0.35, Math.min(1.15, (depth.bidDepth / Math.max(1e-6, depth.bidDepth + depth.askDepth)) * 1.6))
        : depth.imbalance != null
          ? Math.max(0.4, Math.min(1.1, 0.8 + depth.imbalance * 0.4))
          : 0.82;
      const askWeight = depth.bidDepth && depth.askDepth
        ? Math.max(0.35, Math.min(1.15, (depth.askDepth / Math.max(1e-6, depth.bidDepth + depth.askDepth)) * 1.6))
        : depth.imbalance != null
          ? Math.max(0.4, Math.min(1.1, 0.8 - depth.imbalance * 0.4))
          : 0.78;

      const steps = wide ? 16 : 9;
      const pulse = Math.sin(flowTick * 0.35) * 0.03;

      const bidPts: Array<[number, number]> = [];
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = mid - 5 - t * (mid - 10);
        const stepJagged = i % 3 === 0 ? 3.5 : 0;
        const y = Math.max(10, base - (Math.pow(t, 0.86) * (base - 16) * (bidWeight + pulse) + stepJagged));
        bidPts.push([x, y]);
      }

      ctx.beginPath();
      ctx.moveTo(mid - 5, base);
      bidPts.forEach(([x, y]) => ctx.lineTo(x, y));
      ctx.lineTo(6, base);
      ctx.closePath();
      const gB = ctx.createLinearGradient(0, 8, 0, base);
      gB.addColorStop(0, wide ? "rgba(16, 185, 129, 0.46)" : "rgba(56, 189, 248, 0.44)");
      gB.addColorStop(1, "rgba(16, 185, 129, 0.03)");
      ctx.fillStyle = gB;
      ctx.fill();

      ctx.strokeStyle = wide ? (isLight ? "#059669" : "#34d399") : (isLight ? "#0284c7" : "#38bdf8");
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      bidPts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();

      const askPts: Array<[number, number]> = [];
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = mid + 5 + t * (mid - 10);
        const stepJagged = i % 4 === 0 ? 4 : 0;
        const y = Math.max(10, base - (Math.pow(t, 0.90) * (base - 18) * (askWeight - pulse) + stepJagged));
        askPts.push([x, y]);
      }

      ctx.beginPath();
      ctx.moveTo(mid + 5, base);
      askPts.forEach(([x, y]) => ctx.lineTo(x, y));
      ctx.lineTo(w - 6, base);
      ctx.closePath();
      const gA = ctx.createLinearGradient(0, 8, 0, base);
      gA.addColorStop(0, "rgba(244, 63, 94, 0.44)");
      gA.addColorStop(1, "rgba(244, 63, 94, 0.03)");
      ctx.fillStyle = gA;
      ctx.fill();

      ctx.strokeStyle = isLight ? "#dc2626" : "#fb7185";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      askPts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();

      const refMid = depth.bestBid && depth.bestAsk
        ? (depth.bestBid + depth.bestAsk) / 2
        : midPrice;
      const bidWallPx = depth.bestBid ?? (refMid != null ? refMid * 0.996 : null);
      const askWallPx = depth.bestAsk ?? (refMid != null ? refMid * 1.004 : null);

      ctx.fillStyle = isLight ? "#4c6482" : "#7c96b8";
      ctx.font = '9px ui-monospace, Consolas, monospace';

      if (wide) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = "rgba(52, 211, 153, 0.52)";
        ctx.beginPath();
        ctx.moveTo(w * 0.28, 10);
        ctx.lineTo(w * 0.28, base);
        ctx.stroke();
        ctx.strokeStyle = "rgba(251, 113, 133, 0.52)";
        ctx.beginPath();
        ctx.moveTo(w * 0.72, 10);
        ctx.lineTo(w * 0.72, base);
        ctx.stroke();
        ctx.restore();

        ctx.font = 'bold 9.5px ui-monospace, Consolas, monospace';
        ctx.fillStyle = isLight ? "#059669" : "#34d399";
        ctx.fillText("Bid Wall", w * 0.28 + 4, 18);
        ctx.fillStyle = isLight ? "#dc2626" : "#fb7185";
        ctx.fillText("Ask Wall", w * 0.72 - 50, 18);

        ctx.font = '9px ui-monospace, Consolas, monospace';
        ctx.fillStyle = isLight ? "#4c6482" : "#7c96b8";
        ctx.fillText(bidWallPx != null ? formatAxisPrice(bidWallPx) : "Bid", 6, h - 3);
        ctx.textAlign = "center";
        ctx.fillText(
          depth.spreadBps != null ? `Spread ${depth.spreadBps.toFixed(2)} bps` : (refMid != null ? formatAxisPrice(refMid) : "Mid"),
          mid,
          h - 3,
        );
        ctx.textAlign = "right";
        ctx.fillText(askWallPx != null ? formatAxisPrice(askWallPx) : "Ask", w - 6, h - 3);
        ctx.textAlign = "left";
      } else {
        ctx.fillText(bidWallPx != null ? formatAxisPrice(bidWallPx) : "Bid", 4, h - 3);
        ctx.textAlign = "right";
        ctx.fillText(askWallPx != null ? formatAxisPrice(askWallPx) : "Ask", w - 4, h - 3);
        ctx.textAlign = "left";
      }
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [depth, midPrice, wide, isLight, flowTick]);

  return <canvas ref={canvasRef} className="block h-full w-full min-h-0 flex-1" />;
});

export const LiveWaveChart = memo(function LiveWaveChart({
  series,
  fillFirst = false,
  isLight,
  flowTick,
}: {
  series: Array<{ data: number[]; color: string; fill?: string; width?: number }>;
  fillFirst?: boolean;
  isLight: boolean;
  flowTick: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const prep = prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, w, h } = prep;

      ctx.strokeStyle = isLight ? "rgba(15, 76, 129, 0.09)" : "rgba(56, 189, 248, 0.08)";
      ctx.lineWidth = 1;
      for (let i = 1; i <= 2; i++) {
        const y = (h * i) / 3;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      series.forEach((s, si) => {
        const pts = s.data;
        if (pts.length < 2) return;
        let min = Infinity;
        let max = -Infinity;
        for (const v of pts) {
          if (v < min) min = v;
          if (v > max) max = v;
        }
        const span = max - min || 1;
        const step = (w - 8) / (pts.length - 1);

        ctx.beginPath();
        let lastX = 4;
        let lastY = h / 2;
        pts.forEach((v, i) => {
          const norm = (v - min) / span;
          const x = 4 + i * step;
          const y = h - 6 - norm * (h - 12);
          lastX = x;
          lastY = y;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });

        ctx.save();
        if (!isLight) {
          ctx.shadowColor = s.color;
          ctx.shadowBlur = 4;
        }
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.width ?? 1.6;
        ctx.stroke();
        ctx.restore();

        if (fillFirst && si === 0) {
          ctx.lineTo(w - 4, h - 2);
          ctx.lineTo(4, h - 2);
          ctx.closePath();
          const g = ctx.createLinearGradient(0, 0, 0, h);
          g.addColorStop(0, s.fill ?? "rgba(56, 189, 248, 0.28)");
          g.addColorStop(1, "rgba(56, 189, 248, 0)");
          ctx.fillStyle = g;
          ctx.fill();
        }

        // Animated glowing live-head dot on primary line
        if (si === 0) {
          const pulseR = 2.6 + Math.sin(flowTick * 0.45) * 0.8;
          ctx.beginPath();
          ctx.arc(lastX, lastY, pulseR, 0, Math.PI * 2);
          ctx.fillStyle = s.color;
          ctx.fill();
        }
      });
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [series, fillFirst, isLight, flowTick]);

  return <canvas ref={canvasRef} className="block h-full w-full min-h-0 flex-1" />;
});

export const SplitPressureChart = memo(function SplitPressureChart({
  buyRatio,
  isLight,
}: {
  buyRatio: number;
  isLight: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const prep = prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, w, h } = prep;
      const ratio = Math.max(0.22, Math.min(0.78, buyRatio));
      const mid = w * ratio;

      ctx.beginPath();
      ctx.moveTo(0, h);
      ctx.lineTo(0, h * 0.22);
      ctx.lineTo(mid * 0.48, h * 0.38);
      ctx.lineTo(mid * 0.78, h * 0.60);
      ctx.lineTo(mid, h * 0.78);
      ctx.lineTo(mid, h);
      ctx.closePath();
      const g1 = ctx.createLinearGradient(0, 6, 0, h);
      g1.addColorStop(0, "rgba(45, 212, 191, 0.46)");
      g1.addColorStop(1, "rgba(45, 212, 191, 0.03)");
      ctx.fillStyle = g1;
      ctx.fill();
      ctx.strokeStyle = isLight ? "#059669" : "#2dd4bf";
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      ctx.moveTo(0, h * 0.22);
      ctx.lineTo(mid * 0.48, h * 0.38);
      ctx.lineTo(mid * 0.78, h * 0.60);
      ctx.lineTo(mid, h * 0.78);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(mid, h);
      ctx.lineTo(mid, h * 0.78);
      ctx.lineTo(mid + (w - mid) * 0.34, h * 0.56);
      ctx.lineTo(mid + (w - mid) * 0.68, h * 0.34);
      ctx.lineTo(w, h * 0.16);
      ctx.lineTo(w, h);
      ctx.closePath();
      const g2 = ctx.createLinearGradient(0, 6, 0, h);
      g2.addColorStop(0, "rgba(244, 63, 94, 0.45)");
      g2.addColorStop(1, "rgba(244, 63, 94, 0.03)");
      ctx.fillStyle = g2;
      ctx.fill();
      ctx.strokeStyle = isLight ? "#dc2626" : "#fb7185";
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      ctx.moveTo(mid, h * 0.78);
      ctx.lineTo(mid + (w - mid) * 0.34, h * 0.56);
      ctx.lineTo(mid + (w - mid) * 0.68, h * 0.34);
      ctx.lineTo(w, h * 0.16);
      ctx.stroke();
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [buyRatio, isLight]);

  return <canvas ref={canvasRef} className="block h-full w-full min-h-0 flex-1" />;
});

export const SignalVerifyCandleChart = memo(function SignalVerifyCandleChart({
  bars,
  isLight,
}: {
  bars: HallBar[];
  isLight: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const prep = prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, w, h } = prep;
      const sample = bars.slice(-22);
      if (sample.length < 2) {
        ctx.fillStyle = isLight ? "#4c6482" : "#7c96b8";
        ctx.font = '10px system-ui, sans-serif';
        ctx.textAlign = "center";
        ctx.fillText("—", w / 2, h / 2);
        return;
      }

      let minP = Infinity;
      let maxP = -Infinity;
      for (const b of sample) {
        if (b.low < minP) minP = b.low;
        if (b.high > maxP) maxP = b.high;
      }
      const span = maxP - minP || 1;
      const toY = (v: number) => 10 + (h - 20) * (1 - (v - minP) / span);
      const step = (w - 14) / sample.length;
      const bw = Math.max(2.5, Math.min(6, step * 0.58));

      ctx.strokeStyle = isLight ? "rgba(15, 76, 129, 0.10)" : "rgba(56, 189, 248, 0.09)";
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();

      const closes = sample.map((b) => b.close);
      const emaFast = computeMovingAverage(closes, 4);
      const emaSlow = computeMovingAverage(closes, 9);

      sample.forEach((b, i) => {
        const cx = 7 + i * step + step * 0.5;
        const up = b.close >= b.open;
        const col = up ? (isLight ? "#059669" : "#34d399") : (isLight ? "#dc2626" : "#f43f5e");
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(cx, toY(b.high));
        ctx.lineTo(cx, toY(b.low));
        ctx.stroke();
        ctx.fillStyle = col;
        const yO = toY(b.open);
        const yC = toY(b.close);
        ctx.fillRect(cx - bw / 2, Math.min(yO, yC), bw, Math.max(2, Math.abs(yC - yO)));

        // Mark real EMA cross signals
        if (i > 2) {
          const prevDiff = emaFast[i - 1] - emaSlow[i - 1];
          const curDiff = emaFast[i] - emaSlow[i];
          if (prevDiff <= 0 && curDiff > 0) {
            ctx.fillStyle = "#34d399";
            ctx.beginPath();
            ctx.arc(cx, Math.min(h - 4, toY(b.low) + 5), 2.8, 0, Math.PI * 2);
            ctx.fill();
          } else if (prevDiff >= 0 && curDiff < 0) {
            ctx.fillStyle = "#fb7185";
            ctx.beginPath();
            ctx.arc(cx, Math.max(4, toY(b.high) - 5), 2.8, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      });

      ctx.strokeStyle = isLight ? "#0284c7" : "#38bdf8";
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      emaFast.forEach((v, i) => {
        const cx = 7 + i * step + step * 0.5;
        const cy = toY(v);
        if (i === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      ctx.stroke();
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [bars, isLight]);

  return <canvas ref={canvasRef} className="block h-full w-full min-h-0 flex-1" />;
});

/** Our signature robot-master.svg Agent mascot floating inside animated 3D holographic orbital rings */
export const HeroAgentOrb = memo(function HeroAgentOrb({
  variant,
  title,
  statusText,
  hudLines,
  faceMode,
  selected,
  onClick,
}: {
  variant: "analysis" | "execution";
  title: string;
  statusText: string;
  hudLines: [string, string, string];
  faceMode: "happy" | "focus" | "think" | "alert" | "sleep";
  selected: boolean;
  onClick: () => void;
}) {
  const uid = useId();
  const isExec = variant === "execution";
  const ringMain = isExec ? "#2dd4bf" : "#38bdf8";
  const ringSub = isExec ? "#38bdf8" : "#2dd4bf";
  const bodyLight = isExec ? "#86efac" : "#9ee2ff";
  const bodyMid = isExec ? "#34d399" : "#53c2fb";
  const bodyDark = isExec ? "#0d8a68" : "#1b74b8";
  const limbTop = isExec ? "#4ade80" : "#60c9ff";
  const limbBot = isExec ? "#0f766e" : "#2779b5";

  return (
    <button
      type="button"
      className="nh-agent-pod"
      onClick={onClick}
      aria-pressed={selected}
      data-testid={`neural-hero-agent-${variant}`}
    >
      <div className="nh-agent-title">{title}</div>
      <div className="nh-agent-wrap">
        <svg viewBox="0 0 260 260" className="h-full w-full overflow-visible" aria-hidden="true">
          <defs>
            <radialGradient id={`${uid}-aura`} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor={ringMain} stopOpacity={selected ? "0.52" : "0.42"} />
              <stop offset="52%" stopColor={ringSub} stopOpacity="0.16" />
              <stop offset="100%" stopColor={ringSub} stopOpacity="0" />
            </radialGradient>
            <radialGradient id={`${uid}-body`} cx="38%" cy="32%" r="65%">
              <stop offset="0%" stopColor={bodyLight} />
              <stop offset="48%" stopColor={bodyMid} />
              <stop offset="100%" stopColor={bodyDark} />
            </radialGradient>
            <linearGradient id={`${uid}-limb`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={limbTop} />
              <stop offset="100%" stopColor={limbBot} />
            </linearGradient>
            <filter id={`${uid}-glow`} x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="2.8" result="g" />
              <feMerge>
                <feMergeNode in="g" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          <circle cx="130" cy="132" r="122" fill={`url(#${uid}-aura)`} />
          <g className="nh-orbit-cw">
            <circle cx="130" cy="132" r="108" fill="none" stroke={ringMain} strokeWidth="1.2" strokeDasharray="6 7" opacity="0.52" />
            <circle cx="130" cy="24" r="3.6" fill={bodyLight} filter={`url(#${uid}-glow)`} />
            <circle cx="130" cy="240" r="3.2" fill={ringSub} filter={`url(#${uid}-glow)`} />
          </g>
          <g className="nh-orbit-ccw">
            <circle cx="130" cy="132" r="96" fill="none" stroke={ringSub} strokeWidth={selected ? "2.4" : "1.8"} opacity="0.6" filter={`url(#${uid}-glow)`} />
            <circle cx="226" cy="132" r="4" fill={ringMain} filter={`url(#${uid}-glow)`} />
            <circle cx="34" cy="132" r="3.5" fill={bodyLight} filter={`url(#${uid}-glow)`} />
          </g>
          <ellipse cx="130" cy="132" rx="108" ry="40" fill="none" stroke={ringMain} strokeWidth="1.9" opacity="0.72"
            transform={isExec ? "rotate(24 130 132)" : "rotate(-24 130 132)"} filter={`url(#${uid}-glow)`} />
          <ellipse cx="130" cy="132" rx="106" ry="38" fill="none" stroke={ringSub} strokeWidth="1.8" opacity="0.68"
            transform={isExec ? "rotate(-28 130 132)" : "rotate(28 130 132)"} filter={`url(#${uid}-glow)`} />
          <ellipse cx="130" cy="132" rx="92" ry="32" fill="none" stroke={bodyLight} strokeWidth="1.2" strokeDasharray="16 10" opacity="0.58"
            transform={isExec ? "rotate(-82 130 132)" : "rotate(82 130 132)"} />

          {/* Exact OpenMausBot robot-master.svg Agent Mascot */}
          <g className="nh-agent-bob">
            <g transform="translate(56, 40) scale(0.82)">
              <circle cx="90" cy="54" r="34" fill="rgba(8,22,42,0.74)" stroke={ringMain} opacity=".34" strokeWidth="2" />
              <circle cx="90" cy="54" r="34" fill="none" stroke={bodyLight} strokeWidth="3" strokeDasharray="156 220"
                transform="rotate(-90 90 54)" strokeLinecap="round" filter={`url(#${uid}-glow)`} />
              <circle cx="90" cy="20" r="3.5" fill="#ffffff" />
              <g transform="translate(90 54) scale(1.16)" stroke={bodyLight} strokeWidth="2.5" fill="none" strokeLinejoin="round" strokeLinecap="round">
                {isExec ? (
                  <path d="M2 -10 L-7 1 L0 1 L-2 10 L7 -1 L0 -1 Z" />
                ) : (
                  <path d="M-10 6 -3-2 2 2 10-7 M4-7H10V-1" />
                )}
              </g>
              <g fill="none" stroke={`url(#${uid}-limb)`} strokeWidth="6.5" strokeLinecap="round">
                <path d="M36 140 Q24 150 22 164" />
                <path d="M144 140 Q156 150 158 164" />
                <path d="M72 198 L69 220" />
                <path d="M108 198 L111 220" />
              </g>
              <g fill={`url(#${uid}-limb)`}>
                <circle cx="22" cy="166" r="5.5" />
                <circle cx="158" cy="166" r="5.5" />
                <ellipse cx="66" cy="222" rx="8.5" ry="5" />
                <ellipse cx="114" cy="222" rx="8.5" ry="5" />
              </g>
              <circle cx="90" cy="148" r="61" fill={`url(#${uid}-body)`} stroke={bodyLight} strokeOpacity="0.52" strokeWidth="1.5" />
              <ellipse cx="66" cy="112" rx="22" ry="12" fill="#ffffff" opacity=".18" transform="rotate(-22 66 112)" />
              <ellipse cx="53" cy="134" rx="5.8" ry="3" fill="#ffffff" opacity=".24" />
              <ellipse cx="127" cy="134" rx="5.8" ry="3" fill="#ffffff" opacity=".24" />
              {faceMode === "sleep" ? (
                <path d="M60 119 Q68 126 76 119 M104 119 Q112 126 120 119" stroke="#ffffff" strokeWidth="3.2" fill="none" strokeLinecap="round" />
              ) : faceMode === "focus" ? (
                <path d="M60 115 L75 120 M105 120 L120 115" stroke="#ffffff" strokeWidth="3.2" fill="none" strokeLinecap="round" />
              ) : (
                <>
                  <circle cx="68" cy="118" r={faceMode === "alert" ? "7.4" : "6.4"} fill="#ffffff" />
                  <circle cx="112" cy="118" r={faceMode === "alert" ? "7.4" : "6.4"} fill="#ffffff" />
                  <circle cx={faceMode === "think" ? "71" : "69.5"} cy="119" r="2.8" fill="#0f172a" />
                  <circle cx={faceMode === "think" ? "115" : "113.5"} cy="119" r="2.8" fill="#0f172a" />
                </>
              )}
              {faceMode === "alert" || faceMode === "focus" ? (
                <circle cx="90" cy="140" r="4.8" fill="#ffffff" />
              ) : faceMode === "think" ? (
                <line x1="82" y1="140" x2="98" y2="140" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" />
              ) : (
                <path d="M76 136 Q90 151 104 136" stroke="#ffffff" strokeWidth="2.9" fill="none" strokeLinecap="round" />
              )}
            </g>
          </g>
        </svg>

        <div className="nh-agent-hud nh-num">
          <div>{hudLines[0]}</div>
          <div>{hudLines[1]}</div>
          <div>{hudLines[2]}</div>
        </div>
      </div>
      <div className={`nh-agent-pill ${isExec ? "nh-agent-pill-exec" : ""}`}>● {statusText}</div>
    </button>
  );
});

const CONDUIT_PATHS: ReadonlyArray<{
  id: string;
  d: string;
  color: string;
  width: number;
  dur: string;
  delay: string;
  dash?: boolean;
  reverse?: boolean;
  photon?: "cyan" | "teal";
}> = [
  // Top Wall -> Left Hero Agent
  { id: "t-l1", d: "M 278 -10 C 284 52, 342 64, 382 126", color: "#38bdf8", width: 2.5, dur: "2.4s", delay: "0s", photon: "cyan" },
  { id: "t-l2", d: "M 298 -10 C 306 48, 358 58, 396 124", color: "#7dd3fc", width: 1.3, dur: "2.9s", delay: "0.8s", dash: true },
  { id: "l-t1", d: "M 426 126 C 454 54, 526 48, 548 -10", color: "#2dd4bf", width: 2.1, dur: "2.6s", delay: "0.3s", reverse: true, photon: "teal" },

  // Left 4 Telemetry Cards -> Left Hero Agent
  { id: "a1-l", d: "M 248 56 C 296 56, 316 176, 354 202", color: "#22d3ee", width: 2.1, dur: "2.2s", delay: "0.2s", photon: "teal" },
  { id: "a2-l", d: "M 248 180 C 296 180, 314 220, 350 230", color: "#2dd4bf", width: 2.3, dur: "1.9s", delay: "0.7s", photon: "cyan" },
  { id: "a3-l", d: "M 248 318 C 296 318, 318 268, 352 258", color: "#38bdf8", width: 2.1, dur: "2.5s", delay: "1.1s", photon: "cyan" },
  { id: "a4-l", d: "M 248 440 C 310 440, 328 308, 362 284", color: "#22d3ee", width: 1.9, dur: "2.8s", delay: "0.4s", photon: "teal" },

  // Left Hero Agent -> Center-Left 3 Cards
  { id: "l-c1", d: "M 454 198 C 492 182, 496 76, 528 76", color: "#2dd4bf", width: 2.2, dur: "2.1s", delay: "0.1s", photon: "teal" },
  { id: "l-c2", d: "M 462 242 C 492 242, 498 238, 528 238", color: "#38bdf8", width: 2.6, dur: "1.7s", delay: "0.5s", photon: "cyan" },
  { id: "l-c3", d: "M 454 286 C 492 312, 496 404, 528 404", color: "#22d3ee", width: 2.1, dur: "2.4s", delay: "0.9s", photon: "cyan" },

  // Center Synergy Bridge (Center-Left <-> Center-Right)
  { id: "br-1", d: "M 780 236 L 902 236", color: "#5eead4", width: 3.0, dur: "1.4s", delay: "0s", photon: "teal" },
  { id: "br-2", d: "M 780 246 L 902 246", color: "#38bdf8", width: 1.7, dur: "1.9s", delay: "0.4s", dash: true, reverse: true },
  { id: "br-3", d: "M 780 226 L 902 226", color: "#38bdf8", width: 1.4, dur: "2.1s", delay: "0.7s", dash: true },

  // Lower Long Feedback Highway (Left Agent <-> Right Agent)
  { id: "hw-1", d: "M 412 346 C 446 496, 520 500, 841 500 C 1162 500, 1236 496, 1270 346", color: "#38bdf8", width: 2.4, dur: "3.6s", delay: "0.2s", photon: "teal" },
  { id: "hw-2", d: "M 422 346 C 456 488, 528 492, 841 492 C 1154 492, 1226 488, 1260 346", color: "#7dd3fc", width: 1.2, dur: "4.2s", delay: "1.4s", dash: true, reverse: true, photon: "cyan" },

  // Center-Right -> Right Hero Agent
  { id: "c1-r", d: "M 1154 84 C 1188 84, 1192 190, 1228 202", color: "#38bdf8", width: 2.2, dur: "2.2s", delay: "0.3s", photon: "cyan" },
  { id: "c2-r", d: "M 1154 240 C 1186 240, 1194 242, 1224 242", color: "#2dd4bf", width: 2.6, dur: "1.7s", delay: "0.6s", photon: "teal" },
  { id: "c3-r", d: "M 1154 390 C 1190 390, 1196 298, 1228 284", color: "#60a5fa", width: 2.2, dur: "2.3s", delay: "1.0s", photon: "cyan" },

  // Top Wall <-> Right Hero Agent
  { id: "t-r1", d: "M 1126 -10 C 1146 52, 1218 66, 1252 126", color: "#38bdf8", width: 2.2, dur: "2.4s", delay: "0.2s", photon: "cyan" },
  { id: "r-t1", d: "M 1280 124 C 1280 50, 1280 28, 1280 -10", color: "#2dd4bf", width: 2.1, dur: "2.1s", delay: "0.9s", reverse: true, photon: "teal" },
  { id: "t-r2", d: "M 1308 126 C 1346 56, 1412 50, 1434 -10", color: "#60a5fa", width: 2.2, dur: "2.5s", delay: "0.5s", photon: "cyan" },

  // Right Hero Agent -> Right 3 Monitoring Cards
  { id: "r-e1", d: "M 1344 204 C 1380 188, 1386 84, 1432 84", color: "#38bdf8", width: 2.2, dur: "2.1s", delay: "0.4s", photon: "cyan" },
  { id: "r-e2", d: "M 1350 244 C 1384 244, 1394 246, 1432 246", color: "#2dd4bf", width: 2.5, dur: "1.8s", delay: "0.1s", photon: "teal" },
  { id: "r-e3", d: "M 1344 286 C 1384 308, 1390 416, 1432 416", color: "#60a5fa", width: 2.3, dur: "2.4s", delay: "0.8s", photon: "cyan" },
];

export const NeuralFlowConduits = memo(function NeuralFlowConduits({
  animated,
  zh,
}: {
  animated: boolean;
  zh: boolean;
}) {
  const uid = useId();
  return (
    <>
      <svg className="nh-flow-svg" viewBox="0 0 1682 510" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <filter id={`${uid}-glow`} x="-25%" y="-25%" width="150%" height="150%">
            <feGaussianBlur stdDeviation="3.4" result="b1" />
            <feMerge>
              <feMergeNode in="b1" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <radialGradient id={`${uid}-p-cyan`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="42%" stopColor="#7dd3fc" />
            <stop offset="100%" stopColor="#0ea5e9" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${uid}-p-teal`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="42%" stopColor="#5eead4" />
            <stop offset="100%" stopColor="#14b8a6" stopOpacity="0" />
          </radialGradient>
        </defs>

        <g fill="none" filter={`url(#${uid}-glow)`}>
          {CONDUIT_PATHS.map((p) => (
            <g key={p.id}>
              <path d={p.d} stroke={p.color} strokeWidth={p.width} opacity="0.46" />
              <path
                d={p.d}
                stroke={p.color}
                strokeWidth={Math.max(1.2, p.width * 0.72)}
                strokeDasharray={p.dash ? "10 8" : "18 14"}
                opacity="0.92"
                className={p.reverse ? "nh-conduit-flow-rev" : p.dash ? "nh-conduit-flow-slow" : "nh-conduit-flow"}
              />
            </g>
          ))}
        </g>

        {animated && (
          <g>
            {CONDUIT_PATHS.filter((p) => p.photon).map((p) => (
              <circle
                key={`${p.id}-dot`}
                r="6.2"
                fill={`url(#${uid}-p-${p.photon})`}
              >
                <animateMotion
                  dur={p.dur}
                  begin={p.delay}
                  repeatCount="indefinite"
                  path={p.d}
                  keyPoints={p.reverse ? "1;0" : "0;1"}
                  keyTimes="0;1"
                  calcMode="linear"
                />
              </circle>
            ))}
          </g>
        )}
      </svg>

      <div className="nh-flow-labels" aria-hidden="true">
        <div className="nh-fl-pill" style={{ left: "16.0%", top: "4px" }}>
          {zh ? "行情数据流 →" : "Market Flow →"}
        </div>
        <div className="nh-fl-pill" style={{ left: "25.4%", top: "4px" }}>
          {zh ? "反馈闭环 ↑" : "Feedback ↑"}
        </div>
        <div className="nh-fl-pill nh-fl-pill-core" style={{ left: "50%", transform: "translateX(-50%)", top: "36%" }}>
          {zh ? <>双智能体协同链路<br />决策闭环</> : <>Dual-Agent Synergy<br />Decision Loop</>}
        </div>
        <div className="nh-fl-pill" style={{ left: "50%", transform: "translateX(-50%)", top: "51%" }}>
          {zh ? "实时流转 & 指令" : "Live Data & Orders"}
        </div>
        <div className="nh-fl-pill" style={{ left: "50%", transform: "translateX(-50%)", bottom: "0px" }}>
          {zh ? "实时特征提取 · 反馈闭环 →" : "Feature Extraction · Loop →"}
        </div>
        <div className="nh-fl-pill" style={{ left: "69.2%", top: "4px" }}>
          {zh ? "订单流注入 →" : "Orderflow →"}
        </div>
        <div className="nh-fl-pill" style={{ left: "78.4%", top: "4px" }}>
          {zh ? "策略指令下达 →" : "Strategy Cmd →"}
        </div>
        <div className="nh-fl-pill" style={{ left: "78.4%", bottom: "28px" }}>
          {zh ? "风控校验流 →" : "Risk Guard →"}
        </div>
      </div>
    </>
  );
});
