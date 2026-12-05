export type AgentRoleId =
  | 'market'
  | 'strategy'
  | 'data'
  | 'risk'
  | 'alpha'
  | 'execution';

export type RuntimeState =
  | 'idle'
  | 'watching'
  | 'thinking'
  | 'syncing'
  | 'executing'
  | 'sleeping'
  | 'error';

export type RiskLevel = 'normal' | 'warning' | 'danger';
export type PnlState = 'flat' | 'profit' | 'loss';

export type VisualStatusPreset =
  | 'normal'
  | 'watching'
  | 'thinking'
  | 'syncing'
  | 'executing'
  | 'profit'
  | 'loss'
  | 'warning'
  | 'error'
  | 'sleeping'
  | 'offline';

export interface AgentTask {
  id: string;
  title: string;
  detail: string;
  progress?: number;
}

export interface AgentMetrics {
  // market
  trend?: string;
  strength?: number;
  rsi?: string;
  support?: string;
  resistance?: string;
  signals?: number;
  miniSeries?: number[];
  // strategy
  backtestReturn?: string;
  sharpe?: string;
  maxDrawdown?: string;
  winRate?: string;
  curveA?: number[];
  curveB?: number[];
  // data
  syncItems?: Array<{ label: string; status: string; ok: boolean }>;
  throughputBars?: number[];
  latencyMs?: number;
  // risk
  riskGrade?: string;
  concentration?: string;
  leverage?: string;
  drawdownAlert?: string;
  riskScore?: number; // 0..100
  // alpha
  coordItems?: Array<{ label: string; status: string; ok: boolean }>;
  collabRate?: number;
  // execution
  orders?: Array<{
    pair: string;
    side: '买入' | '卖出';
    qty: string;
    status: string;
    tone: 'ok' | 'pending' | 'warn';
  }>;
  fillsCount?: number;
}

export interface AgentState {
  agentId: AgentRoleId;
  roleId: AgentRoleId;
  name: string;
  englishName: string;
  responsibility: string;
  color: string;
  darkColor: string;
  position: [number, number, number];
  defaultYaw: number; // radians, 0 faces +Z
  online: boolean;
  runtime: RuntimeState;
  risk: RiskLevel;
  pnl: PnlState;
  updatedAt: number;
  highlightUntil: number;
  task: AgentTask;
  metrics: AgentMetrics;
}

export interface MarketPair {
  symbol: string;
  starred?: boolean;
  price: number;
  changePct: number;
  volumeLabel: string;
  decimals: number;
}

export interface Candle {
  time: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface PositionItem {
  coin: string;
  qty: number;
  valueUsdt: number;
  pnlPct: number;
}

export interface StrategyStatus {
  name: string;
  status: string;
  ok: boolean;
}

export interface OfficeEvent {
  id: string;
  occurredAt: number;
  type: string;
  agentId: AgentRoleId;
  relatedAgentId?: AgentRoleId;
  resultTag: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
  message: string;
}

export type ChartFeedKey = 'BTC-15m' | 'BTC-1h' | 'ETH-15m' | 'SOL-15m';

export interface LiveStreamItem {
  time: string;
  tag: string;
  text: string;
  tone: 'up' | 'down' | 'info' | 'warn';
}

export interface OfficeSnapshot {
  mode: 'demo';
  asOf: number;
  streamTick: number;
  liveStream: LiveStreamItem[];
  systemBadge: { text: string; tone: 'normal' | 'active' | 'warn' };
  equity: number;
  todayPnl: number;
  pnlNote: string;
  activeFeed: ChartFeedKey;
  pairs: MarketPair[];
  candlesByFeed: Record<ChartFeedKey, Candle[]>;
  positions: PositionItem[];
  strategies: StrategyStatus[];
  marketScan: Array<{ label: string; value: string }>;
  orderFlow: { buyLabel: string; sellLabel: string; netLabel: string; netPositive: boolean };
  riskOverview: { grade: string; concentration: string; leverage: string; tone: 'ok' | 'warn' | 'danger' };
  systemStats: {
    marketCap: string;
    marketCapChg: string;
    vol24h: string;
    vol24hChg: string;
    sentiment: string;
    btcDom: string;
    btcDomChg: string;
  };
  dataSync: Array<{ label: string; status: string; ok: boolean }>;
  agents: AgentState[];
  events: OfficeEvent[];
}

export function getEffectiveVisualState(agent: AgentState): {
  key: VisualStatusPreset;
  label: string;
  ringColor: string;
  ringSpeed: number; // rad/s
  pulse: boolean;
} {
  if (!agent.online) {
    return { key: 'offline', label: '离线', ringColor: '#64748b', ringSpeed: 0, pulse: false };
  }
  if (agent.runtime === 'error' || agent.risk === 'danger') {
    return { key: 'error', label: '高风险 / 异常', ringColor: '#f87171', ringSpeed: 1.4, pulse: true };
  }
  if (agent.risk === 'warning') {
    return { key: 'warning', label: '风险预警', ringColor: '#fb923c', ringSpeed: 1.9, pulse: true };
  }
  if (agent.runtime === 'executing') {
    return { key: 'executing', label: '执行中', ringColor: agent.color, ringSpeed: 2.3, pulse: false };
  }
  if (agent.runtime === 'thinking') {
    return { key: 'thinking', label: 'AI 思考', ringColor: agent.color, ringSpeed: 1.65, pulse: false };
  }
  if (agent.runtime === 'syncing') {
    return { key: 'syncing', label: '同步中', ringColor: agent.color, ringSpeed: 1.15, pulse: false };
  }
  if (agent.runtime === 'watching') {
    return { key: 'watching', label: '行情观察', ringColor: agent.color, ringSpeed: 0.65, pulse: false };
  }
  if (agent.runtime === 'sleeping') {
    return { key: 'sleeping', label: '休眠', ringColor: '#64748b', ringSpeed: 0, pulse: false };
  }
  if (agent.pnl === 'profit') {
    return { key: 'profit', label: '盈利', ringColor: '#4ade80', ringSpeed: 0.9, pulse: false };
  }
  if (agent.pnl === 'loss') {
    return { key: 'loss', label: '亏损', ringColor: '#f87171', ringSpeed: 0.45, pulse: false };
  }
  return { key: 'normal', label: '正常运行', ringColor: agent.color, ringSpeed: 0.55, pulse: false };
}

function generateDeterministicCandles(
  basePrice: number,
  stepScale: number,
  seedOffset: number,
  count: number,
  intervalMinutes: number,
): Candle[] {
  const candles: Candle[] = [];
  let price = basePrice;
  const startMinute = 12 * 60;
  for (let i = 0; i < count; i++) {
    const wave =
      Math.sin((i + seedOffset) * 0.34) * 0.55 +
      Math.cos((i + seedOffset) * 0.77) * 0.35 +
      Math.sin((i + seedOffset) * 1.43) * 0.25 +
      0.14;
    const o = price;
    const c = +(o + wave * stepScale).toFixed(basePrice > 1000 ? 2 : 3);
    const spread = Math.abs(Math.sin((i + seedOffset) * 1.9)) * stepScale * 0.65 + stepScale * 0.2;
    const h = +(Math.max(o, c) + spread).toFixed(basePrice > 1000 ? 2 : 3);
    const l = +(Math.min(o, c) - spread * 0.85).toFixed(basePrice > 1000 ? 2 : 3);
    const v = Math.round(18 + Math.abs(wave) * 38 + ((i * 7 + seedOffset * 3) % 15));
    const totalMin = (startMinute + i * intervalMinutes) % (24 * 60);
    const hh = String(Math.floor(totalMin / 60)).padStart(2, '0');
    const mm = String(totalMin % 60).padStart(2, '0');
    candles.push({ time: `${hh}:${mm}`, o, h, l, c, v });
    price = c;
  }
  return candles;
}

export function createInitialSnapshot(now = Date.now()): OfficeSnapshot {
  const btc15m = generateDeterministicCandles(94250, 290, 2, 46, 15);
  const btc1h = generateDeterministicCandles(91800, 480, 9, 46, 60);
  const eth15m = generateDeterministicCandles(3495, 19, 5, 46, 15);
  const sol15m = generateDeterministicCandles(184.2, 1.45, 13, 46, 15);

  const btcLast = btc15m[btc15m.length - 1].c;
  const ethLast = eth15m[eth15m.length - 1].c;
  const solLast = sol15m[sol15m.length - 1].c;

  const agents: AgentState[] = [
    {
      agentId: 'market',
      roleId: 'market',
      name: '市场分析',
      englishName: 'MARKET',
      responsibility: '行情结构、量价异动与多周期信号识别',
      color: '#60C9FF',
      darkColor: '#3782AC',
      position: [-2.18, 0, -3.77],
      defaultYaw: Math.PI / 6,
      online: true,
      runtime: 'watching',
      risk: 'normal',
      pnl: 'flat',
      updatedAt: now,
      highlightUntil: 0,
      task: {
        id: 't-mkt-01',
        title: 'BTC/USDT 多周期结构监测',
        detail: '跟踪 15m / 1h 量价突破与支撑阻力区间',
      },
      metrics: {
        trend: '上涨',
        strength: 72,
        rsi: '64.8',
        support: '95,200',
        resistance: '98,500',
        signals: 2,
        miniSeries: [42, 46, 44, 51, 55, 53, 60, 58, 66, 63, 70, 74, 72, 79, 84],
      },
    },
    {
      agentId: 'strategy',
      roleId: 'strategy',
      name: '策略研究',
      englishName: 'STRATEGY',
      responsibility: '多因子研究、回测验证与入场计划编排',
      color: '#B69AF7',
      darkColor: '#6D54B5',
      position: [-4.35, 0, 0],
      defaultYaw: Math.PI / 2,
      online: true,
      runtime: 'thinking',
      risk: 'normal',
      pnl: 'flat',
      updatedAt: now,
      highlightUntil: 0,
      task: {
        id: 't-str-01',
        title: 'Alpha-v4 多因子动量校验',
        detail: '对比基准收益与最大回撤边界，生成候选仓位',
        progress: 82,
      },
      metrics: {
        backtestReturn: '+26.4%',
        sharpe: '1.92',
        maxDrawdown: '6.8%',
        winRate: '68.7%',
        curveA: [30, 36, 33, 44, 48, 45, 56, 62, 59, 69, 75, 79],
        curveB: [28, 30, 32, 35, 34, 38, 40, 43, 45, 48, 50, 53],
      },
    },
    {
      agentId: 'data',
      roleId: 'data',
      name: '数据采集',
      englishName: 'DATA',
      responsibility: '多源行情、链上资金与订单簿实时同步',
      color: '#94B9C9',
      darkColor: '#507282',
      position: [2.18, 0, -3.77],
      defaultYaw: -Math.PI / 6,
      online: true,
      runtime: 'syncing',
      risk: 'normal',
      pnl: 'flat',
      updatedAt: now,
      highlightUntil: 0,
      task: {
        id: 't-dat-01',
        title: '全市场多源行情流同步',
        detail: 'WebSocket 聚合 Binance / 链上流，延迟 12ms',
      },
      metrics: {
        latencyMs: 12,
        throughputBars: [45, 72, 58, 86, 64, 92, 74, 60, 81, 68, 77, 88],
        syncItems: [
          { label: '行情数据', status: '已同步', ok: true },
          { label: '链上数据', status: '已同步', ok: true },
          { label: '交易数据', status: '已同步', ok: true },
          { label: '市场指标', status: '已同步', ok: true },
        ],
      },
    },
    {
      agentId: 'risk',
      roleId: 'risk',
      name: '风险控制',
      englishName: 'RISK',
      responsibility: '账户敞口、集中度、杠杆上限与强制拦截',
      color: '#FF9364',
      darkColor: '#B55732',
      position: [-2.18, 0, 3.77],
      defaultYaw: (5 * Math.PI) / 6,
      online: true,
      runtime: 'watching',
      risk: 'warning',
      pnl: 'flat',
      updatedAt: now,
      highlightUntil: 0,
      task: {
        id: 't-rsk-01',
        title: '波动率预警 · 严密监控敞口',
        detail: 'SOL 短时波动抬升，保持集中度 ≤ 45%、杠杆 ≤ 2.5x 守卫',
      },
      metrics: {
        riskGrade: '预警',
        concentration: '36.4%',
        leverage: '2.1x',
        drawdownAlert: '波动关注',
        riskScore: 62,
      },
    },
    {
      agentId: 'alpha',
      roleId: 'alpha',
      name: '总控调度',
      englishName: 'ALPHA',
      responsibility: '全局策略协同、任务编排与事件闭环归档',
      color: '#EAC65B',
      darkColor: '#A1812A',
      position: [2.18, 0, 3.77],
      defaultYaw: -(5 * Math.PI) / 6,
      online: true,
      runtime: 'idle',
      risk: 'normal',
      pnl: 'profit',
      updatedAt: now,
      highlightUntil: 0,
      task: {
        id: 't-alp-01',
        title: '六节点环绕协同 · 今日收益达标',
        detail: '策略调度、仓位管理、风控联动与执行监控全线盈利运行',
      },
      metrics: {
        collabRate: 100,
        coordItems: [
          { label: '策略调度', status: '运行中', ok: true },
          { label: '仓位管理', status: '运行中', ok: true },
          { label: '风险联动', status: '运行中', ok: true },
          { label: '执行监控', status: '正常', ok: true },
        ],
      },
    },
    {
      agentId: 'execution',
      roleId: 'execution',
      name: '交易执行',
      englishName: 'EXECUTION',
      responsibility: '拆单路由、滑点控制与成交回报同步',
      color: '#A3E635',
      darkColor: '#5D8F15',
      position: [4.35, 0, 0],
      defaultYaw: -Math.PI / 2,
      online: true,
      runtime: 'executing',
      risk: 'normal',
      pnl: 'flat',
      updatedAt: now,
      highlightUntil: 0,
      task: {
        id: 't-exe-01',
        title: '正在分批路由 SOL/USDT 挂单',
        detail: '按 TWAP 算法拆单控滑点，实时写入中心粒子数据库',
      },
      metrics: {
        fillsCount: 14,
        orders: [
          { pair: 'BTC/USDT', side: '买入', qty: '0.1000', status: '已成交', tone: 'ok' },
          { pair: 'ETH/USDT', side: '买入', qty: '2.0000', status: '已成交', tone: 'ok' },
          { pair: 'SOL/USDT', side: '卖出', qty: '10.000', status: '执行中…', tone: 'pending' },
        ],
      },
    },
  ];

  const positions: PositionItem[] = [
    { coin: 'BTC', qty: 0.6521, valueUsdt: +(0.6521 * btcLast).toFixed(2), pnlPct: 2.48 },
    { coin: 'ETH', qty: 12.3, valueUsdt: +(12.3 * ethLast).toFixed(2), pnlPct: 1.67 },
    { coin: 'SOL', qty: 180.0, valueUsdt: +(180 * solLast).toFixed(2), pnlPct: 3.21 },
    { coin: 'BNB', qty: 40.0, valueUsdt: 28442.4, pnlPct: 0.92 },
  ];

  const totalPosVal = positions.reduce((acc, p) => acc + p.valueUsdt, 0);

  return {
    mode: 'demo',
    asOf: now,
    streamTick: 0,
    liveStream: [
      { time: 'LIVE', tag: 'DB-SYNC', text: 'GBrain 粒子库写入 482 ticks/s · 延迟 11ms', tone: 'info' },
      { time: 'LIVE', tag: 'BTC/USDT', text: `买盘涌入 +0.184 BTC @ ${btcLast.toFixed(2)}`, tone: 'up' },
      { time: 'LIVE', tag: 'ETH/USDT', text: `趋势多因子共振 +1.86% @ ${ethLast.toFixed(2)}`, tone: 'up' },
      { time: 'LIVE', tag: 'RISK', text: '敞口集中度 28.6% · 杠杆 1.8x 合规', tone: 'info' },
      { time: 'LIVE', tag: 'SOL/USDT', text: `量能放大 +3.12% @ ${solLast.toFixed(2)}`, tone: 'up' },
    ],
    systemBadge: { text: '六节点环绕协同', tone: 'normal' },
    equity: +(totalPosVal + 42680.5).toFixed(2),
    todayPnl: 2846.3,
    pnlNote: '模拟未实现+已实现 (USDT)',
    activeFeed: 'BTC-15m',
    pairs: [
      { symbol: 'BTC/USDT', starred: true, price: btcLast, changePct: 2.31, volumeLabel: '45.78亿', decimals: 2 },
      { symbol: 'ETH/USDT', starred: true, price: ethLast, changePct: 1.86, volumeLabel: '28.40亿', decimals: 2 },
      { symbol: 'SOL/USDT', price: solLast, changePct: 3.12, volumeLabel: '7.98亿', decimals: 2 },
      { symbol: 'BNB/USDT', price: 711.06, changePct: 0.78, volumeLabel: '5.41亿', decimals: 2 },
      { symbol: 'XRP/USDT', price: 2.482, changePct: 2.07, volumeLabel: '4.93亿', decimals: 3 },
      { symbol: 'DOGE/USDT', price: 0.3872, changePct: 4.66, volumeLabel: '4.12亿', decimals: 4 },
    ],
    candlesByFeed: {
      'BTC-15m': btc15m,
      'BTC-1h': btc1h,
      'ETH-15m': eth15m,
      'SOL-15m': sol15m,
    },
    positions,
    strategies: [
      { name: '趋势跟随策略', status: '运行中', ok: true },
      { name: '网格交易策略', status: '运行中', ok: true },
      { name: '套利策略', status: '运行中', ok: true },
      { name: '均值回归策略', status: '调整中', ok: false },
    ],
    marketScan: [
      { label: '强势币种', value: '12 个' },
      { label: '异动上涨', value: '6 个' },
      { label: '放量突破', value: '4 个' },
    ],
    orderFlow: {
      buyLabel: '6,842.36 万',
      sellLabel: '6,297.81 万',
      netLabel: '+544.55 万',
      netPositive: true,
    },
    riskOverview: {
      grade: '低',
      concentration: '28.6%',
      leverage: '1.8x',
      tone: 'ok',
    },
    systemStats: {
      marketCap: '3.42 万亿',
      marketCapChg: '+1.93%',
      vol24h: '1,286.74 亿',
      vol24hChg: '+3.21%',
      sentiment: '71 (贪婪)',
      btcDom: '56.8%',
      btcDomChg: '+0.21%',
    },
    dataSync: [
      { label: '行情数据', status: '已同步 (<1s)', ok: true },
      { label: '交易数据', status: '已同步', ok: true },
      { label: '策略数据', status: '已同步', ok: true },
    ],
    agents,
    events: [
      {
        id: 'evt-init-1',
        occurredAt: now - 14000,
        type: 'system.ready',
        agentId: 'alpha',
        resultTag: '已就绪',
        tone: 'info',
        message: '虚拟交易大厅已初始化（演示数据 · 非实盘），六节点 100% 协同在线。',
      },
      {
        id: 'evt-init-2',
        occurredAt: now - 8000,
        type: 'data.synced',
        agentId: 'data',
        resultTag: '已同步',
        tone: 'success',
        message: '多源模拟行情与链上指标同步完成，WS 延迟 12ms。',
      },
      {
        id: 'evt-init-3',
        occurredAt: now - 3000,
        type: 'risk.check',
        agentId: 'risk',
        resultTag: '安全',
        tone: 'success',
        message: '账户敞口巡检通过：集中度 28.6%、杠杆 1.8x 位于安全区间。',
      },
    ],
  };
}

export function applyVisualPreset(agent: AgentState, preset: VisualStatusPreset, now: number): AgentState {
  const base: AgentState = {
    ...agent,
    online: true,
    runtime: 'idle',
    risk: 'normal',
    pnl: 'flat',
    updatedAt: now,
  };

  switch (preset) {
    case 'normal':
      return { ...base, runtime: 'idle' };
    case 'watching':
      return { ...base, runtime: 'watching' };
    case 'thinking':
      return { ...base, runtime: 'thinking' };
    case 'syncing':
      return { ...base, runtime: 'syncing' };
    case 'executing':
      return { ...base, runtime: 'executing' };
    case 'profit':
      return { ...base, runtime: 'idle', pnl: 'profit' };
    case 'loss':
      return { ...base, runtime: 'idle', pnl: 'loss' };
    case 'warning':
      return { ...base, runtime: 'watching', risk: 'warning' };
    case 'error':
      return { ...base, runtime: 'error', risk: 'danger' };
    case 'sleeping':
      return { ...base, runtime: 'sleeping' };
    case 'offline':
      return { ...base, online: false, runtime: 'idle' };
  }
}

export function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}
