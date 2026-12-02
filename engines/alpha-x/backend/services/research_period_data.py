"""Frozen ClickHouse period bars shared by screening and Python research."""
from .strategy_schema import TIMEFRAMES


class ResearchMinutes(list):
    def __init__(self, rows, period_bars):
        super().__init__(rows)
        self.period_bars = period_bars


def freeze_periods(repository, request, minutes):
    periods = list(dict.fromkeys([*request.factor_periods, request.matching_timeframe]))
    beginning = int(minutes[0]['timestamp'])
    result = {}
    for period in periods:
        width = TIMEFRAMES[period]
        # Exclude the initial partial bucket, just as canonical minute replay.
        start = (beginning + width - 1) // width * width
        rows = repository.aggregate_range(request.symbol, period, start, request.end)
        result[period] = [dict(row) for row in rows if row.get('complete') and row.get('closed')
            and start <= int(row['timestamp']) and int(row['timestamp']) + width <= request.end]
    return ResearchMinutes(minutes, result)


def period_rows(minutes, period):
    """Exact frozen query result, bounded to the supplied training/replay window."""
    cached = getattr(minutes, 'period_bars', None)
    if cached is None or period not in cached:
        return None
    if not minutes:
        return []
    begin, end = int(minutes[0]['timestamp']), int(minutes[-1]['timestamp']) + 60
    return [row for row in cached[period] if begin <= int(row['timestamp'])
        and int(row['timestamp']) + TIMEFRAMES[period] <= end]
