"""Durable owner-wide exposure ledger for the original configured-window replay."""
import time
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import text

from database.connection import strategy_write_engine
from services.evidence_hash import canonical_json, digest
from services.strategy_backtester import EVALUATOR_VERSION, VALIDATION_COST_POLICY
from services.validation_batches import require_member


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
        """),args).scalars())
        prior = connection.execute(text("""
            SELECT e.id,e.report,v.definition FROM adaptive_strategy_validation_runs AS e
            JOIN adaptive_strategy_versions AS v ON v.id=e.strategy_version_id AND v.owner_id=e.owner_id
            WHERE e.owner_id=:owner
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
