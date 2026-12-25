"""Crypto and US-equity research topic catalogs."""

TOPICS = (
    ('TREND_FOLLOWING', '趋势跟随', '#1BB8F4', ('EMA20', 'EMA50', 'SMA20', 'MACD_HIST', 'MACD_SIGNAL', 'OBV'), '识别持续上涨或下跌趋势，寻找顺势交易机会'),
    ('MEAN_REVERSION', '均值回归', '#9B7AFF', ('RSI14', 'RSI7', 'STOCH_K', 'STOCH_D', 'BOLL_POSITION', 'VWAP_DEV'), '识别价格偏离合理区间后的回归机会'),
    ('BREAKOUT', '突破确认', '#16D4AF', ('BOLL_WIDTH', 'ATR14', 'VOLUME_SMA_RATIO', 'EMA20', 'DEPTH_RATIO'), '识别价格突破关键区间后是否具备持续性'),
    ('MOMENTUM', '动量延续', '#F8A74C', ('ROC10', 'ROC20', 'MACD_HIST', 'RSI14', 'OBV'), '判断价格动量是否仍能维持当前方向'),
    ('VOLATILITY', '波动率策略', '#E276E7', ('ATR14', 'BOLL_WIDTH', 'BOLL_POSITION', 'VOLUME_SMA_RATIO'), '根据波动率扩张、收缩寻找交易机会'),
    ('FLOW_CONFIRMATION', '资金流确认', '#39CB88', ('CVD_RATIO', 'TAKER_BUY_RATIO', 'OI_CHANGE_PCT', 'DEPTH_RATIO', 'FUNDING_RATE', 'OBV'), '通过主动成交、持仓量和盘口判断资金是否支持价格方向'),
    ('MULTI_FACTOR', '多因子共振', '#648EFF', ('EMA20', 'MACD_HIST', 'RSI14', 'ROC10', 'CVD_RATIO', 'OI_CHANGE_PCT', 'ATR14', 'VOLUME_SMA_RATIO'), '组合趋势、动量、资金流、波动率等因子验证交易信号'),
    ('DEFENSIVE', '防守观望', '#F4C65C', ('ATR14', 'BOLL_WIDTH', 'FUNDING_RATE', 'OI_CHANGE_PCT', 'DEPTH_RATIO', 'RSI14'), '识别高风险、流动性异常和不适宜开仓的市场环境'),
)
TOPIC_KEYS = tuple(row[0] for row in TOPICS)
TOPIC_DEFAULT_FACTORS = {row[0]: row[3] for row in TOPICS}
TOPIC_OBJECTIVES = {row[0]: row[4] for row in TOPICS}

EQUITY_PRODUCTS = ('TOKENIZED_EQUITY', 'PERPETUAL')
EQUITY_TOPICS = (
    ('ES01', '基差回归', '#9B7AFF', ('BASIS_PCT', 'ATR14'), EQUITY_PRODUCTS,
     ('aligned_basis', 'underlying_session', 'product_costs'),
     '检验同步基差的回归速度与扣除成本后的收益，并区分现货兑换和永续指数定价。'),
    ('ES02', '夜盘趋势', '#1BB8F4', ('SESSION_OVERNIGHT', 'ROC10', 'EMA20'), EQUITY_PRODUCTS,
     ('closed_bars', 'overnight_session_history', 'product_costs'),
     '比较实际夜盘会话中的趋势延续及回撤，按历史交易制度区分样本。'),
    ('ES03', '开盘区间突破', '#16D4AF', ('SESSION_REGULAR', 'REGULAR_OPEN_RANGE_BREAKOUT_PCT', 'ATR14', 'VOLUME_SMA_RATIO'), EQUITY_PRODUCTS,
     ('closed_bars', 'regular_open_history', 'product_costs'),
     '用纽约常规交易开盘后的已收盘区间检验突破，分析假突破及成交成本。'),
    ('ES04', '财报事件', '#E276E7', ('SEC_FILING_EVENT', 'ATR14', 'VOLUME_SMA_RATIO'), EQUITY_PRODUCTS,
     ('closed_bars', 'earnings_available_at', 'session_history', 'product_costs'),
     '按财报首次可见时间区分盘前、盘中和盘后事件，检验价格、波动与流动性反应。'),
    ('ES05', '行业轮动', '#39CB88', ('SEC_SIC_INDUSTRY_RELATIVE_RETURN20', 'ROC20'), EQUITY_PRODUCTS,
     ('point_in_time_sector_membership', 'aligned_sector_returns', 'product_costs'),
     '检验同一时间可见的行业相对强弱是否具有跨样本解释力。'),
    ('ES06', '指数配对', '#648EFF', ('BENCHMARK_BETA20', 'BENCHMARK_RELATIVE_RETURN_PCT'), EQUITY_PRODUCTS,
     ('aligned_benchmark_returns', 'historical_beta', 'product_costs'),
     '利用同步指数数据估计历史 beta，研究残差表现及产品约束下的可执行性。'),
    ('ES07', '加密资产关联股', '#F8A74C', ('CRYPTO_REFERENCE_CORRELATION20', 'ROC10'), EQUITY_PRODUCTS,
     ('aligned_crypto_reference_returns', 'session_history', 'product_costs'),
     '检验公开加密资产基准与关联股的滚动相关性、领先滞后及会话依赖。'),
    ('ES08', '横截面多因子', '#648EFF', ('CROSS_SECTION_MOMENTUM_RANK20', 'CROSS_SECTION_LOW_VOLATILITY_RANK20'), EQUITY_PRODUCTS,
     ('point_in_time_universe', 'aligned_factor_values', 'product_costs'),
     '在当时可见的品种池中比较因子排序的稳定性、换手和成本。'),
    ('ES09', '资金费率', '#39CB88', ('FUNDING_RATE', 'OI_CHANGE_PCT'), ('PERPETUAL',),
     ('settled_funding', 'closed_bars', 'product_costs'),
     '利用实际资金费结算及当时可用的观测数据，检验持仓成本和后续收益。'),
    ('ES10', '波动率状态切换', '#F4C65C', ('ATR14', 'BOLL_WIDTH'), EQUITY_PRODUCTS,
     ('closed_bars', 'session_history', 'product_costs'),
     '以已收盘数据识别波动状态，检验状态转换后的收益分布及流动性条件。'),
)


def topic_catalog():
    return [{'key': key, 'name': name, 'color': color, 'slot': index,
             'default_factors': list(factors), 'objective': objective}
            for index, (key, name, color, factors, objective) in enumerate(TOPICS, 1)]


def equity_topic_catalog(instrument=None, *, has_baseline=False):
    topics = []
    for slot, (key, name, color, factors, products, evidence, objective) in enumerate(EQUITY_TOPICS, 1):
        if instrument is None:
            reason = 'INSTRUMENT_REQUIRED'
        elif instrument['instrument_type'] not in products:
            reason = 'INSTRUMENT_TYPE_UNSUPPORTED'
        elif not has_baseline:
            reason = 'EQUITY_BASELINE_MAPPING_UNAVAILABLE'
        else:
            reason = 'RESEARCH_WINDOW_EVIDENCE_REQUIRED'
        topics.append({
            'key': key, 'name': name, 'color': color, 'slot': slot,
            'default_factors': list(factors), 'objective': objective,
            'instrument_types': list(products), 'required_evidence': list(evidence),
            'status': 'unverified' if reason == 'RESEARCH_WINDOW_EVIDENCE_REQUIRED' else 'unavailable',
            'reason': reason,
        })
    return topics


def factor_ui_category(name, definition):
    """展示归类与计算用原 category 分离；自定义来源优先，不猜测表达式。"""
    if definition.get('source') == 'custom' or definition.get('compute_type') == 'expression':
        return '自定义'
    if definition.get('source') == 'ai_news' or definition.get('category') == 'news_sentiment':
        return '新闻情绪'
    if name in {'OI_CHANGE_PCT', 'FUNDING_RATE'}:
        return '衍生品'
    if name == 'DEPTH_RATIO':
        return '盘口微观结构'
    if name in {'CVD_RATIO', 'TAKER_BUY_RATIO', 'OBV', 'VOLUME_SMA_RATIO'} or definition.get('category') == 'volume':
        return '资金流'
    if definition.get('category') in {'trend', 'momentum', 'volatility', 'composite', 'statistical'}:
        return '技术指标'
    return '自定义'
