import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Camera,
  Footprints,
  Hand,
  Maximize2,
  Minimize2,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ShieldAlert,
  TrendingUp,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  applyVisualPreset,
  createInitialSnapshot,
  formatTimeShort,
  getEffectiveVisualState,
  type AgentRoleId,
  type AgentState,
  type ChartFeedKey,
  type OfficeEvent,
  type OfficeSnapshot,
  type VisualStatusPreset,
} from './officeState';
import { OfficeSceneController, type CameraPreset, type SceneTelemetry } from './scene/OfficeScene';
import { AgentAvatarSvg } from './components/AgentAvatarSvg';

const PRESET_LIST: Array<{ key: VisualStatusPreset; label: string }> = [
  { key: 'normal', label: '正常' },
  { key: 'watching', label: '观察' },
  { key: 'thinking', label: '思考' },
  { key: 'syncing', label: '同步' },
  { key: 'executing', label: '执行' },
  { key: 'profit', label: '盈利' },
  { key: 'loss', label: '亏损' },
  { key: 'warning', label: '预警' },
  { key: 'error', label: '异常' },
  { key: 'sleeping', label: '休眠' },
  { key: 'offline', label: '离线' },
];

const FEED_OPTIONS: Array<{ key: ChartFeedKey; label: string }> = [
  { key: 'BTC-15m', label: 'BTC 15m' },
  { key: 'BTC-1h', label: 'BTC 1h' },
  { key: 'ETH-15m', label: 'ETH 15m' },
  { key: 'SOL-15m', label: 'SOL 15m' },
];

function agentMetricsSummary(agent: AgentState): Array<{ k: string; v: string }> {
  const m = agent.metrics;
  switch (agent.roleId) {
    case 'market':
      return [
        { k: '市场趋势', v: m.trend ?? '—' },
        { k: '趋势强度', v: m.strength !== undefined ? String(m.strength) : '—' },
        { k: 'RSI (14)', v: m.rsi ?? '—' },
        { k: '支撑 / 阻力', v: `${m.support ?? '—'} / ${m.resistance ?? '—'}` },
      ];
    case 'strategy':
      return [
        { k: '模拟回测收益', v: m.backtestReturn ?? '—' },
        { k: '夏普比率', v: m.sharpe ?? '—' },
        { k: '最大回撤', v: m.maxDrawdown ?? '—' },
        { k: '策略胜率', v: m.winRate ?? '—' },
      ];
    case 'data':
      return [
        { k: '行情延迟', v: m.latencyMs !== undefined ? `${m.latencyMs} ms` : '—' },
        { k: '数据源状态', v: `${(m.syncItems ?? []).filter((x) => x.ok).length}/4 已同步` },
      ];
    case 'risk':
      return [
        { k: '风险等级', v: m.riskGrade ?? '—' },
        { k: '持仓集中度', v: m.concentration ?? '—' },
        { k: '杠杆水平', v: m.leverage ?? '—' },
        { k: '拦截状态', v: m.drawdownAlert ?? '—' },
      ];
    case 'alpha':
      return [
        { k: '系统协同率', v: m.collabRate !== undefined ? `${m.collabRate}%` : '—' },
        { k: '在线节点', v: '6 / 6' },
      ];
    case 'execution':
      return [
        { k: '累计模拟成交', v: m.fillsCount !== undefined ? `${m.fillsCount} 笔` : '—' },
        { k: '最近订单状态', v: m.orders?.[0]?.status ?? '—' },
      ];
  }
}

export function App() {
  const [snapshot, setSnapshot] = useState<OfficeSnapshot>(() => createInitialSnapshot());
  const [selectedAgentId, setSelectedAgentId] = useState<AgentRoleId | null>(null);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('overview');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [webglError, setWebglError] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<SceneTelemetry>({
    fps: 60,
    drawCalls: 0,
    triangles: 0,
    zoomPct: 100,
  });

  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<OfficeSceneController | null>(null);
  const timersRef = useRef<number[]>([]);
  const eventSeqRef = useRef(100);
  const heartbeatTickRef = useRef(0);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const clearSimulationTimers = useCallback(() => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
  }, []);

  const scheduleStep = useCallback((ms: number, fn: () => void) => {
    const id = window.setTimeout(fn, ms);
    timersRef.current.push(id);
  }, []);

  const pushEvent = useCallback(
    (
      prev: OfficeSnapshot,
      agentId: AgentRoleId,
      type: string,
      resultTag: string,
      tone: OfficeEvent['tone'],
      message: string,
      relatedAgentId?: AgentRoleId,
    ): OfficeEvent[] => {
      eventSeqRef.current += 1;
      const evt: OfficeEvent = {
        id: `evt-${Date.now()}-${eventSeqRef.current}`,
        occurredAt: Date.now(),
        type,
        agentId,
        relatedAgentId,
        resultTag,
        tone,
        message,
      };
      return [evt, ...prev.events].slice(0, 40);
    },
    [],
  );

  // Mount Three.js scene once
  useEffect(() => {
    const host = canvasHostRef.current;
    if (!host) return;

    let ctrl: OfficeSceneController | null = null;
    try {
      ctrl = new OfficeSceneController({
        container: host,
        snapshot: snapshotRef.current,
        onSelectAgent: (id) => {
          setSelectedAgentId(id);
        },
        onTelemetry: (t) => setTelemetry(t),
      });
      sceneRef.current = ctrl;
    } catch (err) {
      setWebglError(err instanceof Error ? err.message : 'WebGL 初始化失败');
    }

    return () => {
      clearSimulationTimers();
      ctrl?.dispose();
      sceneRef.current = null;
    };
  }, [clearSimulationTimers]);

  // Sync state snapshot into Three.js textures
  useEffect(() => {
    sceneRef.current?.syncSnapshot(snapshot);
  }, [snapshot]);

  useEffect(() => {
    sceneRef.current?.setSelectedAgent(selectedAgentId);
  }, [selectedAgentId]);

  // Keyboard Escape closes drawers; fullscreen listener
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedAgentId(null);
        setEventsOpen(false);
      }
    };
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('fullscreenchange', onFsChange);
    };
  }, []);

  // High-frequency live market data stream + autonomous ambient collaboration beam pulses!
  useEffect(() => {
    const ambientRoutes: Array<[AgentRoleId, AgentRoleId, string, string]> = [
      ['data', 'market', 'DATA→MKT', '多源 K 线写入 GBrain 并推送行情分析'],
      ['market', 'strategy', 'MKT→STR', 'BTC/ETH 量价结构特征传入策略研究'],
      ['strategy', 'risk', 'STR→RSK', '策略仓位权重提交风控敞口校验'],
      ['risk', 'alpha', 'RSK→ALP', '敞口集中度 28.6% 实时汇报总控'],
      ['alpha', 'execution', 'ALP→EXE', '路由健康度 100% · 执行待命心跳'],
      ['execution', 'data', 'EXE→DB', '订单簿滑点采样回写中心粒子库'],
    ];

    const interval = window.setInterval(() => {
      if (document.hidden) return;
      heartbeatTickRef.current += 1;
      const tick = heartbeatTickRef.current;

      // Every 3 ticks (~2.8s), emit a live collaboration beam + DB particle surge when no scripted flow is running
      if (timersRef.current.length === 0 && tick % 3 === 1) {
        const route = ambientRoutes[Math.floor(tick / 3) % ambientRoutes.length];
        sceneRef.current?.emitCollaborationBeam(route[0], route[1], { duration: 1.85 });
        sceneRef.current?.surgeDatabaseLink(route[0], 2000);
      } else if (tick % 2 === 0) {
        const roles: AgentRoleId[] = ['data', 'market', 'strategy', 'risk', 'alpha', 'execution'];
        sceneRef.current?.surgeDatabaseLink(roles[tick % roles.length], 1500);
      }

      setSnapshot((prev) => {
        const btcDelta = Math.sin(tick * 0.85) * 22.5 + Math.cos(tick * 0.37) * 11.4;
        const ethDelta = Math.cos(tick * 0.72) * 1.85;
        const solDelta = Math.sin(tick * 0.63) * 0.19;
        const deltas = [
          btcDelta,
          ethDelta,
          solDelta,
          Math.sin(tick * 0.5) * 0.35,
          0.0024 * Math.cos(tick),
          0.0005 * Math.sin(tick),
        ];

        const pairs = prev.pairs.map((p, idx) => {
          const nextPrice = Math.max(0.01, +(p.price + (deltas[idx] ?? 0)).toFixed(p.decimals));
          return { ...p, price: nextPrice };
        });

        const candlesByFeed = { ...prev.candlesByFeed };
        const updateLast = (feed: ChartFeedKey, nextPrice: number) => {
          const arr = candlesByFeed[feed].slice();
          const last = { ...arr[arr.length - 1] };
          last.c = nextPrice;
          last.h = Math.max(last.h, nextPrice);
          last.l = Math.min(last.l, nextPrice);
          last.v = Math.min(95, Math.max(18, last.v + (tick % 3 === 0 ? 2 : -1)));
          arr[arr.length - 1] = last;
          candlesByFeed[feed] = arr;
        };
        updateLast('BTC-15m', pairs[0].price);
        updateLast('BTC-1h', pairs[0].price);
        updateLast('ETH-15m', pairs[1].price);
        updateLast('SOL-15m', pairs[2].price);

        const positions = prev.positions.map((pos) => {
          const matched = pairs.find((p) => p.symbol.startsWith(pos.coin));
          if (!matched) return pos;
          return { ...pos, valueUsdt: +(pos.qty * matched.price).toFixed(2) };
        });

        // Push a fresh real-time data stream item onto the panoramic wall ticker!
        const route = ambientRoutes[tick % ambientRoutes.length];
        const freshItem =
          tick % 2 === 0
            ? {
                time: formatTimeShort(Date.now()),
                tag: btcDelta >= 0 ? 'BTC BUY' : 'BTC SELL',
                text: `${btcDelta >= 0 ? '+' : '-'}${(0.04 + (tick % 7) * 0.03).toFixed(3)} BTC @ ${pairs[0].price.toFixed(2)}`,
                tone: (btcDelta >= 0 ? 'up' : 'down') as 'up' | 'down',
              }
            : {
                time: formatTimeShort(Date.now()),
                tag: route[2],
                text: route[3],
                tone: 'info' as const,
              };

        const liveStream = [freshItem, ...prev.liveStream].slice(0, 8);

        // Gently vary Data agent throughput bars so floating screen feels alive too
        const agents = prev.agents.map((a) => {
          if (a.roleId !== 'data') return a;
          const nextBars = (a.metrics.throughputBars ?? [50, 70, 60, 80, 72, 88, 65, 78, 74, 82, 69, 85]).slice(1);
          nextBars.push(Math.round(54 + Math.abs(Math.sin(tick * 0.9)) * 42));
          return {
            ...a,
            metrics: { ...a.metrics, throughputBars: nextBars, latencyMs: 9 + (tick % 5) },
          };
        });

        return {
          ...prev,
          asOf: Date.now(),
          streamTick: prev.streamTick + 1,
          liveStream,
          pairs,
          candlesByFeed,
          positions,
          agents,
        };
      });
    }, 950);
    return () => window.clearInterval(interval);
  }, []);

  const updateAgent = useCallback(
    (id: AgentRoleId, updater: (a: AgentState) => AgentState) => {
      setSnapshot((prev) => ({
        ...prev,
        asOf: Date.now(),
        agents: prev.agents.map((a) => (a.agentId === id ? updater(a) : a)),
      }));
    },
    [],
  );

  // Full Reset
  const handleResetDemo = useCallback(() => {
    clearSimulationTimers();
    sceneRef.current?.resetAllMotions();
    sceneRef.current?.resetCamera();
    setCameraPreset('overview');
    setSnapshot(createInitialSnapshot());
  }, [clearSimulationTimers]);

  // --------------------------------------------------------------------------
  // Simulation Chain 1: Realistic 8-step BTC Signal -> Risk Approve -> Fill
  // --------------------------------------------------------------------------
  const runTradeSuccessFlow = useCallback(() => {
    clearSimulationTimers();
    setEventsOpen(true);

    const mutate = (fn: (prev: OfficeSnapshot) => OfficeSnapshot) => {
      setSnapshot((prev) => fn(prev));
    };

    // 0.0s: Data quote update -> beam to Market + DB surge
    scheduleStep(60, () => {
      sceneRef.current?.triggerAgentAction('data', 'touch');
      sceneRef.current?.surgeDatabaseLink('data', 2400);
      sceneRef.current?.emitCollaborationBeam('data', 'market', { duration: 1.75 });
      mutate((prev) => {
        const now = Date.now();
        const btcCandles = prev.candlesByFeed['BTC-15m'].slice();
        const last = btcCandles[btcCandles.length - 1];
        const nextOpen = last.c;
        const nextClose = +(nextOpen + 235.4).toFixed(2);
        btcCandles.shift();
        btcCandles.push({
          time: '12:15',
          o: nextOpen,
          h: +(nextClose + 95).toFixed(2),
          l: +(nextOpen - 45).toFixed(2),
          c: nextClose,
          v: 68,
        });
        const pairs = prev.pairs.map((p, i) =>
          i === 0 ? { ...p, price: nextClose, changePct: +(p.changePct + 0.24).toFixed(2) } : p,
        );
        return {
          ...prev,
          asOf: now,
          activeFeed: 'BTC-15m',
          systemBadge: { text: '模拟交易链协作中', tone: 'active' },
          pairs,
          candlesByFeed: { ...prev.candlesByFeed, 'BTC-15m': btcCandles },
          agents: prev.agents.map((a) =>
            a.agentId === 'data'
              ? {
                  ...a,
                  runtime: 'syncing',
                  highlightUntil: now + 2200,
                  updatedAt: now,
                  task: { id: 'sim-d1', title: '同步 BTC/USDT 15m 放量新 K 线', detail: `最新价 ${nextClose.toFixed(2)} 已写入全景行情幕` },
                  metrics: { ...a.metrics, latencyMs: 9, throughputBars: [68, 84, 79, 95, 88, 96, 82, 74, 91, 86, 93, 98] },
                }
              : a,
          ),
          events: pushEvent(prev, 'data', 'quote.updated', '已同步', 'info', `采集到模拟 BTC/USDT 放量阳线（${nextClose.toFixed(2)}），巨幕与工位已同步。`, 'market'),
        };
      });
    });

    // 1.5s: Market signal detected -> beam to Strategy
    scheduleStep(1500, () => {
      sceneRef.current?.triggerAgentAction('market', 'touch');
      sceneRef.current?.surgeDatabaseLink('market', 2200);
      sceneRef.current?.emitCollaborationBeam('market', 'strategy', { duration: 1.75 });
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          agents: prev.agents.map((a) => {
            if (a.agentId === 'data') return { ...a, runtime: 'idle', updatedAt: now };
            if (a.agentId === 'market') {
              return {
                ...a,
                runtime: 'watching',
                highlightUntil: now + 2200,
                updatedAt: now,
                task: { id: 'sim-m1', title: '发现 BTC/USDT 多头突破候选信号', detail: '趋势强度升至 79，RSI 69.4，移交策略研究校验' },
                metrics: {
                  ...a.metrics,
                  trend: '强势突破',
                  strength: 79,
                  rsi: '69.4',
                  signals: 3,
                  miniSeries: [46, 49, 53, 55, 61, 59, 66, 68, 72, 71, 77, 81, 84, 88, 92],
                },
              };
            }
            return a;
          }),
          events: pushEvent(prev, 'market', 'signal.detected', '候选信号', 'info', '识别 BTC/USDT 15m 多头放量结构（强度 79），移交策略研究验证。', 'strategy'),
        };
      });
    });

    // 3.0s: Strategy verification & plan submitted -> beam to Risk
    scheduleStep(3000, () => {
      sceneRef.current?.triggerAgentAction('strategy', 'touch');
      sceneRef.current?.surgeDatabaseLink('strategy', 2200);
      sceneRef.current?.emitCollaborationBeam('strategy', 'risk', { duration: 1.75 });
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          agents: prev.agents.map((a) => {
            if (a.agentId === 'market') return { ...a, runtime: 'idle', updatedAt: now };
            if (a.agentId === 'strategy') {
              return {
                ...a,
                runtime: 'thinking',
                highlightUntil: now + 2200,
                updatedAt: now,
                task: { id: 'sim-s1', title: 'Alpha-v4 验证通过 · 提交 0.15 BTC 计划', detail: '预期胜率 69.2%，提交风险控制审核敞口', progress: 94 },
                metrics: { ...a.metrics, winRate: '69.2%', sharpe: '1.96' },
              };
            }
            return a;
          }),
          events: pushEvent(prev, 'strategy', 'plan.submitted', '待风控审核', 'info', 'Alpha-v4 多因子校验通过，生成 0.1500 BTC 买入计划并提交风控审核。', 'risk'),
        };
      });
    });

    // 4.5s: Risk approval -> beam to Execution
    scheduleStep(4500, () => {
      sceneRef.current?.triggerAgentAction('risk', 'touch');
      sceneRef.current?.surgeDatabaseLink('risk', 2200);
      sceneRef.current?.emitCollaborationBeam('risk', 'execution', { duration: 1.75, colorOverride: '#4ade80' });
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          riskOverview: { grade: '低', concentration: '31.2%', leverage: '1.9x', tone: 'ok' },
          agents: prev.agents.map((a) => {
            if (a.agentId === 'strategy') return { ...a, runtime: 'idle', updatedAt: now };
            if (a.agentId === 'risk') {
              return {
                ...a,
                runtime: 'executing',
                risk: 'normal',
                highlightUntil: now + 2200,
                updatedAt: now,
                task: { id: 'sim-r1', title: '审核放行 · 敞口与杠杆合规', detail: '模拟成交后集中度 31.2% ≤ 45%，杠杆 1.9x ≤ 2.5x' },
                metrics: { ...a.metrics, riskGrade: '低', concentration: '31.2%', leverage: '1.9x', drawdownAlert: '审核通过', riskScore: 31 },
              };
            }
            return a;
          }),
          events: pushEvent(prev, 'risk', 'risk.approved', '审核放行', 'success', '风控审核通过：预计集中度 31.2%、杠杆 1.9x 在安全阈值内，放行至交易执行。', 'execution'),
        };
      });
    });

    // 6.0s: Execution order submitted (NOT filled yet!)
    scheduleStep(6000, () => {
      sceneRef.current?.triggerAgentAction('execution', 'touch');
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          agents: prev.agents.map((a) => {
            if (a.agentId === 'risk') return { ...a, runtime: 'watching', updatedAt: now };
            if (a.agentId === 'execution') {
              return {
                ...a,
                runtime: 'executing',
                highlightUntil: now + 3600,
                updatedAt: now,
                task: { id: 'sim-e1', title: '提交 BTC/USDT 0.1500 模拟买单', detail: '订单已提交等待撮合确认（尚未成交）' },
                metrics: {
                  ...a.metrics,
                  orders: [
                    { pair: 'BTC/USDT', side: '买入', qty: '0.1500', status: '已提交', tone: 'pending' },
                    { pair: 'ETH/USDT', side: '买入', qty: '2.0000', status: '已成交', tone: 'ok' },
                    { pair: 'SOL/USDT', side: '卖出', qty: '10.000', status: '已成交', tone: 'ok' },
                  ],
                },
              };
            }
            return a;
          }),
          events: pushEvent(prev, 'execution', 'order.submitted', '已提交', 'info', '模拟订单 ORD-9421 已提交：买入 0.1500 BTC/USDT（待撮合确认）。'),
        };
      });
    });

    // 7.4s: Execution partial fill
    scheduleStep(7400, () => {
      sceneRef.current?.triggerAgentAction('execution', 'touch');
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          agents: prev.agents.map((a) =>
            a.agentId === 'execution'
              ? {
                  ...a,
                  runtime: 'executing',
                  updatedAt: now,
                  task: { id: 'sim-e2', title: '部分成交 0.0900 / 0.1500 BTC', detail: '撮合引擎已接受订单并回报首批成交' },
                  metrics: {
                    ...a.metrics,
                    orders: [
                      { pair: 'BTC/USDT', side: '买入', qty: '0.1500', status: '部分成交 60%', tone: 'pending' },
                      { pair: 'ETH/USDT', side: '买入', qty: '2.0000', status: '已成交', tone: 'ok' },
                      { pair: 'SOL/USDT', side: '卖出', qty: '10.000', status: '已成交', tone: 'ok' },
                    ],
                  },
                }
              : a,
          ),
          events: pushEvent(prev, 'execution', 'order.partial', '部分成交', 'info', '订单 ORD-9421 已被接受并部分成交 0.0900 BTC（60%）。'),
        };
      });
    });

    // 8.8s: Order fully filled -> beam to Alpha + DB write surge
    scheduleStep(8800, () => {
      sceneRef.current?.triggerAgentAction('execution', 'touch');
      sceneRef.current?.surgeDatabaseLink('execution', 2500);
      sceneRef.current?.emitCollaborationBeam('execution', 'alpha', { duration: 1.8, colorOverride: '#A3E635' });
      mutate((prev) => {
        const now = Date.now();
        const btcPrice = prev.pairs[0].price;
        const positions = prev.positions.map((pos) => {
          if (pos.coin !== 'BTC') return pos;
          const nextQty = +(pos.qty + 0.15).toFixed(4);
          return { ...pos, qty: nextQty, valueUsdt: +(nextQty * btcPrice).toFixed(2) };
        });
        return {
          ...prev,
          asOf: now,
          positions,
          orderFlow: { buyLabel: '6,857.12 万', sellLabel: '6,297.81 万', netLabel: '+559.31 万', netPositive: true },
          agents: prev.agents.map((a) =>
            a.agentId === 'execution'
              ? {
                  ...a,
                  runtime: 'idle',
                  highlightUntil: now + 1800,
                  updatedAt: now,
                  task: { id: 'sim-e3', title: '订单完全成交 · 已更新持仓', detail: '0.1500 BTC 全部成交，未虚增买单即刻利润' },
                  metrics: {
                    ...a.metrics,
                    fillsCount: (a.metrics.fillsCount ?? 14) + 1,
                    orders: [
                      { pair: 'BTC/USDT', side: '买入', qty: '0.1500', status: '已成交', tone: 'ok' },
                      { pair: 'ETH/USDT', side: '买入', qty: '2.0000', status: '已成交', tone: 'ok' },
                      { pair: 'SOL/USDT', side: '卖出', qty: '10.000', status: '已成交', tone: 'ok' },
                    ],
                  },
                }
              : a,
          ),
          events: pushEvent(prev, 'execution', 'order.filled', '已成交', 'success', `订单 ORD-9421 完全成交（0.1500 BTC @ ${btcPrice.toFixed(2)}），巨幕持仓数量已同步更新。`, 'alpha'),
        };
      });
    });

    // 10.2s: Alpha archive & standby
    scheduleStep(10200, () => {
      timersRef.current = [];
      sceneRef.current?.triggerAgentAction('alpha', 'touch');
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          systemBadge: { text: '六节点协同待机', tone: 'normal' },
          agents: prev.agents.map((a) =>
            a.agentId === 'alpha'
              ? {
                  ...a,
                  runtime: 'idle',
                  highlightUntil: now + 2200,
                  updatedAt: now,
                  task: { id: 'sim-a1', title: 'BTC 模拟成交闭环已归档', detail: '数据→信号→策略→风控→执行全链路一致完成' },
                }
              : a,
          ),
          events: pushEvent(prev, 'alpha', 'task.completed', '已归档', 'success', '总控调度已归档本次 BTC 模拟成交闭环，全部节点回到正常监控。'),
        };
      });
    });
  }, [clearSimulationTimers, pushEvent, scheduleStep]);

  // --------------------------------------------------------------------------
  // Simulation Chain 2: Risk Interception (Execution remains untouched!)
  // --------------------------------------------------------------------------
  const runRiskInterceptFlow = useCallback(() => {
    clearSimulationTimers();
    setEventsOpen(true);

    const mutate = (fn: (prev: OfficeSnapshot) => OfficeSnapshot) => {
      setSnapshot((prev) => fn(prev));
    };

    scheduleStep(60, () => {
      sceneRef.current?.triggerAgentAction('market', 'touch');
      sceneRef.current?.surgeDatabaseLink('market', 2200);
      sceneRef.current?.emitCollaborationBeam('market', 'strategy', { duration: 1.7, colorOverride: '#fb923c' });
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          activeFeed: 'SOL-15m',
          systemBadge: { text: '风控审查触发', tone: 'warn' },
          agents: prev.agents.map((a) =>
            a.agentId === 'market'
              ? {
                  ...a,
                  runtime: 'watching',
                  highlightUntil: now + 2000,
                  updatedAt: now,
                  task: { id: 'rsk-m1', title: '监测到 SOL/USDT 短时剧烈波动', detail: '波动率突增，推送高波动候选信号' },
                }
              : a,
          ),
          events: pushEvent(prev, 'market', 'signal.volatile', '高波动信号', 'warning', '检测到 SOL/USDT 短时拉升与高波动，提交策略研究评估。', 'strategy'),
        };
      });
    });

    scheduleStep(1500, () => {
      sceneRef.current?.triggerAgentAction('strategy', 'touch');
      sceneRef.current?.surgeDatabaseLink('strategy', 2200);
      sceneRef.current?.emitCollaborationBeam('strategy', 'risk', { duration: 1.75, colorOverride: '#fb923c' });
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          agents: prev.agents.map((a) => {
            if (a.agentId === 'market') return { ...a, runtime: 'idle', updatedAt: now };
            if (a.agentId === 'strategy') {
              return {
                ...a,
                runtime: 'thinking',
                highlightUntil: now + 2000,
                updatedAt: now,
                task: { id: 'rsk-s1', title: '申请 3.4x 高杠杆追涨计划', detail: '集中度将升至 68.4%，等待风控判定' },
              };
            }
            return a;
          }),
          events: pushEvent(prev, 'strategy', 'plan.submitted', '高杠杆申请', 'warning', '策略研究提交激进追涨方案（申请杠杆 3.4x / 预计集中度 68.4%）。', 'risk'),
        };
      });
    });

    scheduleStep(3100, () => {
      sceneRef.current?.triggerAgentAction('risk', 'touch');
      sceneRef.current?.surgeDatabaseLink('risk', 3200);
      sceneRef.current?.emitCollaborationBeam('risk', 'alpha', { duration: 1.9, colorOverride: '#f87171' });
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          systemBadge: { text: '风控拦截 · 已阻断执行', tone: 'warn' },
          riskOverview: { grade: '高危拦截', concentration: '68.4% (超限)', leverage: '3.4x (超限)', tone: 'danger' },
          agents: prev.agents.map((a) => {
            if (a.agentId === 'strategy') return { ...a, runtime: 'idle', updatedAt: now };
            if (a.agentId === 'risk') {
              return {
                ...a,
                runtime: 'watching',
                risk: 'danger',
                highlightUntil: now + 5000,
                updatedAt: now,
                task: { id: 'rsk-r1', title: '已强制拦截 · 超出示例风控阈值', detail: '拒绝理由：杠杆 3.4x > 2.5x，单币集中度 68.4% > 45%' },
                metrics: { ...a.metrics, riskGrade: '高危', concentration: '68.4%', leverage: '3.4x', drawdownAlert: '已强制拦截', riskScore: 91 },
              };
            }
            return a;
          }),
          events: pushEvent(prev, 'risk', 'risk.blocked', '已拦截', 'danger', '风控强制拦截：拟申请 3.4x 杠杆及 68.4% 集中度超限，已阻断下单，交易执行节点未触发！', 'alpha'),
        };
      });
    });

    scheduleStep(4700, () => {
      timersRef.current = [];
      sceneRef.current?.triggerAgentAction('alpha', 'touch');
      mutate((prev) => {
        const now = Date.now();
        return {
          ...prev,
          asOf: now,
          agents: prev.agents.map((a) =>
            a.agentId === 'alpha'
              ? {
                  ...a,
                  runtime: 'executing',
                  highlightUntil: now + 2600,
                  updatedAt: now,
                  task: { id: 'rsk-a1', title: '已归档风控拦截事件', detail: '流程终止，未产生订单或持仓变化；预警保持待人工解除' },
                  metrics: {
                    ...a.metrics,
                    coordItems: [
                      { label: '策略调度', status: '已拦截', ok: false },
                      { label: '仓位管理', status: '受保护', ok: true },
                      { label: '风险联动', status: '拦截生效', ok: true },
                      { label: '执行监控', status: '未触发', ok: true },
                    ],
                  },
                }
              : a,
          ),
          events: pushEvent(prev, 'alpha', 'incident.archived', '流程终止', 'warning', '总控调度已归档拦截记录：交易执行未触发，无订单/持仓变更（风控告警保持直至重置）。'),
        };
      });
    });
  }, [clearSimulationTimers, pushEvent, scheduleStep]);

  const [stateShowcaseIdx, setStateShowcaseIdx] = useState(0);

  // Cycle curated multi-agent state showcases from the design specification!
  const handleCycleAgentStates = useCallback(() => {
    const scenes: Array<{
      label: string;
      map: Record<AgentRoleId, VisualStatusPreset>;
    }> = [
      {
        label: '六态实景（观察/思考/同步/预警/盈利/执行）',
        map: {
          market: 'watching',
          strategy: 'thinking',
          data: 'syncing',
          risk: 'warning',
          alpha: 'profit',
          execution: 'executing',
        },
      },
      {
        label: '盈亏与异常对比（盈利/亏损/异常/预警/思考/正常）',
        map: {
          market: 'profit',
          strategy: 'loss',
          data: 'error',
          risk: 'warning',
          alpha: 'thinking',
          execution: 'normal',
        },
      },
      {
        label: '休眠与离线演示（休眠/离线/同步/执行/正常/观察）',
        map: {
          market: 'sleeping',
          strategy: 'offline',
          data: 'syncing',
          risk: 'normal',
          alpha: 'watching',
          execution: 'executing',
        },
      },
    ];

    const nextIdx = (stateShowcaseIdx + 1) % scenes.length;
    setStateShowcaseIdx(nextIdx);
    const chosen = scenes[nextIdx];
    setSnapshot((prev) => {
      const now = Date.now();
      return {
        ...prev,
        asOf: now,
        systemBadge: { text: `状态轮展 · ${nextIdx + 1}/3`, tone: 'active' },
        agents: prev.agents.map((a) => applyVisualPreset(a, chosen.map[a.agentId], now)),
        events: pushEvent(prev, 'alpha', 'states.preview', `场景 ${nextIdx + 1}`, 'info', `已切换六角色设计规范状态展示：${chosen.label}`),
      };
    });
  }, [pushEvent, stateShowcaseIdx]);

  // Separate explicit simulated PnL fluctuation (never conflated with order fill!)
  const handleSimulatePnlPulse = useCallback(() => {
    setSnapshot((prev) => {
      const now = Date.now();
      const delta = prev.todayPnl >= 3200 ? -460.5 : 528.8;
      const nextPnl = +(prev.todayPnl + delta).toFixed(2);
      const nextEquity = +(prev.equity + delta).toFixed(2);
      const pnlState = delta >= 0 ? 'profit' : 'loss';
      return {
        ...prev,
        asOf: now,
        equity: nextEquity,
        todayPnl: nextPnl,
        pnlNote: delta >= 0 ? '模拟未实现盈利波动 (USDT)' : '模拟未实现回撤波动 (USDT)',
        agents: prev.agents.map((a) =>
          a.agentId === 'alpha' || a.agentId === 'execution'
            ? { ...a, pnl: pnlState, updatedAt: now, highlightUntil: now + 2000 }
            : a,
        ),
        events: pushEvent(
          prev,
          'alpha',
          'pnl.updated',
          delta >= 0 ? `+$${delta.toFixed(2)}` : `-$${Math.abs(delta).toFixed(2)}`,
          delta >= 0 ? 'success' : 'warning',
          `独立模拟市场估值变动（未实现盈亏 ${delta >= 0 ? '+' : ''}${delta.toFixed(2)} USDT），与订单成交事件分离。`,
        ),
      };
    });
  }, [pushEvent]);

  const handleCameraPreset = (preset: CameraPreset) => {
    setCameraPreset(preset);
    sceneRef.current?.setCameraPreset(preset);
  };

  const handleToggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  };

  const selectedAgent = useMemo(
    () => snapshot.agents.find((a) => a.agentId === selectedAgentId) ?? null,
    [snapshot.agents, selectedAgentId],
  );

  const selectedVis = selectedAgent ? getEffectiveVisualState(selectedAgent) : null;

  return (
    <div className="office-shell">
      {/* Full-viewport Three.js WebGL Stage */}
      <div className="scene-canvas-host" ref={canvasHostRef} aria-label="三维虚拟交易办公室场景" />

      {webglError && (
        <div className="webgl-fallback" role="alert">
          <h2>WebGL 渲染上下文不可用</h2>
          <p style={{ color: 'var(--text-secondary)', maxWidth: 460 }}>{webglError}</p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
            {snapshot.agents.map((a) => (
              <div key={a.agentId} className="hud-pill">
                <span className="role-dot" style={{ background: a.color }} />
                <span>{a.name}</span>
                <span>· {getEffectiveVisualState(a).label}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Minimal Top HUD: Demo Marker + Camera/Chart Controls (No giant title banners!) */}
      <div className="top-hud">
        <div className="hud-group">
          <div className="hud-pill demo-badge" title="独立前端原型，所有行情、持仓、订单均为确定性模拟数据">
            <span className="hud-dot demo" />
            <span>演示数据 · 非实盘</span>
          </div>
          <div className="hud-pill hud-mono" title="实时 WebGL 渲染指标">
            <span>{telemetry.fps} FPS</span>
            <span style={{ opacity: 0.4 }}>|</span>
            <span>{telemetry.drawCalls} calls</span>
            <span style={{ opacity: 0.4 }}>|</span>
            <span>{(telemetry.triangles / 1000).toFixed(1)}k tris</span>
          </div>
        </div>

        <div className="hud-group">
          <div className="seg-bar" role="group" aria-label="全景巨幕周期切换">
            {FEED_OPTIONS.map((f) => (
              <button
                key={f.key}
                type="button"
                className={`seg-btn hud-mono ${snapshot.activeFeed === f.key ? 'active' : ''}`}
                onClick={() => setSnapshot((prev) => ({ ...prev, activeFeed: f.key, asOf: Date.now() }))}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="seg-bar" role="group" aria-label="视角切换">
            {(
              [
                ['overview', '全景'],
                ['side', '侧视'],
                ['high', '高空'],
              ] as Array<[CameraPreset, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`seg-btn ${cameraPreset === key ? 'active' : ''}`}
                onClick={() => handleCameraPreset(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Left Collapsible Event Stream Drawer */}
      <aside className={`drawer drawer-left ${eventsOpen ? 'open' : ''}`} aria-label="模拟事件流">
        <div className="drawer-header">
          <div className="drawer-title">
            <Activity size={15} color="#60C9FF" />
            <span>实时协作事件流</span>
            <span className="hud-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              ({snapshot.events.length})
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="chip-btn"
              style={{ padding: '3px 8px', fontSize: 11 }}
              onClick={() => setSnapshot((prev) => ({ ...prev, events: [] }))}
              title="仅清空本地演示记录"
            >
              清空演示
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="关闭事件流"
              onClick={() => setEventsOpen(false)}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="drawer-body">
          {snapshot.events.length === 0 ? (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '28px 8px' }}>
              暂无模拟事件，点击底部「模拟 BTC 成交链」或「模拟风控拦截」触发协作流程。
            </div>
          ) : (
            snapshot.events.map((ev) => {
              const ag = snapshot.agents.find((a) => a.agentId === ev.agentId);
              return (
                <button
                  key={ev.id}
                  type="button"
                  className="event-item"
                  onClick={() => {
                    setSelectedAgentId(ev.agentId);
                    updateAgent(ev.agentId, (a) => ({ ...a, highlightUntil: Date.now() + 2000 }));
                  }}
                >
                  <div className="event-meta">
                    <span className="event-agent">
                      <span className="role-dot" style={{ background: ag?.color ?? '#60C9FF' }} />
                      <span>{ag?.name ?? ev.agentId}</span>
                      <span className="hud-mono" style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                        {formatTimeShort(ev.occurredAt)}
                      </span>
                    </span>
                    <span className={`event-tag ${ev.tone}`}>{ev.resultTag}</span>
                  </div>
                  <div className="event-msg">{ev.message}</div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Agent Detail & Interactive Motion/State Drawer */}
      <aside className={`drawer drawer-right ${selectedAgent ? 'open' : ''}`} aria-label="智能体工位详情">
        {selectedAgent && selectedVis && (
          <>
            <div className="drawer-header">
              <div className="drawer-title">
                <span className="role-dot" style={{ background: selectedAgent.color }} />
                <span>{selectedAgent.name}</span>
                <span className="hud-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {selectedAgent.englishName}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="聚焦特写镜头"
                  title="聚焦特写镜头"
                  onClick={() => sceneRef.current?.focusAgent(selectedAgent.agentId)}
                >
                  <Camera size={15} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="关闭详情抽屉"
                  onClick={() => setSelectedAgentId(null)}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="drawer-body">
              <div className="agent-hero">
                <AgentAvatarSvg agent={selectedAgent} size={58} />
                <div className="agent-hero-info">
                  <div className="agent-hero-title">
                    <span>{selectedAgent.name}</span>
                    <span className="status-badge" style={{ color: selectedVis.ringColor }}>
                      {selectedVis.label}
                    </span>
                  </div>
                  <div className="agent-hero-desc">{selectedAgent.responsibility}</div>
                </div>
              </div>

              <div>
                <div className="section-label">
                  <span>当前任务</span>
                  <span className="hud-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    更新于 {formatTimeShort(selectedAgent.updatedAt)}
                  </span>
                </div>
                <div className="info-card">
                  <div className="task-title">{selectedAgent.task.title}</div>
                  <div className="task-detail">{selectedAgent.task.detail}</div>
                </div>
              </div>

              <div>
                <div className="section-label">
                  <span>实时工位指标（模拟）</span>
                </div>
                <div className="metric-grid">
                  {agentMetricsSummary(selectedAgent).map((item) => (
                    <div key={item.k} className="metric-cell">
                      <div className="metric-key">{item.k}</div>
                      <div className="metric-val">{item.v}</div>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <div className="section-label">
                  <span>3D 角色动作演示</span>
                </div>
                <div className="motion-row">
                  <button
                    type="button"
                    className="action-btn primary"
                    onClick={() => sceneRef.current?.triggerAgentAction(selectedAgent.agentId, 'touch')}
                  >
                    <Hand size={13} />
                    <span>触屏</span>
                  </button>
                  <button
                    type="button"
                    className="action-btn"
                    onClick={() => sceneRef.current?.triggerAgentAction(selectedAgent.agentId, 'turn')}
                  >
                    <RotateCw size={13} />
                    <span>转身</span>
                  </button>
                  <button
                    type="button"
                    className="action-btn"
                    onClick={() => sceneRef.current?.triggerAgentAction(selectedAgent.agentId, 'walk')}
                  >
                    <Footprints size={13} />
                    <span>行走</span>
                  </button>
                </div>
              </div>

              <div>
                <div className="section-label">
                  <span>11 态表情与状态环预览</span>
                </div>
                <div className="preset-grid">
                  {PRESET_LIST.map((p) => (
                    <button
                      key={p.key}
                      type="button"
                      className={`chip-btn ${selectedVis.key === p.key ? 'active' : ''}`}
                      onClick={() => {
                        const now = Date.now();
                        updateAgent(selectedAgent.agentId, (a) => applyVisualPreset(a, p.key, now));
                      }}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                className="action-btn"
                disabled
                title="原型阶段未接入真实会话通道"
              >
                进入智能体会话（原型未接入）
              </button>
            </div>
          </>
        )}
      </aside>

      {/* Floating Compact Bottom Dock */}
      <footer className="bottom-dock" aria-label="虚拟办公室控制栏">
        <div className="dock-section">
          <div className="kpi-cluster">
            <div className="kpi-block">
              <span className="kpi-label">模拟账户权益</span>
              <span className="kpi-value">
                ${snapshot.equity.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
            </div>
            <div className="kpi-block" title={snapshot.pnlNote}>
              <span className="kpi-label">今日模拟盈亏</span>
              <span className={`kpi-value ${snapshot.todayPnl >= 0 ? 'up' : 'down'}`}>
                {snapshot.todayPnl >= 0 ? '+' : '-'}$
                {Math.abs(snapshot.todayPnl).toLocaleString('en-US', {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </span>
            </div>
            <div className="hud-pill" style={{ height: 26, fontSize: 11.5 }}>
              <span
                className="hud-dot"
                style={{
                  background:
                    snapshot.systemBadge.tone === 'warn'
                      ? '#fb923c'
                      : snapshot.systemBadge.tone === 'active'
                        ? '#60C9FF'
                        : '#4ade80',
                }}
              />
              <span>{snapshot.systemBadge.text}</span>
            </div>
          </div>

          {/* Keyboard-accessible quick selector for all 6 agents */}
          <div className="agent-quick-strip" role="group" aria-label="快速选择智能体">
            {snapshot.agents.map((a) => (
              <button
                key={a.agentId}
                type="button"
                className={`agent-chip ${selectedAgentId === a.agentId ? 'active' : ''}`}
                onClick={() => setSelectedAgentId(a.agentId === selectedAgentId ? null : a.agentId)}
              >
                <span className="role-dot" style={{ background: a.color }} />
                <span>{a.name.slice(0, 2)}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Prototype Simulation Controls */}
        <div className="dock-section" role="group" aria-label="原型演练控制">
          <span className="sim-tag">演练</span>
          <button type="button" className="dock-btn sim-trade" onClick={runTradeSuccessFlow}>
            <Play size={13} />
            <span>模拟 BTC 成交链</span>
          </button>
          <button type="button" className="dock-btn sim-risk" onClick={runRiskInterceptFlow}>
            <ShieldAlert size={13} />
            <span>模拟风控拦截</span>
          </button>
          <button type="button" className="dock-btn" onClick={handleCycleAgentStates} title="一键轮展设计文档中的全部智能体状态">
            <span>状态轮展</span>
          </button>
          <button type="button" className="dock-btn" onClick={handleSimulatePnlPulse} title="独立模拟市场估值盈亏变化">
            <TrendingUp size={13} />
            <span>盈亏波动</span>
          </button>
          <button type="button" className="dock-btn" onClick={handleResetDemo} title="重置全部价格、状态、持仓与相机">
            <RefreshCw size={13} />
            <span>重置</span>
          </button>
        </div>

        {/* Utility & Camera Controls */}
        <div className="dock-section">
          <button
            type="button"
            className={`dock-btn ${eventsOpen ? 'active' : ''}`}
            onClick={() => setEventsOpen((v) => !v)}
            aria-label="切换事件流抽屉"
          >
            <Activity size={13} />
            <span>事件流</span>
          </button>
          <button
            type="button"
            className="dock-btn"
            aria-label="缩小视角"
            onClick={() => sceneRef.current?.zoomBy(1.18)}
          >
            <ZoomOut size={13} />
          </button>
          <span className="hud-mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)', minWidth: 38, textAlign: 'center' }}>
            {telemetry.zoomPct}%
          </span>
          <button
            type="button"
            className="dock-btn"
            aria-label="放大视角"
            onClick={() => sceneRef.current?.zoomBy(0.84)}
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="dock-btn"
            aria-label="复位相机视角"
            title="复位视角"
            onClick={() => {
              setCameraPreset('overview');
              sceneRef.current?.resetCamera();
            }}
          >
            <RotateCcw size={13} />
          </button>
          <button
            type="button"
            className="dock-btn"
            aria-label="切换全屏"
            title="全屏"
            onClick={handleToggleFullscreen}
          >
            {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        </div>
      </footer>
    </div>
  );
}
