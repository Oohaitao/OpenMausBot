"""Private, bounded, ID-addressed research artifacts. Paths never come from models."""
import hashlib
import json
import os
from pathlib import Path
from uuid import UUID, uuid4

MAX_ARTIFACT = 10 * 1024 * 1024
# Platform-frozen minute input is separate from generated code/results. A valid
# 180-day window exceeds the output quota without producing any Python output.
MAX_DATASET = int(os.getenv('RESEARCH_DATASET_MAX_MB', '256')) * 1024 * 1024
READABLE = {'research.py', 'manifest.json', 'result.json', 'stdout.log', 'stderr.log', 'dataset.json', 'canonical_minutes.json', 'continuation.json', 'done.json', 'diagnostics.json'}


DATASET_FILES = {'dataset.json', 'canonical_minutes.json', 'continuation.json'}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


class ArtifactStore:
    def __init__(self, root=None):
        self.root = Path(root or os.getenv('RESEARCH_ARTIFACT_ROOT') or '/app/data/research-experiments').absolute()
        if any(p.is_symlink() for p in [self.root, *self.root.parents]):
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)

    def directory(self, identifier, create=False):
        if str(UUID(identifier)) != identifier:
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        path = self.root / identifier
        if path.is_symlink():
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        if create:
            path.mkdir(mode=0o700, exist_ok=False)
        if not path.is_dir() or path.resolve().parent != self.root.resolve():
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        return path

    def write(self, identifier, name, data):
        if name not in READABLE:
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        data = data if isinstance(data, bytes) else encoded(data)
        if len(data) > (MAX_DATASET if name in DATASET_FILES else MAX_ARTIFACT):
            raise ValueError('RESEARCH_DATASET_TOO_LARGE' if name in DATASET_FILES else 'PYTHON_ARTIFACT_TOO_LARGE')
        directory = self.directory(identifier)
        target = directory / name
        if target.is_symlink():
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        temp = directory / ('.' + uuid4().hex)
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
        os.replace(temp, target)
        return {'name': name, 'sha256': sha(data), 'bytes': len(data)}

    def read(self, identifier, name, limit=None):
        if name not in READABLE:
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        limit = limit if limit is not None else MAX_DATASET if name in DATASET_FILES else MAX_ARTIFACT
        path = self.directory(identifier) / name
        fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
        import stat
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                raise ValueError('PYTHON_ARTIFACT_TOO_LARGE')
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError('PYTHON_ARTIFACT_TOO_LARGE')
        return data

    def remove(self, identifier):
        directory = self.directory(identifier)
        entries = list(directory.iterdir())
        if any(p.is_symlink() or not p.is_file() for p in entries):
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        for path in entries:
            path.unlink()
        directory.rmdir()


def freeze_dataset(store, request, bars, funding, *, factor_catalog=None, funding_coverage=None,
                   factor_snapshot=None, configuration_snapshot=None):
    from .strategy_backtester import verify_minutes
    from services.factor_registry import FACTOR_BY_NAME
    definitions = factor_catalog if factor_catalog is not None else FACTOR_BY_NAME
    configured_names = {name for combo in request.factor_combinations for name in combo.factors}
    names = sorted(configured_names or (definitions if request.factor_selection == 'AUTO' else request.factors))
    from .strategy_schema import digest
    import time
    verify_minutes(bars)
    if request.end > int(time.time()) or any(int(b['timestamp']) + 60 > request.end for b in bars):
        raise ValueError('RESEARCH_FUTURE_DATA_REJECTED')
    inside = [b for b in bars if request.start <= int(b['timestamp']) < request.end]
    expected = (request.end // 60 - (request.start + 59) // 60)
    if not inside or len(inside) < expected:
        raise ValueError('RESEARCH_DATA_INCOMPLETE')
    # The entire configured window is historical research evidence, not an OOS split.
    cutoff = request.end
    train = [b for b in bars if int(b['timestamp']) + 60 <= cutoff]
    payload = {'research_start':request.start,
        'warmup_policy':'Bars before research_start are indicator warmup only; never count them as events, returns or samples.',
        'bars': [dict(b) for b in train],
        'funding': {str(k): v for k, v in (funding or {}).items() if int(k) <= cutoff},
        'configured_funding_rate': request.funding_rate,
        'training_cutoff': cutoff, 'oos_included': False,
        'evidence_kind': 'CONFIGURED_WINDOW_ROLLING_REPLAY', 'cost_basis': 'POSITION_MARGIN'}
    if (not factor_snapshot or not factor_snapshot.get('snapshot_hash')
            or not factor_snapshot.get('rows')):
        raise ValueError('FACTOR_SNAPSHOT_REQUIRED')
    payload['factor_snapshot'] = {
        'source': factor_snapshot.get('source', 'postgresql.factor_values'),
        'snapshot_hash': factor_snapshot['snapshot_hash'],
        'factor_names': list(factor_snapshot.get('factor_names', [])),
        'rows': [dict(row) for row in factor_snapshot.get('rows', [])],
    }
    if hasattr(bars, 'period_bars'):
        from .research_period_data import ResearchMinutes
        from .strategy_backtester import aggregate
        from services.research_record_encoding import encode_record_groups
        training_minutes = ResearchMinutes(train, bars.period_bars)
        selected_periods = list(dict.fromkeys([*request.factor_periods, request.matching_timeframe]))
        default_period = request.matching_timeframe
        payload['periods'] = {period: {'interval': period,
            'source': request.market_source, 'aggregation_engine': 'CLICKHOUSE',
            'bars': encode_record_groups(aggregate(training_minutes, period))}
            for period in selected_periods}
        payload.pop('bars')
        payload.update(schema_version='research_period_dataset_v2', bars_period=default_period,
            bars_contract='Runtime dataset is a dict: dataset["bars"] aliases the selected period; dataset["periods"][period]["bars"] holds each selected timeframe. No minute bars are included. Canonical minute replay remains platform-only.')
    raw = encoded(payload)
    identifier = str(uuid4())
    store.directory(identifier, create=True)
    entry = store.write(identifier, 'dataset.json', raw)
    # v2 exposes period aggregates to Python. Canonical minute inputs remain
    # a separate immutable evidence file, never part of the model payload.
    canonical = None
    if 'periods' in payload:
        canonical = store.write(identifier, 'canonical_minutes.json', {
            'schema_version':'alpha_canonical_minutes_v1',
            'training_cutoff':cutoff, 'bars':[dict(b) for b in train]})
    manifest = {'schema_version': 'alpha_research_dataset_v1', 'dataset_id': identifier,
        'account_id': request.account_id, 'symbol': request.symbol, 'market_source': request.market_source,
        'start': request.start, 'end': request.end, 'observed_asof': int(time.time()),
        'evidence_kind': 'CONFIGURED_WINDOW_ROLLING_REPLAY', 'cost_basis': 'POSITION_MARGIN',
        'training_cutoff': cutoff, 'rows': len(train), 'data_hash': sha(raw),
        'factor_definitions': [{'name': n, 'definition_hash': digest(definitions[n])}
            for n in names],
        'funding_coverage':funding_coverage, 'configured_funding_rate': request.funding_rate,
        'funding_source': 'FROZEN_ACCOUNT_RESEARCH_CONFIGURATION' if request.funding_rate is not None else 'FROZEN_MARKET_EVIDENCE_IF_AVAILABLE',
        'factor_catalog_hash': digest({n:definitions[n] for n in names}),
        'factor_snapshot_hash': factor_snapshot['snapshot_hash'],
        'factor_snapshot_row_count': len(factor_snapshot.get('rows', [])),
         'factor_catalog': {n:definitions[n] for n in names}, 'files': [entry], 'quality': 'COMPLETE', 'oos_included': False}
    if configuration_snapshot:
        manifest.update(config_revision=configuration_snapshot.get('revision'),
                       risk_version=configuration_snapshot.get('risk_policy_version'),
                       factor_snapshot_id=configuration_snapshot.get('factor_snapshot_hash'),
                       data_cutoff=request.end)
    if 'periods' in payload:
        manifest.update(schema_version='alpha_research_dataset_v2',
            aggregation_engine='CLICKHOUSE', bars_period=payload['bars_period'],
            rows=len(aggregate(training_minutes, default_period)), training_minute_rows=len(train),
            period_rows={period:len(group['bars']['data']) if isinstance(group['bars'],dict) else len(group['bars']) for period,group in payload['periods'].items()},
            minute_rows_for_platform_replay=len(bars))
    manifest['retention_policy'] = 'DURABLE_RESEARCH_EVIDENCE'
    if canonical:
        manifest['canonical_minutes'] = canonical
        manifest['files'].append(canonical)
    store.write(identifier, 'manifest.json', manifest)
    return manifest


def freeze_equity_experiment_dataset(store, job, request, product, features, prepared, *, initial_equity):
    scope = {'market_type': 'US_EQUITY', 'instrument_id': request.instrument_id,
             'account_id': request.account_id, 'owner_id': job['owner_id']}
    bars = [dict(bar, available_at=max(
        int(bar['timestamp']) + 60, (max(bar['observed_at_ms'], bar['received_at_ms']) + 999) // 1000))
        for bar in prepared['bars']]
    excluded = sum(bar['available_at'] > request.end for bar in bars)
    bars = [bar for bar in bars if bar['available_at'] <= request.end]
    bars_known_at_cutoff = len(bars)
    if not bars_known_at_cutoff:
        raise ValueError('EQUITY_PYTHON_TRAINING_BARS_UNAVAILABLE')
    factor_rows = []
    for (name, period), samples in sorted(features.items()):
        for (available_at, value), proof in zip(samples, samples.provenance, strict=True):
            if proof.get('instrument_id') != request.instrument_id:
                raise ValueError('EQUITY_FACTOR_INSTRUMENT_MISMATCH')
            if available_at <= request.end:
                factor_rows.append({**proof, 'name': name, 'period': period, 'value': value,
                                    'available_at': available_at})
    if not factor_rows:
        raise ValueError('EQUITY_PYTHON_TRAINING_FACTORS_UNAVAILABLE')
    scope.update(start=request.start, end=request.end, as_of=prepared['as_of'])
    factor_snapshot = {'snapshot_hash': sha(encoded(factor_rows)), 'rows': factor_rows}
    metadata = {**scope, 'training_cutoff': request.end, 'topic_key': request.topic_key,
                'evidence_kind': 'CONFIGURED_WINDOW_PYTHON_RESEARCH', 'oos_included': False,
                'session_evidence_hash': prepared['session_evidence_hash'],
                'baseline': prepared['baseline']}
    costs = {'fee_rate': request.fee_rate, 'slippage': request.slippage, 'source': request.cost_source,
             'quote_currency': product['quote_currency'], 'fee_basis': 'FILL_QUOTE_NOTIONAL',
             'initial_equity': initial_equity, 'half_spreads': prepared['half_spreads'],
             'funding': prepared['settlements'], 'funding_coverage': prepared['funding_coverage']}
    payload = {**metadata, 'schema_version': 'equity_python_dataset_v1',
               'research_start': request.start, 'bars': bars, 'factor_snapshot': factor_snapshot,
               'instrument': product, 'configured_costs': costs,
               **({'quote_conversion': prepared['quote_conversion']} if 'quote_conversion' in prepared else {}),
               'corporate_action_evidence': prepared['corporate_action_evidence'],
               'coverage': {'expected_minutes': prepared['expected_minutes'], 'bars_known_at_cutoff': bars_known_at_cutoff,
                            'nontrading_minutes': prepared['nontrading_minutes'], 'bars_excluded_after_cutoff': excluded}}
    identifier = str(uuid4())
    store.directory(identifier, create=True)
    entry = store.write(identifier, 'dataset.json', encoded(payload))
    manifest = {**metadata, 'schema_version': payload['schema_version'], 'dataset_id': identifier,
                'data_hash': entry['sha256'], 'rows': len(bars), 'files': [entry],
                'market_source': product['venue'], 'symbol': product['venue_symbol'],
                'factor_snapshot_hash': factor_snapshot['snapshot_hash']}
    store.write(identifier, 'manifest.json', manifest)
    return manifest


def read_frozen_replay(store, manifest):
    """Reopen the exact frozen input, without requesting newer market data."""
    raw=store.read(manifest['dataset_id'],'dataset.json')
    if sha(raw)!=manifest['data_hash']:
        raise ValueError('PYTHON_INPUT_HASH_MISMATCH')
    payload=json.loads(raw)
    if payload.get('training_cutoff')!=manifest['training_cutoff'] or payload.get('oos_included') is not False:
        raise ValueError('RESEARCH_FROZEN_EVIDENCE_MISMATCH')
    if 'periods' in payload:
        proof=manifest.get('canonical_minutes')
        if not proof or proof.get('name')!='canonical_minutes.json':
            raise ValueError('RESEARCH_CANONICAL_MINUTES_NOT_ARCHIVED')
        minute_raw=store.read(manifest['dataset_id'],proof['name'])
        if sha(minute_raw)!=proof['sha256'] or len(minute_raw)!=proof['bytes']:
            raise ValueError('RESEARCH_CANONICAL_MINUTES_HASH_MISMATCH')
        canonical=json.loads(minute_raw)
        if canonical.get('training_cutoff')!=manifest['training_cutoff']:
            raise ValueError('RESEARCH_FROZEN_EVIDENCE_MISMATCH')
        from .research_period_data import ResearchMinutes
        periods={}
        for period,group in payload['periods'].items():
            rows=group['bars']
            periods[period]=[dict(zip(rows['columns'],r)) for r in rows['data']] if isinstance(rows,dict) else rows
        bars=ResearchMinutes(canonical['bars'],periods)
    else:
        bars=payload['bars']
    from .strategy_backtester import verify_minutes
    verify_minutes(bars)
    if any(int(row['timestamp'])+60>manifest['training_cutoff'] for row in bars):
        raise ValueError('RESEARCH_FUTURE_DATA_REJECTED')
    return bars,{int(k):v for k,v in payload['funding'].items()},payload['factor_snapshot']
