"""Small, versioned model context used by Autonomous Quant Researcher.

The training dataset remains an artifact reference.  This module deliberately
does not serialize the frozen OHLCV ledger into a model prompt.  Every repeated
table has its own columns so fields from different periods cannot be mixed.
"""
from typing import Any
from pydantic import Field
from .strategy_schema import Strict, TIMEFRAMES
from .evidence_hash import digest


class ColumnarGroup(Strict):
    columns: list[str] = Field(default_factory=list, max_length=100)
    data: list[list[Any]] = Field(default_factory=list, max_length=10000)


class ContextProvenance(Strict):
    market_data_source: str
    factor_data_source: str = 'postgresql'
    window: dict = Field(default_factory=dict)
    row_counts: dict[str, int] = Field(default_factory=dict)
    factor_snapshot_hash: str | None = None


class ResearchMarketContext(Strict):
    schema_version: str = 'research_market_context_v1'
    as_of: int
    symbol: str
    venue: str
    matching_timeframe: str
    factor_combinations: list[str] = Field(default_factory=list)
    research_conclusions: ColumnarGroup = Field(default_factory=ColumnarGroup)
    macro_digest: dict = Field(default_factory=dict)
    factor_4h: ColumnarGroup = Field(default_factory=ColumnarGroup)
    factor_1h: ColumnarGroup = Field(default_factory=ColumnarGroup)
    execution_3m: ColumnarGroup = Field(default_factory=ColumnarGroup)
    market_analysis_4h_segments: ColumnarGroup = Field(default_factory=ColumnarGroup)
    provenance: ContextProvenance


def columnar(rows: list[dict], *, fields: list[str] | None = None, limit: int = 2000) -> dict:
    """Encode homogeneous records without dropping nulls or renaming fields."""
    if not rows or limit == 0:
        return {'columns': fields or [], 'data': []}
    if fields:
        columns = list(fields)
    else:
        # Preserve first-seen business-field order while retaining fields that
        # occur only in later records.  Dropping them would make the model
        # input depend on which record happened to be first.
        columns = []
        for row in rows:
            for key in row:
                if key not in columns:
                    columns.append(key)
    # A missing key is represented as null in its original position.
    return {'columns': columns, 'data': [[row.get(key) for key in columns] for row in rows[-limit:]]}


def derive_context_windows(*, analysis_timeframe: str, execution_timeframe: str,
                           factor_periods: list[str]) -> dict[str, int]:
    """Derive prompt windows from the time model; never from account inputs.

    One closed analysis interval is the high-timeframe context.  That interval
    naturally contains one 4h value, four 1h values, and the corresponding
    number of execution buckets.  The values are an implementation detail of
    the model projection and are recorded in provenance for audit only.
    """
    if analysis_timeframe not in TIMEFRAMES or execution_timeframe not in TIMEFRAMES:
        raise ValueError('RESEARCH_CONTEXT_TIMEFRAME_INVALID')
    analysis_seconds = TIMEFRAMES[analysis_timeframe]
    execution_seconds = TIMEFRAMES[execution_timeframe]
    if analysis_seconds % execution_seconds:
        raise ValueError('ANALYSIS_EXECUTION_RATIO_INVALID')
    return {
        'context_4h_bars': max(1, analysis_seconds // TIMEFRAMES['4h']) if '4h' in factor_periods else 0,
        'context_1h_bars': max(1, analysis_seconds // TIMEFRAMES['1h']) if '1h' in factor_periods else 0,
        'context_3m_bars': max(1, analysis_seconds // execution_seconds),
    }


def build_research_market_context(*, context: dict, as_of: int, symbol: str,
                                  venue: str, matching_timeframe: str,
                                  factor_combinations: list[str] | None = None,
                                  factor_snapshot_hash: str | None = None,
                                  factor_rows: dict[str, list[dict]] | None = None,
                                  analysis_timeframe: str,
                                  execution_timeframe: str,
                                  context_4h_bars: int | None = None,
                                  context_1h_bars: int | None = None,
                                  context_3m_bars: int | None = None) -> dict:
    if (analysis_timeframe not in TIMEFRAMES or matching_timeframe not in TIMEFRAMES
            or execution_timeframe not in TIMEFRAMES):
        raise ValueError('RESEARCH_CONTEXT_TIMEFRAME_INVALID')
    if TIMEFRAMES[analysis_timeframe] % TIMEFRAMES[execution_timeframe]:
        raise ValueError('ANALYSIS_EXECUTION_RATIO_INVALID')
    derived = derive_context_windows(analysis_timeframe=analysis_timeframe,
                                     execution_timeframe=execution_timeframe,
                                     factor_periods=list(factor_combinations or []))
    context_4h_bars = derived['context_4h_bars'] if context_4h_bars is None else int(context_4h_bars)
    context_1h_bars = derived['context_1h_bars'] if context_1h_bars is None else int(context_1h_bars)
    context_3m_bars = derived['context_3m_bars'] if context_3m_bars is None else int(context_3m_bars)
    dataset = context.get('dataset') or {}
    bars = list(dataset.get('bars') or [])
    if not bars:
        encoded_period = (dataset.get('periods') or {}).get(matching_timeframe, {}).get('bars')
        if isinstance(encoded_period, dict) and isinstance(encoded_period.get('columns'), list):
            columns = encoded_period['columns']
            bars = [dict(zip(columns, row)) for row in (encoded_period.get('data') or [])]
    segment_width = TIMEFRAMES[execution_timeframe]
    research_start = dataset.get('research_start', dataset.get('start'))
    execution = [row for row in bars if int(row.get('timestamp', 0)) + segment_width <= as_of
                 and (research_start is None or int(row.get('timestamp', 0)) >= research_start)][-context_3m_bars:]
    # An analysis window is split into one segment per execution interval. Each row
    # carries the latest closed factor value available at that segment's
    # as-of time; a later 4h close can never leak into an earlier segment.
    width = TIMEFRAMES[analysis_timeframe]
    end = as_of - (as_of % segment_width)
    beginning = end - width
    if research_start is not None:
        beginning = max(beginning, (int(research_start) + segment_width - 1) // segment_width * segment_width)
    factor_rows = factor_rows or {}
    selected_periods = set(factor_combinations or [])
    def available_rows(period, segment_as_of):
        if period not in selected_periods:
            return []
        period_width = TIMEFRAMES.get(period)
        rows = []
        for row in factor_rows.get(period, []):
            timestamp = row.get('timestamp')
            if timestamp is None or period_width is None:
                continue
            try:
                if int(row["available_at"]) > segment_as_of:
                    continue
            except (KeyError, TypeError, ValueError, OverflowError):
                continue
            # FactorValue.timestamp is the period start. A row is usable only
            # after that period has closed, never merely because it started.
            if int(timestamp) + period_width <= segment_as_of:
                rows.append(row)
        return rows

    def latest_rows(period, segment_as_of):
        rows = available_rows(period, segment_as_of)
        latest = {}
        for row in sorted(rows, key=lambda item: int(item['timestamp'])):
            latest[row.get('factor_name')] = row
        return latest

    def source_columns(period):
        if period not in selected_periods:
            return []
        rows = (factor_rows or {}).get(period, [])
        columns = []
        for row in rows:
            for key in row:
                if key not in columns:
                    columns.append(key)
        return columns

    def recent_buckets(period, count):
        # FactorValue is long-form: one timestamp contains multiple factors.
        # A context bar count limits timestamps, never individual factor rows.
        rows = available_rows(period, as_of)
        timestamps = sorted({int(row['timestamp']) for row in rows})
        selected = set(timestamps[-count:]) if count > 0 else set()
        return [row for row in rows if int(row['timestamp']) in selected]
    segments = []
    segment_count = max(0, (end - beginning) // segment_width)
    for i in range(segment_count):
        # Rolling research ends at the latest closed execution interval, not
        # the previous wall-clock 4h boundary. Respect the actual train start.
        segment_start = beginning + i * segment_width
        segment_end = segment_start + segment_width
        segments.append({'segment_start': segment_start,
                         'segment_end_exclusive': segment_end,
                         'as_of': segment_end,
                          'execution_timeframe': execution_timeframe,
                         'factor_4h': latest_rows('4h', segment_end),
                         'factor_1h': latest_rows('1h', segment_end),
                         'execution_rows': sum(1 for row in execution
                                               if segment_start <= int(row.get('timestamp', 0)) < segment_end)})
    conclusions = context.get('research_conclusions') or context.get('previous_research') or []
    if isinstance(conclusions, dict):
        conclusions = [conclusions]
    macro = context.get('macro_latest') or {'status': 'EMPTY'}
    result = ResearchMarketContext(
        as_of=as_of, symbol=symbol, venue=venue, matching_timeframe=matching_timeframe,
        factor_combinations=list(factor_combinations or []),
        research_conclusions=ColumnarGroup.model_validate(columnar(conclusions, limit=50)),
        macro_digest=macro,
        factor_4h=ColumnarGroup.model_validate(columnar(recent_buckets('4h', context_4h_bars), fields=source_columns('4h'))),
        factor_1h=ColumnarGroup.model_validate(columnar(recent_buckets('1h', context_1h_bars), fields=source_columns('1h'))),
        execution_3m=ColumnarGroup.model_validate(columnar(execution, limit=context_3m_bars)),
        market_analysis_4h_segments=ColumnarGroup.model_validate(columnar(segments)),
        provenance=ContextProvenance(market_data_source='frozen_training_dataset',
            window={'as_of': as_of, 'training_cutoff': dataset.get('training_cutoff'),
                    'analysis_timeframe': analysis_timeframe, 'matching_timeframe': matching_timeframe,
                    'execution_timeframe': execution_timeframe,
                    'context_4h_bars': context_4h_bars, 'context_1h_bars': context_1h_bars,
                    'context_3m_bars': context_3m_bars},
            row_counts={'research_conclusions': len(conclusions), 'execution_3m': len(execution),
                        'factor_4h': len(available_rows('4h', as_of)),
                        'factor_1h': len(available_rows('1h', as_of)),
                        'market_analysis_4h_segments': len(segments)},
            factor_snapshot_hash=factor_snapshot_hash),
    )
    return {**result.model_dump(), 'context_hash': digest(result.model_dump())}


def model_market_context(context: dict) -> dict:
    """Lossless model-boundary projection of repeated segment factor records.

    Internal calculations and the original context/hash remain unchanged.
    Every distinct factor record is sent once, with exact values and nulls.
    Segment cells reference the corresponding period table by zero-based row
    index, so each historical as-of snapshot can be reconstructed exactly.
    """
    from copy import deepcopy
    value = deepcopy(context)
    segments = value.get('market_analysis_4h_segments', {})
    for group_name in ('factor_4h', 'factor_1h'):
        group = value.get(group_name, {'columns': [], 'data': []})
        records = [dict(zip(group['columns'], row)) for row in group.get('data', [])]
        indices = {digest(row): i for i, row in enumerate(records)}
        columns = list(group.get('columns', []))
        if group_name not in segments.get('columns', []):
            continue
        column = segments['columns'].index(group_name)
        for segment in segments.get('data', []):
            references = {}
            for name, record in segment[column].items():
                identity = digest(record)
                if identity not in indices:
                    indices[identity] = len(records)
                    records.append(record)
                references[name] = indices[identity]
                for key in record:
                    if key not in columns:
                        columns.append(key)
            segment[column] = {'row_indices_by_factor': references}
        value[group_name] = columnar(records, fields=columns, limit=len(records))
    value['factor_reference_contract'] = {
        'index_base': 0,
        'instruction': 'Each segment factor_4h/factor_1h cell contains row_indices_by_factor. '
            'Resolve each index against data in the same named period group using that group columns. '
            'These are the exact factor records available at segment as_of; do not use later rows. '
            'Shared tables include both recent context buckets and every referenced historical record. '
            'No factor values, fields, nulls or segment observations were removed.',
        'source_context_hash': context.get('context_hash'),
    }
    value['projection_hash'] = digest(value)
    return value
