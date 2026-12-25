"""Durable owner-wide exposure ledger for configured replay and future holdouts."""
import time
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.canonical_market.source import equity_baseline, require_market_instrument
from services.evidence_hash import canonical_json, digest
from services.strategy_backtester import EVALUATOR_VERSION, VALIDATION_COST_POLICY
from services.validation_batches import require_member


EQUITY_RESERVATION = 'EQUITY_FUTURE_HOLDOUT_RESERVATION'


def equity_holdout_overlaps(connection, owner, instrument, start, end):
    return connection.execute(text("""
        SELECT EXISTS (
            SELECT 1 FROM adaptive_validation_exposures AS exposure
            LEFT JOIN quant_market_instruments AS saved
              ON saved.instrument_id = exposure.payload->>'instrument_id' AND saved.market_type = 'US_EQUITY'
            WHERE exposure.owner_id = :owner AND exposure.payload->>'exposure_reason' = :reason
              AND exposure.window_start < :end AND exposure.window_end > :start
              AND (exposure.payload->>'instrument_id' = :instrument
                   OR COALESCE(exposure.payload->>'underlying_id', saved.underlying_id) = :underlying)
        )
    """), {'owner': owner, 'reason': EQUITY_RESERVATION, 'start': start, 'end': end,
           'instrument': instrument['instrument_id'], 'underlying': instrument['underlying_id']}).scalar_one()


def _equity_holdout(connection, owner, holdout_id):
    return connection.execute(text("""
        SELECT payload, window_end <= EXTRACT(EPOCH FROM clock_timestamp()) AS due
        FROM adaptive_validation_exposures
        WHERE id=:id AND owner_id=:owner AND payload->>'exposure_reason'=:reason
    """), {'id': holdout_id, 'owner': owner, 'reason': EQUITY_RESERVATION}).mappings().one_or_none()


def _holdout_receipt(payload, due):
    return {**payload, 'state': 'DUE' if due else 'PENDING', 'out_of_sample': False, 'independent': False}


def read_equity_holdout(owner, account_id, holdout_id=None, *, version_id=None):
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection, market_type='US_EQUITY')
        if version_id is not None:
            rows = connection.execute(text("""
                SELECT e.id, e.window_start AS start, e.window_end AS end,
                    e.window_end <= EXTRACT(EPOCH FROM clock_timestamp()) AS due,
                    j.state, j.result->'report'->>'state' AS report_state
                FROM adaptive_validation_exposures e
                LEFT JOIN LATERAL (
                    SELECT state, result FROM adaptive_strategy_research_jobs
                    WHERE owner_id=:owner AND account_id=:account
                      AND result->>'operation'='EQUITY_HOLDOUT'
                      AND result->'holdout'->>'holdout_id'=e.id
                    ORDER BY created_at DESC, id DESC LIMIT 1
                ) j ON true
                WHERE e.owner_id=:owner AND e.strategy_version_id=:version
                  AND e.payload->>'account_id'=:account_key AND e.payload->>'exposure_reason'=:reason
                ORDER BY e.window_start DESC, e.id DESC
            """), {'owner': owner, 'account': account_id, 'account_key': str(account_id),
                   'version': version_id, 'reason': EQUITY_RESERVATION}).mappings()
            return {'items': [{
                'id': row.id, 'start': row.start, 'end': row.end,
                'state': row.state or ('DUE' if row.due else 'PENDING'),
                'can_run': row.due and row.state is None,
                'can_retry': row.due and (row.state in ('FAILED', 'CANCELLED')
                                          or row.state == 'COMPLETED' and row.report_state == 'UNAVAILABLE'),
            } for row in rows]}
        saved = _equity_holdout(connection, owner, str(holdout_id))
    if saved is None or saved['payload']['account_id'] != account_id:
        raise ValueError('EQUITY_HOLDOUT_NOT_FOUND')
    return _holdout_receipt(saved['payload'], saved['due'])


def reserve_equity_holdout(owner, account_id, version_id, start, end, request_id):
    if not 0 < start < end <= 2_147_483_647 or start % 60 or end % 60 or end - start > 10_000 * 60:
        raise ValueError('EQUITY_HOLDOUT_WINDOW_INVALID')
    version_id = str(version_id)
    holdout_id = str(uuid5(NAMESPACE_URL, f'openmausbot:equity-holdout:{owner}:{request_id}'))
    intent = {'account_id': account_id, 'strategy_version_id': version_id, 'start': start, 'end': end}
    with strategy_write_engine().begin() as connection:
        require_owned_account(account_id, owner, connection=connection, market_type='US_EQUITY')
        connection.execute(text('SELECT pg_advisory_xact_lock(:owner,263)'), {'owner': owner})
        saved = _equity_holdout(connection, owner, holdout_id)
        if saved is not None:
            if any(saved['payload'][key] != value for key, value in intent.items()):
                raise ValueError('EQUITY_HOLDOUT_REQUEST_CONFLICT')
            return _holdout_receipt(saved['payload'], saved['due'])

        evidence = connection.execute(text("""
            SELECT version.definition, version.definition_hash, job.id AS training_job_id,
                   job.request, job.result->'report' AS report, job.result->'dataset' AS dataset,
                   job.result->'configuration_snapshot' AS training_configuration
            FROM adaptive_strategy_versions AS version
            JOIN adaptive_strategy_research_jobs AS job ON job.owner_id=version.owner_id
              AND job.result->'report'->>'strategy_version_id'=version.id
            WHERE version.id=:version AND version.owner_id=:owner AND version.deleted_at IS NULL
              AND version.state IN ('DRAFT','BACKTESTED','APPROVED') AND version.definition->>'market_type'='US_EQUITY'
              AND version.definition->>'account_id'=:account_key AND job.account_id=:account
              AND job.state='COMPLETED' AND job.request->>'market_type'='US_EQUITY'
            FOR SHARE OF version,job
        """), {'version': version_id, 'owner': owner, 'account': account_id,
               'account_key': str(account_id)}).mappings().one_or_none()
        if evidence is None:
            raise ValueError('EQUITY_HOLDOUT_TRAINING_VERSION_REQUIRED')

        definition = evidence['definition']
        strategy_hash = evidence['definition_hash']
        instrument = definition.get('instrument_id')
        request, report, dataset = evidence['request'], evidence['report'], evidence['dataset']
        if (digest(definition) != strategy_hash or not instrument or not report or not dataset
                or request.get('instrument_id') != instrument or report.get('instrument_id') != instrument
                or report.get('market_type') != 'US_EQUITY' or report.get('strategy_hash') != strategy_hash
                or report.get('state') != 'REPLAYED' or report.get('out_of_sample') is not False
                or not report.get('dataset_hash') or dataset.get('data_hash') != report['dataset_hash']
                or not report.get('cost_model_hash') or not report.get('evaluator_version')
                or dataset.get('instrument_id') != instrument
                or report.get('windows', {}).get('rolling_replay') != [request['start'], request['end']]
                or dataset.get('training_cutoff') != request['end'] or request['end'] > start):
            raise ValueError('EQUITY_HOLDOUT_TRAINING_EVIDENCE_MISMATCH')

        product = require_market_instrument('US_EQUITY', instrument, connection=connection)
        baseline = equity_baseline(product, connection=connection)
        if (not baseline or report.get('baseline') != baseline
                or (evidence['training_configuration'] or {}).get('baseline') != baseline):
            raise ValueError('EQUITY_HOLDOUT_BASELINE_REVALIDATION_REQUIRED')
        if equity_holdout_overlaps(connection, owner, product, start, end):
            raise ValueError('EQUITY_HOLDOUT_WINDOW_ALREADY_RESERVED')

        reserved_at = connection.execute(text("""
            SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()))::bigint
        """)).scalar_one()
        if start <= reserved_at:
            raise ValueError('EQUITY_HOLDOUT_WINDOW_MUST_BE_FUTURE')
        payload = {**intent, 'holdout_id': holdout_id, 'instrument_id': instrument, 'market_type': 'US_EQUITY',
                   'underlying_id': product['underlying_id'], 'baseline': baseline,
                   'exposure_reason': EQUITY_RESERVATION, 'reserved_at': reserved_at,
                   'training_job_id': evidence['training_job_id'], 'definition_hash': strategy_hash,
                   'training_dataset_hash': report['dataset_hash'], 'training_cutoff': dataset['training_cutoff'],
                   'training_cost_model_hash': report['cost_model_hash'], 'evaluator_version': report['evaluator_version'],
                   'validation_plan_hash': digest({'definition_hash': strategy_hash, 'request': request,
                       'training_configuration': evidence['training_configuration'], 'window': [start, end]}),
                   'out_of_sample': False, 'independent': False}
        saved_id = connection.execute(text("""
            INSERT INTO adaptive_validation_exposures
                (id,owner_id,strategy_version_id,symbol,market_source,window_start,window_end,family_hash,payload,created_at)
            SELECT :id,:owner,:version,:symbol,:source,:start,:end,:family,CAST(:payload AS json),:created
            WHERE :start > EXTRACT(EPOCH FROM clock_timestamp())
            RETURNING id
        """), {'owner': owner, 'start': start, 'end': end, 'id': holdout_id,
               'version': version_id, 'symbol': request['symbol'],
               'source': request['market_source'], 'family': digest(definition['family']),
               'payload': canonical_json(payload),
               'created': datetime.fromtimestamp(reserved_at, timezone.utc).isoformat()}).scalar_one_or_none()
        if saved_id is None:
            raise ValueError('EQUITY_HOLDOUT_WINDOW_MUST_BE_FUTURE')
    return _holdout_receipt(payload, False)


REFLECTION_RESERVATION = 'CRYPTO_REFLECTION_HOLDOUT'


def reserve_reflection_holdout(connection, job, candidates):
    """Freeze the first supported definition before the next unseen window. Never rank on that window."""
    request = job['request']
    candidate = next((row for row in candidates if row.get('strategy_version_id') and row['state'] == 'SUPPORTED'), None)
    if not candidate or not job['result'].get('reflection_input'):
        return None
    report = candidate['report']
    if (request.get('fee_rate') is None or request.get('slippage') is None or
            report.get('evaluator_version') != EVALUATOR_VERSION or not report.get('dataset_hash')):
        return {'state': 'COST_OR_BASELINE_UNAVAILABLE'}
    now = int(time.time())
    start = (max(now, request['end']) // 60 + 1) * 60
    end = start + request['end'] - request['start']
    values = {'owner': job['owner_id'], 'account': job['account_id'], 'source': request['market_source'],
              'symbol': request['symbol'], 'start': start, 'end': end, 'version': candidate['strategy_version_id'],
              'id': str(uuid5(NAMESPACE_URL, 'openmausbot:future-reflection:' + job['id']))}
    connection.execute(text('SELECT pg_advisory_xact_lock(:owner,263)'), values)
    if connection.execute(text("""
        SELECT 1 FROM adaptive_validation_exposures WHERE owner_id=:owner
          AND symbol=:symbol AND market_source=:source AND window_start<:end AND window_end>:start
          AND COALESCE(payload->>'market_type','CRYPTO')='CRYPTO' LIMIT 1
    """), values).scalar():
        return {'state': 'WINDOW_ALREADY_RESERVED'}
    proof = {'holdout_id': values['id'], 'account_id': job['account_id'], 'market_type': 'CRYPTO',
             'exposure_reason': REFLECTION_RESERVATION, 'reserved_at': now, 'training_cutoff': request['end'],
             'training_job_id': job['id'], 'training_dataset_hash': report['dataset_hash'],
             'strategy_version_id': candidate['strategy_version_id'], 'definition_hash': candidate['definition_hash'],
             'training_evaluation_id': candidate['evaluation_id'], 'cost_model_hash': report['cost_model_hash'],
             'evaluator_version': EVALUATOR_VERSION, 'start': start, 'end': end,
             'validation_plan_hash': digest([request, job['result']['configuration_snapshot'], candidate['definition_hash'], start, end]),
             'independent': False, 'selection_consumed': False, 'state': 'PENDING'}
    connection.execute(text("""
        INSERT INTO adaptive_validation_exposures
            (id,owner_id,strategy_version_id,symbol,market_source,window_start,window_end,family_hash,payload,created_at)
        VALUES (:id,:owner,:version,:symbol,:source,:start,:end,:family,CAST(:payload AS json),:created)
    """), {**values, 'family': proof['definition_hash'], 'payload': canonical_json(proof),
           'created': datetime.now(timezone.utc).isoformat()})
    return proof


def reflection_holdout_report(connection, job, report):
    """Run the same configured evaluator once. A previously used period stays exploratory."""
    proof = job['result']['holdout']
    request = job['request']
    start, end = proof['start'], proof['end']
    if (not proof['training_cutoff'] <= proof['reserved_at'] < start < end <= time.time()
            or [start, end] != report['windows']['rolling_replay']
            or [start, end] != [request['start'], request['end']]
            or proof['training_dataset_hash'] == report['dataset_hash']
            or proof['definition_hash'] != report['strategy_hash']
            or any(proof[k] != report[k] for k in ('cost_model_hash', 'evaluator_version'))):
        raise ValueError('REFLECTION_HOLDOUT_BINDING_CHANGED')
    connection.execute(text('SELECT pg_advisory_xact_lock(:owner,263)'), {'owner': job['owner_id']})
    overlap = connection.execute(text("""
        SELECT EXISTS (
            SELECT 1 FROM adaptive_validation_exposures e WHERE owner_id=:owner AND id<>:holdout
            AND symbol=:symbol AND market_source=:source AND window_start<:end AND window_end>:start
            AND COALESCE(payload->>'market_type','CRYPTO')='CRYPTO'
            UNION ALL
            SELECT 1 FROM adaptive_strategy_research_jobs j WHERE owner_id=:owner AND id<>:job
            AND request->>'symbol'=:symbol AND request->>'market_source'=:source
            AND COALESCE(request->>'market_type','CRYPTO')='CRYPTO'
            AND CAST(request->>'start' AS bigint)<:end AND CAST(request->>'end' AS bigint)>:start
            AND state IN ('COMPLETED','RUNNING','FAILED')
        )
    """), {'owner': job['owner_id'], 'holdout': proof['holdout_id'], 'job': job['id'],
           'symbol': request['symbol'], 'source': request['market_source'], 'start': start, 'end': end}).scalar()
    segment = report['segments']['rolling_replay']
    reason = ('WINDOW_USED_FOR_SELECTION' if overlap else
              'INCOMPLETE_COSTS' if report.get('funding_status') not in ('OFFICIAL_SETTLEMENT_HISTORY', 'CONFIGURED_RATE_APPLIED') else
              'NO_OBSERVED_TRADES' if not segment['metrics'].get('trade_count') else None)
    if reason:
        return {**report, 'holdout_unavailable': reason}
    return {**report, 'windows': {'oos': [start, end]}, 'segments': {'oos': segment},
            'out_of_sample': True, 'evidence_kind': 'FUTURE_HOLDOUT_REPLAY',
            'validation_independence': {**proof, 'state': 'EVALUATED', 'independent': True, 'selection_consumed': False}}


def register(job, request, version):
    owner = job['owner_id']
    # Stable identity for a repeated invocation of this job and frozen definition.
    identity = str(uuid5(NAMESPACE_URL, f"openmausbot:validation:{job['id']}:{version['definition_hash']}"))
    args = {'id':identity,'owner':owner,'symbol':request.symbol,'source':request.market_source,
            'start':request.start,'end':request.end}
    with strategy_write_engine().begin() as connection:
        connection.execute(text('SELECT pg_advisory_xact_lock(:owner,263)'), args)
        group = job['result'].get('validation_group')
        group_proof = require_member(connection, group, job, request, version) if group else {}
        saved = connection.execute(text("""
            SELECT payload FROM adaptive_validation_exposures WHERE id=:id
        """),args).scalar_one_or_none()
        if saved is not None:
            return saved
        hits = set(connection.execute(text("""
            SELECT id FROM adaptive_validation_exposures WHERE owner_id=:owner
              AND symbol=:symbol AND market_source=:source
              AND window_start<:end AND window_end>:start
              AND COALESCE(payload->>'market_type','CRYPTO')='CRYPTO'
        """),args).scalars())
        prior = connection.execute(text("""
            SELECT e.id,e.report,v.definition FROM adaptive_strategy_validation_runs AS e
            JOIN adaptive_strategy_versions AS v ON v.id=e.strategy_version_id AND v.owner_id=e.owner_id
            WHERE e.owner_id=:owner AND COALESCE(v.definition->>'market_type','CRYPTO')='CRYPTO'
        """),args).mappings()
        for row in prior:
            definition, report = row['definition'], row['report'] or {}
            if request.symbol not in definition.get('symbols',[]) or request.market_source not in definition.get('market_sources',[]):
                continue
            for segment in ('oos','validation_shadow','rolling_replay'):
                window = report.get('windows',{}).get(segment)
                if window and int(window[0]) < request.end and int(window[1]) > request.start:
                    exposure_id = report.get('validation_independence',{}).get('exposure_id')
                    if segment != 'rolling_replay' or exposure_id not in hits:
                        hits.add(f"evaluation:{row['id']}:{segment}")
        definition = version['definition']
        payload = {'state':'SAME_WINDOW_RESEARCH_REPLAY','independent':False,
            'prior_exposure_ids':sorted(hits),'exposure_count':len(hits)+1,
            'independence_rule':'ANY_PRIOR_OVERLAP_IS_EXPOSED',
            'selection_scope':'EXPLORATORY_RESEARCH_NOT_UNBIASED_FINAL_RANKING',
            'multiple_testing_adjusted':False,'evidence_kind':'CONFIGURED_WINDOW_ROLLING_REPLAY',
            'out_of_sample':False,'selection_consumed':True,'future_shadow':False,
            'definition_hash':version['definition_hash'],'dataset_window':[request.start,request.end],
            'account_id':request.account_id,'evaluation_horizon':request.matching_timeframe,
            'hypothesis_hash':digest({key:value for key,value in definition.items() if key!='name'}),
            'cost_model_hash':digest(VALIDATION_COST_POLICY),
            'cost_parameters_hash':digest({'fee_rate':request.fee_rate,'slippage':request.slippage,
                'funding_rate':request.funding_rate,'execution_exchange':request.execution_exchange}),
            'evaluator_version':EVALUATOR_VERSION,'exposed_at':time.time(),
            'exposure_reason':'CONFIGURED_WINDOW_REPLAY','exposure_id':identity,'research_job_id':job['id'],**group_proof}
        connection.execute(text("""
            INSERT INTO adaptive_validation_exposures
              (id,owner_id,strategy_version_id,symbol,market_source,window_start,window_end,family_hash,payload,created_at)
            VALUES (:id,:owner,:version,:symbol,:source,:start,:end,:family,CAST(:payload AS json),:created)
        """),{**args,'version':version['id'],
            'family':digest({'family':definition.get('family'),'factors':sorted(rule['name'] for rule in definition.get('factor_requirements',[]))}),
            'payload':canonical_json(payload),'created':datetime.now(timezone.utc).isoformat()})
    return payload
