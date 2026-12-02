"""固定八课题契约；默认白名单仅用于尚未保存课题配置的账户。"""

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


def topic_catalog():
    return [{'key': key, 'name': name, 'color': color, 'slot': index,
             'default_factors': list(factors), 'objective': objective}
            for index, (key, name, color, factors, objective) in enumerate(TOPICS, 1)]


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
