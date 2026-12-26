"""Private native quant routes for stored news and market signals."""
import json
import os
import time
from datetime import date, datetime, timedelta, timezone
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.canonical_market.source import get_primary_source, equity_underlying_id, require_market_instrument
from services.news.equity_corporate_actions import (
    CorporateActionsUnavailable, fetch_corporate_actions, read_corporate_actions, read_corporate_action_coverage,
    save_corporate_action_collection,
)
from services.news.sec_edgar_adapter import SecEvidenceUnavailable, fetch_evidence, read_evidence, save_evidence
from services.news_collection import write_engine, collection_health, publication_coverage
from services.news_factor_evidence import news_factor_asof
from services.news_market_context import load_market_context
from services.news_publication import CLASSIFIER_NAMESPACE, DigestRequest, NAMESPACE, queue_digest
from services.news_schedules import MacroScheduleWrite, read_macro_schedule, save_macro_schedule
from services.signal_runtime import read_states
from services.signal_workbench import DeleteSignalRecord, Period, PoolWrite, ReplayRequest, SignalWrite, verify_pool_hit
from services.signal_workbench import MarketType, analyze, delete_record, equity_signal_baselines, replay, save_pool, save_signal, signal_exchange, signal_writer_status
from services.wallet_signal_runtime import wallet_status


router = APIRouter()
Venue = Literal['hyperliquid', 'binance']
Symbol = Annotated[str, Query(min_length=1, max_length=20, pattern=r'^[A-Za-z0-9][A-Za-z0-9:._/-]*$')]
Identity = Annotated[int, Header(gt=0, le=2147483647)]
Account = Annotated[int, Query(gt=0, le=2147483647)]
Instrument = Annotated[str, Query(min_length=1, max_length=512)]
Timestamp = Annotated[int, Query(ge=0, le=253402300799)]


class EquityEvidenceRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    account_id: Annotated[int, Field(gt=0, le=2147483647)]
    instrument_id: Annotated[str, Field(min_length=1, max_length=512)]


class SecCollectRequest(EquityEvidenceRequest):
    start: Annotated[int, Field(ge=0, le=253402300799)]
    end: Annotated[int, Field(ge=0, le=253402300799)]


class CorporateActionsCollectRequest(EquityEvidenceRequest):
    start_date: date
    end_date: date


def equity_evidence_scope(connection, owner, account, instrument_id, source):
    require_owned_account(account, owner, connection=connection, market_type='US_EQUITY')
    try:
        instrument = require_market_instrument('US_EQUITY', instrument_id, connection=connection)
    except ValueError as error:
        raise HTTPException(404, 'US_EQUITY instrument not found') from error
    return {'market_type': 'US_EQUITY', 'instrument_id': instrument_id,
            'underlying_id': instrument['underlying_id'], 'source': source}


def _storage_reason(error):
    sqlstate = getattr(error.orig, 'pgcode', None) or getattr(error.orig, 'sqlstate', None)
    if sqlstate == '42P01':
        return 'EQUITY_EVIDENCE_MIGRATION_REQUIRED'
    if sqlstate == '42501':
        return 'EQUITY_EVIDENCE_DATABASE_PERMISSION_REQUIRED'
    raise error


def _equity_evidence_page(scope, *, cutoff, items=(), offset=0, has_more=False, reason=None):
    return {**scope, 'status': 'available' if items else 'unavailable', 'reason': reason,
            'as_of': cutoff, 'items': list(items), 'offset': offset, 'has_more': has_more}


def read_shared_macro_facts(connection, owner, start, end, cutoff, *, limit, offset):
    rows = connection.execute(text("""
        WITH latest_facts AS (
            SELECT DISTINCT ON (fact ->> 'id')
                   fact, publication.id AS digest_id, publication.evidence_hash,
                   publication.available_at AS digest_available_at
            FROM macro_digest_versions publication
            CROSS JOIN LATERAL jsonb_array_elements(CAST(publication.facts AS jsonb)) AS f(fact)
            WHERE publication.owner_id = :owner AND publication.available_at BETWEEN :start AND :cutoff
              AND fact ->> 'id' IS NOT NULL
            ORDER BY fact ->> 'id', publication.available_at DESC, publication.window_end DESC, publication.id DESC
        )
        SELECT fact ->> 'id' AS id, fact ->> 'title' AS title, fact ->> 'summary' AS summary,
               fact ->> 'source' AS source, fact ->> 'url' AS source_url,
               CAST(fact ->> 'published_at' AS bigint) AS published_at,
               CAST(fact ->> 'available_at' AS bigint) AS received_at, digest_id, evidence_hash, digest_available_at,
               GREATEST(digest_available_at, CAST(fact ->> 'available_at' AS bigint),
                        CAST(fact ->> 'published_at' AS bigint)) AS available_at
        FROM latest_facts
        WHERE fact -> 'symbols' = '["_MACRO"]'::jsonb AND fact ->> 'upcoming' = 'false'
          AND CAST(fact ->> 'published_at' AS bigint) >= :start
          AND CAST(fact ->> 'published_at' AS bigint) < :end
          AND CAST(fact ->> 'published_at' AS bigint) <= :cutoff
          AND CAST(fact ->> 'available_at' AS bigint) <= :cutoff
        ORDER BY published_at DESC, id
        LIMIT :limit OFFSET :offset
    """), {'owner': owner, 'start': start, 'end': end, 'cutoff': cutoff,
           'limit': limit + 1, 'offset': offset}).mappings().all()
    return [dict(row) for row in rows[:limit]], len(rows) > limit


def utc_iso(value):
    return value.replace(tzinfo=value.tzinfo or timezone.utc).isoformat() if value is not None else None


def decode_row(row, objects=(), arrays=(), timestamps=()):
    result = dict(row)
    for key in (*objects, *arrays):
        value = result[key]
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except json.JSONDecodeError:
                value = value if key == 'market_regime' else None
        if key in arrays and not isinstance(value, list):
            value = []
        if key in ('trigger_condition', 'source_config') and not isinstance(value, dict):
            value = {}
        result[key] = value
    for key in timestamps:
        result[key] = utc_iso(result[key])
    return result


@router.get('/news/articles')
def articles(symbol: Symbol | None = None, source: Annotated[str | None, Query(max_length=255)] = None,
             sentiment: Literal['bullish', 'bearish', 'neutral'] | None = None,
             hours: Annotated[int, Query(ge=1, le=168)] = 24,
             offset: Annotated[int, Query(ge=0, le=10000)] = 0,
             limit: Annotated[int, Query(ge=1, le=50)] = 20):
    end = datetime.now(timezone.utc).replace(tzinfo=None)
    filters = ['published_at >= :start', 'published_at <= :end']
    values = {'start': end - timedelta(hours=hours), 'end': end, 'offset': offset, 'limit': limit + 1}
    if symbol:
        filters.append("(POSITION(:symbol_key IN symbols) > 0 OR POSITION('\"_MACRO\"' IN symbols) > 0)")
        values['symbol_key'] = json.dumps(symbol.upper())
    if source:
        filters.append('source_domain = :source')
        values['source'] = source
    if sentiment:
        filters.append('sentiment = :sentiment')
        values['sentiment'] = sentiment
    condition = ' AND '.join(filters)
    with read_engine().connect() as connection:
        rows = connection.execute(text(f'''
            SELECT id, source_domain, source_url, title, summary, published_at, symbols, sentiment,
                   sentiment_source, ai_summary, relevance_score
            FROM news_articles WHERE {condition}
            ORDER BY published_at DESC, id DESC LIMIT :limit OFFSET :offset
        '''), values).mappings().all()
    items = [decode_row(row, arrays=('symbols',), timestamps=('published_at',)) for row in rows[:limit]]
    return {'items': items, 'offset': offset, 'has_more': len(rows) > limit}


@router.get('/news/market-context')
def market_context(symbol: Symbol, source: Venue, hours: Annotated[int, Query(ge=1, le=168)] = 24):
    return load_market_context(symbol, source, hours)


@router.get('/news/equity-sec')
def equity_sec_evidence(account_id: Account, instrument_id: Instrument, start: Timestamp, end: Timestamp,
                        x_quant_user_id: Identity, as_of: Timestamp | None = None,
                        kind: Literal['filing', 'fundamental'] | None = None,
                        offset: Annotated[int, Query(ge=0, le=10000)] = 0,
                        limit: Annotated[int, Query(ge=1, le=500)] = 100):
    if start >= end:
        raise HTTPException(422, 'start must be less than end')
    now = int(time.time())
    cutoff = min(as_of, now) if as_of is not None else now
    with read_engine().connect() as connection:
        scope = equity_evidence_scope(connection, x_quant_user_id, account_id, instrument_id, 'SEC_EDGAR')
        underlying = scope['underlying_id']
        if underlying is None:
            return _equity_evidence_page(scope, cutoff=cutoff, offset=offset, reason='UNDERLYING_UNMAPPED')
        try:
            items, has_more = read_evidence(connection, underlying, start, end, cutoff, kind=kind, limit=limit, offset=offset)
        except ProgrammingError as error:
            return _equity_evidence_page(scope, cutoff=cutoff, offset=offset, reason=_storage_reason(error))
    return _equity_evidence_page(scope, cutoff=cutoff, items=items, offset=offset,
                                 has_more=has_more, reason=None if items else 'SEC_EVIDENCE_MISSING')


@router.get('/news/equity-events')
def equity_event_evidence(account_id: Account, instrument_id: Instrument, start: Timestamp, end: Timestamp,
                          x_quant_user_id: Identity, as_of: Timestamp | None = None,
                          offset: Annotated[int, Query(ge=0, le=10000)] = 0,
                          limit: Annotated[int, Query(ge=1, le=500)] = 100):
    if start >= end:
        raise HTTPException(422, 'start must be less than end')
    now = int(time.time())
    cutoff = min(as_of, now) if as_of is not None else now
    with read_engine().connect() as connection:
        scope = equity_evidence_scope(connection, x_quant_user_id, account_id, instrument_id, 'EQUITY_EVENTS')
        underlying = scope['underlying_id']
        try:
            macro, has_more = read_shared_macro_facts(connection, x_quant_user_id, start, end, cutoff,
                                                       limit=limit, offset=offset)
            macro_page = _equity_evidence_page({}, cutoff=cutoff, items=macro, offset=offset,
                                              has_more=has_more, reason=None if macro else 'SHARED_MACRO_EVIDENCE_MISSING')
        except ProgrammingError as error:
            macro_page = _equity_evidence_page({}, cutoff=cutoff, offset=offset, reason=_storage_reason(error))
            connection.rollback()
        if underlying is None:
            sec_page = _equity_evidence_page({}, cutoff=cutoff, offset=offset, reason='UNDERLYING_UNMAPPED')
        else:
            try:
                filings, has_more = read_evidence(connection, underlying, start, end, cutoff,
                                                   kind='filing', limit=limit, offset=offset)
                sec_page = _equity_evidence_page({}, cutoff=cutoff, items=filings, offset=offset,
                                                has_more=has_more, reason=None if filings else 'SEC_EVIDENCE_MISSING')
            except ProgrammingError as error:
                sec_page = _equity_evidence_page({}, cutoff=cutoff, offset=offset, reason=_storage_reason(error))
    return {**scope, 'as_of': cutoff, 'sources': {'macro': macro_page, 'sec': sec_page}}


@router.post('/news/equity-sec/collect')
def collect_equity_sec(request: SecCollectRequest, x_quant_user_id: Identity):
    now = int(time.time())
    if not request.start < request.end <= now or request.end - request.start > 366 * 86400:
        raise HTTPException(422, 'SEC collection needs a completed window of up to 366 days')
    with read_engine().connect() as connection:
        scope = equity_evidence_scope(connection, x_quant_user_id, request.account_id, request.instrument_id, 'SEC_EDGAR')
    underlying = scope['underlying_id']
    if underlying is None:
        return {**scope, 'status': 'unavailable', 'reason': 'UNDERLYING_UNMAPPED'}
    try:
        mapping = json.loads(os.environ.get('QUANT_SEC_CIK_BY_UNDERLYING_ID', '{}'))
        if not isinstance(mapping, dict):
            raise ValueError('Expected an object')
    except ValueError:
        return {**scope, 'status': 'unavailable', 'reason': 'SEC_CIK_CONFIG_INVALID'}
    cik = mapping.get(underlying)
    if cik is None:
        return {**scope, 'status': 'unavailable', 'reason': 'SEC_CIK_UNMAPPED'}
    writer = write_engine()
    try:
        evidence = fetch_evidence(str(cik), request.start, request.end, user_agent=os.getenv('QUANT_SEC_USER_AGENT'))
    except SecEvidenceUnavailable as error:
        return {**scope, 'status': 'unavailable', 'reason': str(error)}
    except (ValueError, KeyError, TypeError):
        return {**scope, 'status': 'unavailable', 'reason': 'SEC_RESPONSE_INVALID'}
    try:
        with writer.begin() as connection:
            save_evidence(connection, underlying, evidence)
    except ProgrammingError as error:
        return {**scope, 'status': 'unavailable', 'reason': _storage_reason(error)}
    classification = evidence.get('issuer_classification')
    observed = bool(classification and classification['code'])
    available = observed or bool(evidence['filings'])
    return {**scope, 'status': 'available' if available else 'unavailable',
            'reason': None if available else 'SEC_FILINGS_MISSING',
            'issuer_classification_observed': observed,
            'filing_count': len(evidence['filings']), 'fundamental_count': len(evidence['fundamentals'])}


@router.get('/news/equity-corporate-actions')
def equity_corporate_actions(account_id: Account, instrument_id: Instrument, start_date: date, end_date: date,
                             x_quant_user_id: Identity, as_of: Timestamp | None = None,
                             offset: Annotated[int, Query(ge=0, le=10000)] = 0,
                             limit: Annotated[int, Query(ge=1, le=500)] = 100):
    if start_date > end_date:
        raise HTTPException(422, 'start_date must be on or before end_date')
    now = int(time.time())
    cutoff = min(as_of, now) if as_of is not None else now
    with read_engine().connect() as connection:
        scope = equity_evidence_scope(connection, x_quant_user_id, account_id, instrument_id, 'ALPACA_CORPORATE_ACTIONS')
        underlying = scope['underlying_id']
        if underlying is None:
            return {**_equity_evidence_page(scope, cutoff=cutoff, offset=offset, reason='UNDERLYING_UNMAPPED'),
                    'coverage': None}
        try:
            items, has_more = read_corporate_actions(connection, underlying, start_date, end_date, cutoff,
                                                     limit=limit, offset=offset)
            coverage = read_corporate_action_coverage(connection, underlying, start_date, end_date, cutoff)
        except ProgrammingError as error:
            return {**_equity_evidence_page(scope, cutoff=cutoff, offset=offset, reason=_storage_reason(error)),
                    'coverage': None}
    page = _equity_evidence_page(scope, cutoff=cutoff, items=items, offset=offset, has_more=has_more,
                                 reason=None if items or coverage else 'CORPORATE_ACTIONS_EVIDENCE_MISSING')
    if coverage is not None:
        page['status'] = 'available'
    return {**page, 'coverage': coverage}


@router.post('/news/equity-corporate-actions/collect')
def collect_equity_corporate_actions(request: CorporateActionsCollectRequest, x_quant_user_id: Identity):
    if not 0 <= (request.end_date - request.start_date).days <= 365:
        raise HTTPException(422, 'Corporate actions collection needs an inclusive window of up to 366 days')
    with read_engine().connect() as connection:
        scope = equity_evidence_scope(connection, x_quant_user_id, request.account_id,
                                      request.instrument_id, 'ALPACA_CORPORATE_ACTIONS')
    underlying = scope['underlying_id'] or ''
    symbol = underlying.rsplit('/', 1)[-1]
    try:
        if equity_underlying_id(symbol) != underlying:
            raise ValueError('Unrecognized underlying')
    except ValueError:
        return {**scope, 'status': 'unavailable', 'reason': 'UNDERLYING_UNMAPPED'}
    writer = write_engine()
    started_at = time.time()
    try:
        observations = fetch_corporate_actions(
            symbol, request.start_date, request.end_date,
            key=os.getenv('ALPACA_DATA_KEY_ID'), secret=os.getenv('ALPACA_DATA_SECRET_KEY'),
        )
    except CorporateActionsUnavailable as error:
        return {**scope, 'status': 'unavailable', 'reason': str(error)}
    except (ValueError, KeyError, TypeError):
        return {**scope, 'status': 'unavailable', 'reason': 'ALPACA_RESPONSE_INVALID'}
    try:
        with writer.begin() as connection:
            coverage = save_corporate_action_collection(
                connection, underlying, request.start_date, request.end_date, observations, started_at=started_at,
            )
    except ProgrammingError as error:
        return {**scope, 'status': 'unavailable', 'reason': _storage_reason(error)}
    return {**scope, 'status': 'available', 'reason': None, 'count': len(observations), 'coverage': coverage}


@router.post('/signals/definition')
def signal_definition(request: SignalWrite):
    try:
        return save_signal(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.post('/signals/pool')
def signal_pool(request: PoolWrite):
    try:
        return save_pool(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.post('/signals/delete')
def delete_signal(request: DeleteSignalRecord):
    try:
        return delete_record(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.post('/signals/replay')
def signal_replay(request: ReplayRequest):
    try:
        return replay(request)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.get('/signals/analysis')
def signal_analysis(metric: Annotated[str, Query(min_length=1, max_length=100)],
                    symbol: Symbol, source: Venue, period: Period,
                    start: Annotated[int, Query(gt=0)], end: Annotated[int, Query(gt=0)],
                    market_type: MarketType = 'CRYPTO'):
    try:
        return analyze(metric, symbol, source, period, start, end, market_type)
    except ValueError as error:
        return {'state': 'UNAVAILABLE', 'reason': str(error)}


@router.get('/news/health')
def news_health(x_quant_user_id: Identity):
    return collection_health(x_quant_user_id)


@router.get('/news/macro')
def macro(x_quant_user_id: Identity, account_id: Account | None = None, symbol: Symbol | None = None,
          limit: Annotated[int, Query(ge=1, le=30)] = 10):
    now = int(time.time())
    with read_engine().connect() as connection:
        if account_id is not None:
            require_owned_account(account_id, x_quant_user_id, connection=connection, market_type=None)
        digests = connection.execute(text('''
            SELECT id, news_agent_run_id, evidence_hash, content_hash, window_start, window_end,
                   available_at, summary, facts, source_refs,
                   (SELECT o.state FROM ecosystem_memory_outbox o
                    WHERE o.owner_id = d.owner_id AND o.fact_key = 'macro:' || d.id) AS memory_state
            FROM macro_digest_versions d WHERE owner_id = :owner AND available_at <= :now
            ORDER BY available_at DESC, window_end DESC, id DESC LIMIT :limit
        '''), {'owner': x_quant_user_id, 'now': now, 'limit': limit}).mappings().all()
        definitions = connection.execute(text('''
            SELECT name, description FROM news_factor_definitions
            WHERE owner_id = :owner AND active ORDER BY name
        '''), {'owner': x_quant_user_id}).all()
        factors = []
        for definition in definitions:
            latest = news_factor_asof(connection, x_quant_user_id, definition.name, now)
            if latest is not None:
                factors.append({**latest, 'description': definition.description, 'expired': latest['expires_at'] <= now})
    items = [dict(row) for row in digests]
    if symbol:
        wanted = {symbol.upper(), '_MACRO'}
        for item in items:
            item['facts'] = [fact for fact in item['facts']
                             if not fact.get('symbols') or wanted.intersection(fact['symbols'])]
    return {'items': items, 'factors': factors}


@router.post('/news/macro')
def request_macro(request: DigestRequest, x_quant_user_id: Identity):
    return queue_digest(x_quant_user_id, request.account_id, request.hours, request.retry_job_id)


@router.get('/news/macro-schedule')
def macro_schedule(x_quant_user_id: Identity, account_id: Account | None = None):
    return read_macro_schedule(x_quant_user_id, account_id)


@router.post('/news/macro-schedule')
def configure_macro_schedule(request: MacroScheduleWrite, x_quant_user_id: Identity):
    return save_macro_schedule(x_quant_user_id, request)


@router.get('/news/macro-jobs')
def macro_jobs(x_quant_user_id: Identity, account_id: Account | None = None,
               job_id: UUID | None = None, digest_id: UUID | None = None):
    with read_engine().connect() as connection:
        if account_id is not None:
            require_owned_account(account_id, x_quant_user_id, connection=connection, market_type=None)
        rows = connection.execute(text('''
            SELECT j.id, j.state, j.error_code, j.created_at, j.finished_at,
                   j.result ->> 'digest_id' AS digest_id, d.available_at AS published_at
            FROM ecosystem_agent_jobs j LEFT JOIN macro_digest_versions d
              ON d.owner_id = j.owner_id AND d.id = j.result ->> 'digest_id' AND d.available_at <= :now
            WHERE j.owner_id = :owner AND j.agent_key = 'news'
              AND j.idempotency_key LIKE :prefix AND j.idempotency_key NOT LIKE :classifier
              AND (CAST(:job AS text) IS NULL OR j.id = :job)
              AND (CAST(:digest AS text) IS NULL OR d.id = :digest)
            ORDER BY j.created_at DESC, j.id DESC LIMIT 20
        '''), {'owner': x_quant_user_id, 'now': int(time.time()), 'prefix': NAMESPACE + '%',
               'job': str(job_id) if job_id else None, 'digest': str(digest_id) if digest_id else None,
               'classifier': CLASSIFIER_NAMESPACE + '%'}).mappings().all()
    return {'items': [dict(row) for row in rows]}


@router.get('/news/publication-health')
def publication_health(x_quant_user_id: Identity, after: int | None = None):
    """Only persisted jobs of the active publisher, never chat text or task payloads."""
    now = int(time.time())
    with read_engine().connect() as connection:
        rows = connection.execute(text("""
            WITH jobs AS (
                SELECT j.id, j.created_at, j.finished_at, j.state, j.error_code, j.result, j.owner_id,
                       j.idempotency_key LIKE :classifier AS labels,
                       row_number() OVER (PARTITION BY j.idempotency_key LIKE :classifier
                                          ORDER BY j.finished_at DESC, j.id DESC) AS rank
                FROM ecosystem_agent_jobs j
                WHERE j.owner_id = :owner AND j.agent_key = 'news' AND j.idempotency_key LIKE :prefix
                  AND j.state IN ('FAILED', 'COMPLETED') AND j.finished_at IS NOT NULL
            )
            SELECT j.id, j.created_at, j.finished_at, j.state, j.labels, j.error_code,
                   matched.n > 0 AS applied,
                   CASE WHEN j.labels THEN j.result ->> 'classified_count' = matched.n::text
                        ELSE d.id IS NOT NULL END AS verified, d.id AS digest_id
            FROM jobs j LEFT JOIN macro_digest_versions d
              ON NOT j.labels AND d.owner_id = j.owner_id AND d.id = j.result ->> 'digest_id' AND d.available_at <= :now
            LEFT JOIN LATERAL (
                SELECT count(DISTINCT a.id) AS n
                FROM json_array_elements_text(CASE WHEN json_typeof(j.result -> 'classified_ids') = 'array'
                                             THEN j.result -> 'classified_ids' ELSE '[]'::json END) r(id)
                JOIN news_articles a ON a.id = CASE WHEN r.id ~ '^[0-9]{1,18}$' THEN r.id::bigint END
                WHERE j.labels AND a.classified AND a.sentiment_source = 'ai'
            ) matched ON TRUE
            WHERE j.rank <= 2 ORDER BY j.rank
        """), {'owner': x_quant_user_id, 'now': now, 'prefix': NAMESPACE + '%',
               'classifier': CLASSIFIER_NAMESPACE + '%'}).mappings().all()
        revisions = [] if after is None else connection.execute(text("""
            SELECT id, available_at, facts, summary -> 'revision' AS revision, news_agent_run_id AS job,
                   summary #>> '{provenance,professional,thread}' AS thread,
                   summary #>> '{provenance,professional,task_id}' AS task
            FROM macro_digest_versions WHERE owner_id=:owner AND available_at BETWEEN :after AND :now
              AND summary -> 'revision' ->> 'original' IS NOT NULL
            ORDER BY available_at, id
        """), {'owner': x_quant_user_id, 'now': now, 'after': max(0, after)}).mappings().all()
    try:
        coverage = publication_coverage(x_quant_user_id)
    except Exception:
        # A mirror outage must not erase the independent job evidence.
        coverage = None
    changes = []
    for row in revisions:
        change = dict(row)
        cited = set(change['revision']['source_ids'])
        related = [dict(ref=str(f["id"]), source=f["source"], url=f["url"], published_at=f.get("published_at"),
                        available_at=f["available_at"]) for f in change.pop('facts')
                   if str(f["id"]) in cited and f["available_at"] <= row["available_at"]]
        if cited and cited == {r['ref'] for r in related}:
            changes.append(dict(change, related=related))
    return {'jobs': [dict(row) for row in rows], 'as_of': now, 'coverage': coverage, 'revisions': changes}


@router.get('/signals/catalog')
def signal_catalog(market_type: MarketType = 'CRYPTO'):
    exchanges = ["equity:binance", "equity:hyperliquid"] if market_type == "US_EQUITY" else ["crypto", "hyperliquid"]
    with read_engine().connect() as connection:
        definitions = connection.execute(text('''
            SELECT id, signal_name, description, trigger_condition, COALESCE(enabled, true) AS enabled,
                   exchange, updated_at
            FROM signal_definitions WHERE NOT is_deleted AND exchange=ANY(:exchanges) AND exchange <> 'hyperliquid' ORDER BY id DESC
        '''), {'exchanges': exchanges}).mappings().all()
        pools = connection.execute(text('''
            SELECT id, pool_name, signal_ids, symbols, cooldown_seconds, COALESCE(logic, 'OR') AS logic,
                   COALESCE(enabled, true) AS enabled, exchange, source_type, source_config
            FROM signal_pools WHERE NOT is_deleted AND exchange=ANY(:exchanges)
                AND (exchange <> 'hyperliquid' OR source_type='wallet_tracking') ORDER BY id DESC
        '''), {'exchanges': exchanges}).mappings().all()
    return {
        'writer': signal_writer_status(),
        'primary_source': get_primary_source() if market_type == 'CRYPTO' else None,
        'signals': [decode_row({**row, 'exchange': row.exchange.removeprefix('equity:')},
                               objects=('trigger_condition',), timestamps=('updated_at',)) for row in definitions],
        'pools': [decode_row({**row, 'exchange': row.exchange.removeprefix('equity:')},
                             objects=('source_config',), arrays=('signal_ids', 'symbols')) for row in pools],
        **({'baselines': equity_signal_baselines()} if market_type == 'US_EQUITY' else {}),
    }


@router.get('/signals/states')
def signal_states(source: Venue, market_type: MarketType = 'CRYPTO'):
    return read_states(source, market_type)


@router.get('/signals/wallet-status')
def wallet_tracking_status():
    return wallet_status()


@router.get('/signals/history')
def signal_history(symbol: Symbol | None = None, source: Venue | None = None,
                   pool_id: Annotated[int | None, Query(gt=0)] = None,
                   offset: Annotated[int, Query(ge=0, le=10000)] = 0,
                   limit: Annotated[int, Query(ge=1, le=100)] = 30,
                   market_type: MarketType = 'CRYPTO'):
    filters = ['(COALESCE(d.exchange, p.exchange, \'\') LIKE \'equity:%\') = :equity']
    values = {'offset': offset, 'limit': limit + 1, 'equity': market_type == 'US_EQUITY'}
    if symbol:
        filters.append('l.symbol = :symbol')
        values['symbol'] = symbol.upper()
    if market_type == 'CRYPTO':
        filters.append("(COALESCE(d.exchange, p.exchange)='crypto' OR p.source_type='wallet_tracking')")
    elif source:
        filters.append('COALESCE(d.exchange, p.exchange) = :source')
        values['source'] = signal_exchange(source, market_type)
    if pool_id is not None:
        filters.append('l.pool_id = :pool_id')
        values['pool_id'] = pool_id
    condition = ' AND '.join(filters)
    with read_engine().connect() as connection:
        rows = connection.execute(text(f'''
            SELECT l.id, l.signal_id, l.pool_id, l.symbol, l.trigger_value, l.triggered_at, l.market_regime,
                   d.signal_name, p.pool_name, replace(COALESCE(d.exchange, p.exchange), 'equity:', '') AS exchange
            FROM signal_trigger_logs l LEFT JOIN signal_definitions d ON d.id = l.signal_id
            LEFT JOIN signal_pools p ON p.id = l.pool_id WHERE {condition}
            ORDER BY l.triggered_at DESC NULLS LAST, l.id DESC LIMIT :limit OFFSET :offset
        '''), values).mappings().all()
    items = [decode_row(row, objects=('trigger_value', 'market_regime'), timestamps=('triggered_at',)) for row in rows[:limit]]
    for item in items:
        trigger = item.get('trigger_value')
        if isinstance(trigger, dict) and 'pool_id' in trigger:
            item['replay_matches'] = verify_pool_hit(trigger)
    return {'items': items, 'offset': offset, 'has_more': len(rows) > limit}


@router.get('/signals/statistics')
def signal_statistics(source:Venue,symbol:Symbol|None=None,
                      pool_id:Annotated[int|None,Query(gt=0)]=None,
                      signal_id:Annotated[int|None,Query(gt=0)]=None,
                      market_type: MarketType = 'CRYPTO'):
    end=datetime.now(timezone.utc).replace(tzinfo=None)
    start=(end-timedelta(days=6)).replace(hour=0,minute=0,second=0,microsecond=0)
    with read_engine().connect() as connection:
        records=connection.execute(text('''
            SELECT date_trunc('day',l.triggered_at) AS day,count(*) AS count,
              sum(CASE WHEN jsonb_typeof(l.trigger_value::jsonb->'confidence')='number' THEN
                       CASE WHEN (l.trigger_value::jsonb->>'confidence')::numeric BETWEEN 0 AND 100 THEN
                         CASE WHEN (l.trigger_value::jsonb->>'confidence')::numeric<=1
                            THEN (l.trigger_value::jsonb->>'confidence')::numeric*100
                            ELSE (l.trigger_value::jsonb->>'confidence')::numeric END END END) AS confidence_sum,
              count(CASE WHEN jsonb_typeof(l.trigger_value::jsonb->'confidence')='number' THEN
                    CASE WHEN (l.trigger_value::jsonb->>'confidence')::numeric BETWEEN 0 AND 100 THEN 1 END END) AS valid_confidence_count
            FROM signal_trigger_logs l
            LEFT JOIN signal_definitions d ON d.id=l.signal_id
            LEFT JOIN signal_pools p ON p.id=l.pool_id
            WHERE (COALESCE(d.exchange,p.exchange)=:source OR (:source='crypto' AND p.source_type='wallet_tracking')) AND l.triggered_at>=:start AND l.triggered_at<=:end
              AND (CAST(:symbol AS text) IS NULL OR l.symbol=:symbol)
              AND (CAST(:pool AS integer) IS NULL OR l.pool_id=:pool)
              AND (CAST(:signal AS integer) IS NULL OR l.signal_id=:signal)
            GROUP BY 1 ORDER BY 1
        '''),{'source':signal_exchange(source, market_type),'symbol':symbol.upper() if symbol else None,'pool':pool_id,'signal':signal_id,
              'start':start,'end':end}).mappings().all()
    by_day={r['day'].date():r for r in records}
    days=[(start+timedelta(days=i)).date() for i in range(7)]
    count=sum(r['valid_confidence_count'] for r in records)
    return {'items':[{'day':day.isoformat(),'count':by_day[day]['count'] if day in by_day else 0} for day in days],
            'total':sum(r['count'] for r in records),'confidence_samples':count,
            'average_confidence':float(sum(r['confidence_sum'] or 0 for r in records)/count) if count else None,
            'average_forward_return':None,'source':'stored_trigger_logs','timezone':'UTC'}


from services.assistant_reports import ReportRequest,DraftRequest,queue_report,report_history,legacy_history,preview_draft,save_draft


@router.post('/assistant/report')
def assistant_report(request:ReportRequest,x_quant_user_id:Identity):
    return queue_report(x_quant_user_id,request)


@router.get('/assistant/reports')
def assistant_reports(account_id:Account,x_quant_user_id:Identity,kind:Literal['signal','attribution']):
    return report_history(x_quant_user_id,account_id,kind)


@router.get('/assistant/legacy')
def assistant_legacy(x_quant_user_id:Identity,kind:Literal['signal','attribution'],conversation:Annotated[int|None,Query(gt=0)]=None):
    return legacy_history(x_quant_user_id,kind,conversation)


@router.post('/assistant/draft-preview')
def assistant_preview(request:DraftRequest,x_quant_user_id:Identity):
    return preview_draft(x_quant_user_id,request)


@router.post('/assistant/draft-save')
def assistant_save(request:DraftRequest,x_quant_user_id:Identity):
    return save_draft(x_quant_user_id,request)
