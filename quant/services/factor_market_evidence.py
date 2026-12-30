"""Historical projections of existing ClickHouse tables. No new minute collector."""
from math import isfinite

from services.canonical_market.repository import book_issue, metric_clock_ok, utc_millis, utc_seconds
from services.canonical_market.timeframe_aggregation_service import interval_minutes


def _visible(bar, received_ms):
    cutoff = bar.get('observed_by_ms')
    return cutoff is None or received_ms is not None and received_ms <= cutoff


class HistoricalMarketEvidenceService:
    def __init__(self, repository, *, rejected=None):
        self.repository = repository
        self._rejected = rejected
        self._flow_cache = {}
        self._oi_cache = {}
        self._depth_cache = {}

    def series(self, name, symbol, period, bars):
        if not bars:
            return [], {'status': 'NO_BARS'}
        width = interval_minutes(period) * 60
        start = int(bars[0]['timestamp'])
        end = int(bars[-1]['timestamp']) + width
        if name in {'OI_CHANGE_PCT', 'FUNDING_RATE'}:
            return self.asset_series(name, symbol, period, bars)
        if name == 'DEPTH_RATIO':
            return self.depth_series(symbol, period, bars)
        if name not in {'CVD_RATIO', 'TAKER_BUY_RATIO'}:
            raise ValueError('HISTORICAL_AVAILABILITY_NOT_PROVEN:' + name)
        cache_key = (symbol, period, start, end)
        if cache_key not in self._flow_cache:
            self._flow_cache[cache_key] = {
                int(r['timestamp']): r
                for r in self.repository.aggregate_flow_range(symbol, period, start, end)
            }
        groups = self._flow_cache[cache_key]
        points = []
        missing = 0
        for bar in bars:
            at = int(bar['timestamp'])
            row = groups.get(at)
            if (not row or row['actual_count'] != width // 60 or row['valid_count'] != width // 60
                    or not _visible(bar, row.get('latest_ingested_ms'))
                    or bar.get('source') and row.get('sources') != [bar['source']]):
                missing += 1
                continue
            buy, sell = float(row['buy_volume']), float(row['sell_volume'])
            total = buy + sell
            if total <= 0:
                missing += 1
                continue
            value = (buy - sell) / total if name == 'CVD_RATIO' else buy / total
            points.append((at + width, value))
        return points, {
            'status': 'AVAILABLE' if points else 'MISSING_FLOW_HISTORY',
            'expected_buckets': len(bars),
            'missing_buckets': missing,
            'coverage': (len(bars) - missing) / len(bars),
            'sources': sorted({src for row in groups.values() for src in row.get('sources', [])}),
            'aggregation': 'SUM_BASE_QUANTITIES',
            'cvd_origin': start,
            'cvd_definition': 'BUCKET_DELTA_OVER_BUCKET_TOTAL_VOLUME' if name == 'CVD_RATIO' else None,
        }

    def asset_series(self, name, symbol, period, bars):
        width = interval_minutes(period) * 60
        boundaries = sorted({int(b['timestamp']) for b in bars} | {int(b['timestamp']) + width for b in bars})
        from bisect import bisect_right
        cache_key = (symbol, tuple(boundaries))
        if cache_key not in self._oi_cache:
            self._oi_cache[cache_key] = self.repository.oi_boundary_records(symbol, boundaries)
        records = self._oi_cache[cache_key]
        indexed = {}
        for key in ('open_interest', 'funding_rate'):
            # Choose the nearest sample before validation. A clock anomaly
            # cannot be hidden by an earlier sample from the same minute.
            points = sorted(((utc_seconds(r['ts']), r) for r in records if r.get(key) is not None),
                            key=lambda point: point[0])
            indexed[key] = ([p[0] for p in points], points)

        def at(boundary, key, bar):
            beginning = boundary == int(bar["timestamp"])

            def reject(reason):
                if self._rejected is not None:
                    side = "begin" if beginning else "end"
                    self._rejected.setdefault((int(bar["timestamp"]) + width, name), []).append(side + "_" + reason)
                return None

            times, points = indexed[key]
            i = bisect_right(times, boundary) - 1
            if i < 0 or times[i] < boundary - 60:
                return reject("missing")
            row = points[i][1]
            if not metric_clock_ok(row):
                return reject("clock")
            if not row.get('source') or bar.get('source') and row['source'] != bar['source']:
                return reject("source")
            if not isfinite(row[key]) or key == "open_interest" and (row[key] < 0 or beginning and row[key] == 0):
                return reject("value")
            if not _visible(bar, max(utc_millis(row['ts']), utc_millis(row['ingested_at']))):
                return reject("late")
            return float(row[key]), row['source']

        points = []
        for bar in bars:
            start = int(bar['timestamp'])
            end = start + width
            if name == 'FUNDING_RATE':
                value = at(end, 'funding_rate', bar)
                if value is not None:
                    points.append((end, value[0] * 100))
            else:
                begin, finish = at(start, 'open_interest', bar), at(end, 'open_interest', bar)
                if begin and finish and begin[1] == finish[1]:
                    points.append((end, (finish[0] / begin[0] - 1) * 100))
                elif begin and finish and self._rejected is not None:
                    self._rejected[(end, name)] = ["mixed_sources"]
        return points, {
            'status': 'COMPLETE' if len(points) == len(bars) else 'OI_HISTORY_GAP',
            'expected_buckets': len(bars),
            'actual_buckets': len(points),
            'snapshot_only': True,
        }

    def depth_series(self, symbol, period, bars):
        width = interval_minutes(period) * 60
        points = []
        if len(bars) == 1:
            end = int(bars[0]['timestamp']) + width
            query_start = end - 60
            cache_key = ('single', symbol, query_start, end)
            if cache_key not in self._depth_cache:
                narrow = getattr(self.repository, 'orderbook_depth_records', None)
                if callable(narrow):
                    rows = narrow(symbol, query_start, end, limit=60)
                else:
                    rows = self.repository.recent_records('market_orderbook_1m', symbol, query_start, end, limit=60)
                self._depth_cache[cache_key] = rows
            rows = self._depth_cache[cache_key]
        else:
            start = int(bars[0]['timestamp'])
            end = int(bars[-1]['timestamp']) + width
            cache_key = ('multi', symbol, width, start, end)
            if cache_key not in self._depth_cache:
                self._depth_cache[cache_key] = self.repository.orderbook_depth_records(
                    symbol, start + width - 60, end, closing_width=width, limit=(end-start)//width,
                )
            rows = self._depth_cache[cache_key]
        by_time = {int(utc_seconds(r['ts'])): r for r in rows}
        for bar in bars:
            end = int(bar['timestamp']) + width
            row = by_time.get(end - 60)
            if (not row or row.get('ingested_at') is None or row.get('last_observed_at') is None
                    or not _visible(bar, utc_millis(row['ingested_at']))
                    or bar.get('source') and bar['source'] != row.get('source')):
                continue
            if book_issue(utc_millis(row['ts']), utc_millis(row['last_observed_at']),
                          utc_millis(row['ingested_at']), row.get('sample_count')):
                continue
            bid, ask = row.get('bid_depth_avg'), row.get('ask_depth_avg')
            if bid is not None and ask is not None and isfinite(bid) and isfinite(ask) and bid >= 0 and ask > 0:
                points.append((end, float(bid) / float(ask)))
        return points, {
            'status': 'COMPLETE' if len(points) == len(bars) else 'ORDERBOOK_HISTORY_GAP',
            'expected_buckets': len(bars),
            'actual_buckets': len(points),
            'source': 'EXISTING_MINUTE_ORDERBOOK',
        }
