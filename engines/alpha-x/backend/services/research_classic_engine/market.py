"""Read only the bound venue's historical data at the current trigger."""
import math
from types import SimpleNamespace

from services.canonical_market.repository import MarketDataRepository
from services.canonical_market.timeframe_aggregation_service import interval_minutes
from services.factor_expression_engine import factor_expression_engine
from services.factor_market_evidence import HistoricalMarketEvidenceService
from services.factor_materialization import _series
from services.news_factor_evidence import replay_news_factor
from services.research_budget import check_budget
from services.technical_indicators import calculate_indicators

from .flow import indicator_data
from .regime import historical_regime

PERIODS = {'1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '1w'}


class ClassicMarket:
    def __init__(self, connection, owner, snapshot):
        self.connection = connection
        self.owner = owner
        self.repository = MarketDataRepository(snapshot['exchange'])
        self.symbols = snapshot['symbols']
        self.regime_config = SimpleNamespace(**snapshot['regime']) if snapshot['regime'] else None
        self.factors = snapshot['factor_definitions']
        self.logs = []
        self.current_time_ms = 0

    def query(self, method, args):
        check_budget()
        value = getattr(self, method)(*args)
        self.logs.append({'method': method, 'args': args, 'exchange': self.repository.source,
                          'timestamp_ms': self.current_time_ms, 'result': value})
        return value

    def clear_query_log(self):
        self.logs = []

    def get_query_log(self):
        return self.logs

    def set_current_time(self, timestamp_ms):
        self.current_time_ms = timestamp_ms

    def _symbol(self, symbol):
        if symbol not in self.symbols:
            raise ValueError('CLASSIC_SYMBOL_OUTSIDE_BINDING')

    def candles(self, symbol, period, count):
        self._symbol(symbol)
        if period not in PERIODS or type(count) is not int or not 1 <= count <= 2000:
            raise ValueError('CLASSIC_CANDLE_REQUEST_INVALID')
        width = interval_minutes(period) * 60
        end = self.current_time_ms // 1000
        return self.repository.aggregate_range(symbol, period, end // width * width - count * width, end)[-count:]

    def get_klines(self, symbol, period, count=50):
        return [{k: c[k] for k in ('timestamp','open','high','low','close','volume')}
                for c in self.candles(symbol, period, count)]

    def get_klines_between(self, symbol, start_time_ms, end_time_ms, period):
        width = interval_minutes(period) * 60
        end = min(self.current_time_ms, end_time_ms) // 1000
        bars = self.repository.aggregate_range(symbol, period, start_time_ms // 1000 // width * width, end)
        return [c for c in bars if c['timestamp'] > start_time_ms / 1000]

    def _get_price_at_time(self, symbol, timestamp_ms):
        self._symbol(symbol)
        end = min(timestamp_ms, self.current_time_ms) // 1000
        rows = self.repository.recent_records('market_asset_metrics', symbol, end - 300, end, limit=20)
        for row in rows:
            if row.get('mark_price'):
                return float(row['mark_price'])
        bars = self.repository.aggregate_range(symbol, '1m', end // 60 * 60 - 60, end)
        if not bars:
            raise ValueError('CLASSIC_PRICE_UNAVAILABLE')
        return bars[-1]['close']

    def get_current_prices(self, symbols=None):
        return {symbol:self._get_price_at_time(symbol, self.current_time_ms) for symbol in symbols or self.symbols}

    def get_market_data(self, symbol):
        end = self.current_time_ms // 1000
        result = {'symbol':symbol, 'price':self._get_price_at_time(symbol, self.current_time_ms)}
        rows = self.repository.recent_records('market_asset_metrics', symbol, end - 300, end, limit=1)
        if rows:
            result.update({k:rows[0].get(k) for k in ('mark_price','funding_rate','open_interest')})
        return result

    def get_flow(self, symbol, metric, period):
        self._symbol(symbol)
        if period not in PERIODS or metric.upper() not in {'CVD','TAKER','OI','OI_DELTA','FUNDING',
                                                           'DEPTH','IMBALANCE','PRICE_CHANGE','VOLATILITY'}:
            raise ValueError('CLASSIC_FLOW_REQUEST_UNSUPPORTED')
        return indicator_data(symbol, metric.upper(), period, self.current_time_ms, self.repository) or {}

    def get_price_change(self, symbol, period):
        change = self.get_flow(symbol, 'PRICE_CHANGE', period)
        if not change:
            return {'change_percent': 0., 'change_usd': 0.}
        return {'change_percent':change['current'], 'change_usd': change['end_price'] - change['start_price']}

    def get_regime(self, symbol, period):
        regime = historical_regime(self, symbol, period)
        return {'regime': regime['regime'], 'direction': regime['direction'], 'conf': regime['confidence'],
                'reason': regime['reason'], 'indicators': regime['indicators']}

    def get_indicator(self, symbol, indicator, period):
        key = indicator.upper()
        value = calculate_indicators(self.candles(symbol, period, 500), [key]).get(key)
        if isinstance(value, list):
            return {'value': value[-1] if value else None, 'series':value}
        if isinstance(value, dict):
            return {k: v[-1] if isinstance(v,list) and v else v for k,v in value.items()}
        return {'value': value} if value is not None else {}

    def get_factor(self, symbol, factor_name, period='5m'):
        definition = self.factors.get(factor_name)
        result = {'factor_name':factor_name, 'symbol':symbol, 'period':period, 'value':None}
        if not definition:
            return {**result, 'error':f"Factor '{factor_name}' not found"}
        result.update(id=definition.get('custom_id'), description=definition.get('description') or '',
                      expression=definition.get('expression') or definition.get('display_name') or factor_name,
                      category=definition.get('category'))
        bars = self.candles(symbol, period, 500)
        if len(bars) < 30:
            return result
        kind = definition['compute_type']
        if kind == 'expression':
            series, err = factor_expression_engine.execute(definition['expression'], bars)
            if series is None:
                return {**result, 'error': err}
            value = series.iloc[-1]
        elif kind == 'news_snapshot':
            boundary = bars[-1]['timestamp'] + interval_minutes(period) * 60
            pair = next(iter(replay_news_factor(self.connection, self.owner, factor_name,
                                                definition['definition_hash'], [boundary])), None)
            fact = pair[1] if pair else None
            value = fact['value'] if fact and fact.get('state') == 'FRESH' else None
        elif kind == 'microstructure':
            points, _ = HistoricalMarketEvidenceService(self.repository).series(factor_name, symbol, period, bars)
            value = dict(points).get(bars[-1]['timestamp'] + interval_minutes(period) * 60)
        else:
            indicators = calculate_indicators(bars, [definition['indicator_key']]) if kind == 'technical' else {}
            series = _series(definition, indicators, bars)
            value = series[-1] if series is not None and len(series) else None
        if value is not None and math.isfinite(float(value)):
            result['value'] = round(float(value), 6)
        return result

    def get_factor_ranking(self, symbol, top_n=10):
        raise ValueError('CLASSIC_HISTORICAL_FACTOR_RANKING_UNAVAILABLE')
