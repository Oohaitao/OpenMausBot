"""Persist the original Adaptive account and versioned matching settings."""
import json
import time
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.strategy_schema import MatchSettings
from services.trading_settings import trading_write_engine


def create_trader(owner, draft):
    values = MatchSettings(default_timeframe=draft.matching_timeframe, market_source=draft.exchange)
    engine=draft.engine_type
    with trading_write_engine().begin() as connection:
        connection.execute(text("SELECT id FROM users WHERE id=:owner FOR UPDATE"),{'owner':owner})
        if connection.execute(text("SELECT EXISTS(SELECT 1 FROM accounts WHERE user_id=:owner AND name=:name AND NOT is_deleted AND is_active='true')"),{'owner':owner,'name':draft.name}).scalar_one():
            raise HTTPException(409,'TRADER_NAME_ALREADY_EXISTS')
        account = connection.execute(text('''
            INSERT INTO accounts (user_id, version, name, account_type, engine_type, execution_mode,
                auto_trading_enabled, is_active, model, base_url, api_key, initial_capital, current_cash,
                frozen_cash, hyperliquid_enabled, max_leverage, default_leverage, show_on_dashboard)
            SELECT id, 'v1', :name, 'AI', :engine, :mode, 'false', 'true', '', '', '',
                :capital, :capital, 0, 'false', 3, 1, true
            FROM users WHERE id = :owner AND is_active = 'true'
            RETURNING id
        '''), {'owner': owner, 'name': draft.name, 'capital': draft.initial_capital,'engine':engine,'mode':'SHADOW' if engine=='FACTOR_DRIVEN' else 'LIVE'}).scalar_one_or_none()
        if account is None:
            raise HTTPException(404, 'Trader identity not found')
        if engine=='FACTOR_DRIVEN':
            _save_settings(connection, account, 0, values)
        else:
            connection.execute(text("""
                INSERT INTO account_strategy_configs(account_id,price_threshold,trigger_interval,enabled,
                    scheduled_trigger_enabled,exchange)
                VALUES (:account,1,150,'false',true,:exchange)
            """),{'account':account,'exchange':draft.exchange})
    return {'id': account}


def _save_settings(connection, account, expected, values):
    revision = expected + 1
    timestamp = datetime.now(timezone.utc).isoformat()
    parameters = {'account': account, 'expected': expected, 'revision': revision,
                  'values': values.model_dump_json(), 'now': timestamp}
    if expected == 0:
        update = connection.execute(text('''
            INSERT INTO adaptive_account_settings (account_id, revision, values, effective_at, updated_at)
            VALUES (:account, :revision, CAST(:values AS json), :now, :now)
            ON CONFLICT (account_id) DO NOTHING
        '''), parameters)
    else:
        update = connection.execute(text('''
            UPDATE adaptive_account_settings SET revision = :revision, values = CAST(:values AS json),
                effective_at = :now, updated_at = :now
            WHERE account_id = :account AND revision = :expected
        '''), parameters)
    if update.rowcount != 1:
        raise HTTPException(409, 'Trader settings revision conflict')
    return revision


def save_trader_settings(owner, draft):
    account, expected = draft.account_id, draft.expected_revision
    scope = {'account': account, 'owner': owner}
    with trading_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection)
        engine = connection.execute(text('''
            SELECT engine_type FROM accounts WHERE id = :account AND user_id = :owner
                AND NOT is_deleted AND is_active = 'true' FOR UPDATE
        '''), scope).scalar_one_or_none()
        if engine != 'FACTOR_DRIVEN':
            raise HTTPException(409, 'Adaptive account required')
        stored = connection.execute(text('''
            SELECT revision, values FROM adaptive_account_settings WHERE account_id = :account
        '''), scope).mappings().one_or_none()
        if (stored['revision'] if stored else 0) != expected:
            raise HTTPException(409, 'Trader settings revision conflict')
        edits = draft.model_dump(exclude={'account_id', 'expected_revision'},exclude_none=True)
        previous = stored['values'] if stored else {}
        try:
            values = MatchSettings.model_validate({**previous, **edits})
        except ValidationError:
            raise HTTPException(422, 'Invalid adaptive trader settings') from None
        revision = _save_settings(connection, account, expected, values)
        connection.execute(text('''
            INSERT INTO adaptive_engine_events (id, owner_id, account_id, event_type, target_type, target_id,
                event_key, occurred_at, available_at, payload)
            VALUES (:id, :owner, :account, 'ADAPTIVE_SETTINGS_CHANGED', 'account', :target, :key,
                :now, :now, CAST(:payload AS json))
        '''), {**scope, 'id': str(uuid4()), 'target': str(account), 'key': f'settings:{account}:{revision}',
               'now': int(time.time()), 'payload': json.dumps({'revision': revision, 'values': values.model_dump(),
                                                          'effective': 'NEXT_COMPLETE_BUCKET'})})
    return {'id': account, 'revision': revision}


def rename_trader(owner,account,name):
    with trading_write_engine().begin() as connection:
        require_owned_account(account,owner,connection=connection)
        args={'owner':owner,'account':account,'name':name}
        if connection.execute(text("""
            SELECT EXISTS(SELECT 1 FROM accounts WHERE user_id=:owner AND id<>:account
              AND NOT is_deleted AND is_active='true' AND name=:name)
        """),args).scalar_one():
            raise HTTPException(409,'TRADER_NAME_ALREADY_EXISTS')
        connection.execute(text("""
            UPDATE accounts SET name=:name,updated_at=CURRENT_TIMESTAMP
            WHERE id=:account AND user_id=:owner AND NOT is_deleted
        """),args)
    return {'id':account,'name':name}

def save_dashboard_visibility(owner, account, visible):
    with trading_write_engine().begin() as connection:
        require_owned_account(account,owner,connection=connection)
        connection.execute(text("""
            UPDATE accounts SET show_on_dashboard=:visible,updated_at=CURRENT_TIMESTAMP
            WHERE id=:account AND user_id=:owner AND NOT is_deleted
        """),{'account':account,'owner':owner,'visible':visible})
    return {'id':account,'show_on_dashboard':visible}


def save_role(owner,draft):
    with trading_write_engine().begin() as connection:
        require_owned_account(draft.account_id,owner,connection=connection)
        engine=connection.execute(text('SELECT engine_type FROM accounts WHERE id=:account FOR UPDATE'),
            {'account':draft.account_id}).scalar_one()
        if draft.role in ('research','approval') and engine!='FACTOR_DRIVEN':
            raise HTTPException(422,'RESEARCH_SCOPE_INVALID')
        if draft.role=='analysis' and (draft.memory_read_enabled or draft.memory_write_enabled):
            raise HTTPException(422,'ANALYSIS_MEMORY_NOT_ALLOWED')
        if draft.role=='decision' and draft.memory_write_enabled:
            raise HTTPException(422,'DECISION_MEMORY_WRITE_NOT_ALLOWED')
        values=draft.model_dump()
        connection.execute(text("""
            INSERT INTO account_agent_configs(account_id,agent_key,enabled,prompt_version,prompt_source_mode,
                timeout_seconds,max_retries,failure_fallback_enabled,memory_read_enabled,memory_write_enabled)
            VALUES (:account_id,:role,:enabled,'v1','soul',:timeout_seconds,0,false,:memory_read_enabled,:memory_write_enabled)
            ON CONFLICT(account_id,agent_key) DO UPDATE SET enabled=EXCLUDED.enabled,
              timeout_seconds=EXCLUDED.timeout_seconds,memory_read_enabled=EXCLUDED.memory_read_enabled,
              memory_write_enabled=EXCLUDED.memory_write_enabled,updated_at=CURRENT_TIMESTAMP
        """),values)
    return {'account_id':draft.account_id,'role':draft.role,'saved':True}

def save_classic_settings(owner,draft):
    """Edit existing Classic settings while the original executor retains ownership."""
    with trading_write_engine().begin() as connection:
        require_owned_account(draft.account_id,owner,connection=connection)
        args={'account':draft.account_id,'owner':owner}
        account=connection.execute(text("""
            SELECT engine_type,auto_trading_enabled FROM accounts
            WHERE id=:account AND user_id=:owner AND NOT is_deleted FOR UPDATE
        """),args).mappings().one()
        if account['engine_type']!='CONFIG_DRIVEN':
            raise HTTPException(409,'CLASSIC_ACCOUNT_REQUIRED')
        if account['auto_trading_enabled']=='true':
            raise HTTPException(409,'CLASSIC_PAUSE_IN_ORIGINAL_EXECUTOR_REQUIRED')
        ids=sorted(set(draft.signal_pool_ids))
        if ids:
            valid=connection.execute(text("""
                SELECT id FROM signal_pools WHERE id=ANY(:ids) AND NOT is_deleted AND exchange=:exchange
            """),{'ids':ids,'exchange':draft.exchange}).scalars().all()
            if set(valid)!=set(ids):
                raise HTTPException(422,'CLASSIC_SIGNAL_POOL_SCOPE_INVALID')
        connection.execute(text("""
            INSERT INTO account_strategy_configs(account_id,price_threshold,trigger_interval,enabled,
                scheduled_trigger_enabled,signal_pool_id,signal_pool_ids,exchange)
            VALUES (:account,:price_threshold,:trigger_interval,'false',:scheduled_trigger_enabled,NULL,:ids,:exchange)
            ON CONFLICT(account_id) DO UPDATE SET price_threshold=EXCLUDED.price_threshold,
              trigger_interval=EXCLUDED.trigger_interval,enabled='false',
              scheduled_trigger_enabled=EXCLUDED.scheduled_trigger_enabled,
              signal_pool_id=NULL,signal_pool_ids=EXCLUDED.signal_pool_ids,
              exchange=EXCLUDED.exchange,updated_at=CURRENT_TIMESTAMP
        """),{**args,**draft.model_dump(),'ids':json.dumps(ids)})
    return {'id':draft.account_id,'saved':True,'enabled':False}


def account_deletion_dependencies(owner,account):
    """Inspect original account-owned storage before destructive cleanup.

    No credentials, model contents or memory texts are returned. This is a
    dependency inventory, not an executable replacement for DeletionPlan.
    """
    import os
    from sqlalchemy.exc import SQLAlchemyError
    from database.connection import read_engine
    from database.clickhouse_connection import get_clickhouse_client
    from services.trading_portfolio import snapshot_engine
    from services.gbrain_client import call_memory_tool,MemoryUnavailable
    from clickhouse_connect.driver.exceptions import ClickHouseError

    entries=[]
    blockers=[]
    args={'account':account,'owner':owner}
    with read_engine().connect() as connection:
        require_owned_account(account,owner,connection=connection)
        state=connection.execute(text("""
            SELECT is_active,auto_trading_enabled,engine_type,execution_mode FROM accounts
            WHERE id=:account AND user_id=:owner
        """),args).mappings().one()
        if state['auto_trading_enabled']=='true':
            blockers.append('ACCOUNT_AUTO_TRADING_ENABLED')
        # Account ownership comes from existing database columns, not request table names.
        names=connection.execute(text("""
            SELECT c.table_name FROM information_schema.columns c
            JOIN information_schema.tables t USING(table_catalog,table_schema,table_name)
            WHERE c.table_schema=current_schema() AND c.column_name='account_id'
              AND t.table_type='BASE TABLE' ORDER BY c.table_name
        """)).scalars().all()
        quote=connection.dialect.identifier_preparer.quote_identifier
        for name in names:
            count=connection.execute(text(f"SELECT count(*) FROM {quote(name)} WHERE account_id=:account"),args).scalar_one()
            if count:
                entries.append({'store':'postgresql','table':name,'count':count})
        # Original logical child links without a direct account_id.
        for child,parent,link in (
            ('account_agent_model_bindings','account_agent_configs','agent_config_id'),
            ('adaptive_strategy_initialization_batches','adaptive_strategy_initializations','initialization_id'),
            ('adaptive_strategy_initialization_jobs','adaptive_strategy_initializations','initialization_id'),
            ('adaptive_research_steps','adaptive_strategy_research_jobs','job_id'),
            ('adaptive_research_experiments','adaptive_strategy_research_jobs','job_id'),
        ):
            if child in names:
                continue
            count=connection.execute(text(f"""
                SELECT count(*) FROM {child} c JOIN {parent} p ON p.id=c.{link}
                WHERE p.account_id=:account
            """),args).scalar_one()
            if count:
                entries.append({'store':'postgresql','table':child,'count':count})
        configs=connection.execute(text("""
            SELECT count(*) FROM system_configs
            WHERE key=:base OR key LIKE :profiles OR key LIKE :adaptive OR key=:risk
                OR key LIKE :experience OR key LIKE :research_markers OR key LIKE :python_markers
                OR CASE WHEN key LIKE 'adaptive.research.campaign.%'
                        THEN CAST(value AS json)->>'account_id'=:account_text
                          AND CAST(value AS json)->>'owner_id'=:owner_text ELSE false END
        """),{'base':f'market_context.{account}','profiles':f'market_context.{account}.%',
              'adaptive':f'adaptive.account.{account}.%','risk':f'agent_risk.{account}',
              'experience':f'experience_validation.{account}.%',
              'research_markers':f'adaptive.research.history.deleted.{owner}.{account}.%',
              'python_markers':f'adaptive.python.history.deleted.{owner}.{account}.%',
              'owner_text':str(owner),'account_text':str(account)}).scalar_one()
        if configs:
            entries.append({'store':'postgresql','table':'system_configs','count':configs})
        artifact_ids=set(connection.execute(text("""
            SELECT e.id FROM adaptive_research_experiments e
            JOIN adaptive_strategy_research_jobs j ON j.id=e.job_id
            WHERE j.owner_id=:owner AND j.account_id=:account
            UNION SELECT result->'dataset'->>'dataset_id' FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account AND result->'dataset'->>'dataset_id' IS NOT NULL
        """),args).scalars())
        if artifact_ids:
            entries.append({'store':'artifacts','table':'research_artifact_references','count':len(artifact_ids),
                            'count_basis':'references_only'})
        # Original research deletion reaches owner-scoped versions through actual job results.
        studies=connection.execute(text("""
            SELECT id,account_id,result FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner
        """),args).mappings().all()

        def versions(result):
            return {value for value in (
                result.get('strategy_version_id'),
                *(item.get('strategy_version_id') for field in ('candidates','trials')
                  for item in (result.get(field) or []) if isinstance(item,dict)))
                if isinstance(value,str) and value}

        selected=set().union(*(versions(study['result'] or {}) for study in studies if study['account_id']==account))
        experiments=connection.execute(text("""
            SELECT DISTINCT strategy_version_id FROM adaptive_research_experiments
            WHERE account_id=:account AND strategy_version_id IS NOT NULL
        """),args).scalars().all()
        selected.update(experiments)
        if selected:
            owned=connection.execute(text("""
                SELECT id FROM adaptive_strategy_versions WHERE owner_id=:owner AND id=ANY(:ids)
            """),{**args,'ids':sorted(selected)}).scalars().all()
            if set(owned)!=selected:
                blockers.append('RESEARCH_STRATEGY_OWNERSHIP_UNVERIFIED')
            shared=set().union(*(versions(study['result'] or {}) for study in studies if study['account_id']!=account))
            if shared&selected:
                blockers.append('STRATEGY_REFERENCED_BY_OTHER_RESEARCH')
            scope={**args,'ids':sorted(selected)}
            for table,column in (
                ('adaptive_account_active_strategies','strategy_version_id'),
                ('adaptive_trading_plans','origin_strategy_version_id'),
                ('adaptive_trading_theses','strategy_version_id'),
                ('adaptive_execution_journal','strategy_version_id'),
                ('adaptive_execution_admissions','strategy_version_id'),
                ('adaptive_strategy_match_runs','selected_version_id'),
            ):
                count=connection.execute(text(f"""
                    SELECT count(*) FROM {table} WHERE {column}=ANY(:ids)
                """),scope).scalar_one()
                if count:
                    entries.append({'store':'references','table':table,'count':count,'count_basis':'references_only'})
                    blockers.append('STRATEGY_TRADING_HISTORY_REFERENCE:'+table)
            for table,column in (
                ('adaptive_strategy_versions','id'),
                ('adaptive_strategy_validation_runs','strategy_version_id'),
                ('adaptive_validation_exposures','strategy_version_id'),
            ):
                count=connection.execute(text(f"""
                    SELECT count(*) FROM {table} WHERE owner_id=:owner AND {column}=ANY(:ids)
                """),scope).scalar_one()
                if count:
                    entries.append({'store':'preserve' if table=='adaptive_validation_exposures' else 'references',
                                    'table':table,'count':count,'count_basis':'references_only'})

        remote=connection.execute(text("""
            SELECT count(*) FILTER (WHERE operation='adaptive_index_remember'
                 AND status='succeeded' AND payload->'delivery_receipt'->>'memory_id' IS NOT NULL) AS index_published,
              count(*) FILTER (WHERE operation='adaptive_forget' AND status<>'succeeded') AS forget_unconfirmed
            FROM pending_memory_receipts WHERE account_id=:account
        """),args).mappings().one()
        if remote['index_published']:
            entries.append({'store':'gbrain','table':'legacy_index_publication_receipts',
                            'count':remote['index_published'],'count_basis':'references_only'})
            blockers.append('RETIRED_INDEX_HISTORY_REQUIRES_RECONCILIATION')
        if remote['forget_unconfirmed']:
            blockers.append('MEMORY_REVOCATION_UNCONFIRMED')
        outbox=connection.execute(text("""
            SELECT count(*) FROM ecosystem_memory_outbox WHERE account_id=:account
              AND attempts>0 AND COALESCE(receipt->>'memory_id','')=''
        """),args).scalar_one()
        if outbox:
            blockers.append('ECOSYSTEM_MEMORY_DELIVERY_ID_UNVERIFIED')

        trace_rows=connection.execute(text("""
            SELECT run_id,snapshot_id FROM agent_runs WHERE account_id=:account ORDER BY run_id
        """),args).mappings().all()
        trace_groups=[{'account':account,'runs':[row['run_id'] for row in trace_rows],
                       'snapshots':sorted({row['snapshot_id'] for row in trace_rows if row['snapshot_id']})}] if trace_rows else []
        cleanup_receipts=[]
        for key,value in connection.execute(text("""
            SELECT key,value FROM system_configs WHERE key LIKE 'data.deletion.cleanup.%'
            ORDER BY key
        """)):
            saved=json.loads(value)
            if saved.get('owner_id')!=owner or not any(group.get('account')==account for group in saved.get('trace_groups',[])):
                continue
            cleanup_receipts.append({'id':key,'state':saved.get('state'),'counts':saved.get('counts',{}),
                'artifact_count':len(saved.get('artifacts',[])),
                'trace_run_count':sum(len(group.get('runs',[])) for group in saved.get('trace_groups',[]))})
        for name,query in {
            'PROMPT_BINDING_PRESENT':"SELECT EXISTS(SELECT 1 FROM account_prompt_bindings WHERE account_id=:account AND is_deleted IS NOT TRUE)",
            'PROGRAM_BINDING_PRESENT':"SELECT EXISTS(SELECT 1 FROM account_program_bindings WHERE account_id=:account AND is_deleted IS NOT TRUE)",
            'LIVE_PLAN_UNRESOLVED':"SELECT EXISTS(SELECT 1 FROM adaptive_trading_plans WHERE account_id=:account AND execution_mode='LIVE' AND state NOT IN ('CLOSED','CANCELLED','REJECTED','EXPIRED','SUPERSEDED'))",
            'MEMORY_DELIVERY_RUNNING':"SELECT EXISTS(SELECT 1 FROM pending_memory_receipts WHERE account_id=:account AND upper(status) IN ('DELIVERING','PROCESSING','RUNNING'))",
            'LIVE_ORDERS_UNRESOLVED':"SELECT EXISTS(SELECT 1 FROM adaptive_execution_journal WHERE account_id=:account AND state NOT IN ('RECONCILED','CANCELLED','REJECTED','EXPIRED'))",
            'LIVE_MANDATE_ENABLED':"SELECT EXISTS(SELECT 1 FROM adaptive_live_mandates WHERE account_id=:account AND enabled)",
            'ACTIVE_STRATEGY_PRESENT':"SELECT EXISTS(SELECT 1 FROM adaptive_account_active_strategies WHERE account_id=:account)",
            'LIVE_ADMISSION_PRESENT':"SELECT EXISTS(SELECT 1 FROM adaptive_execution_admissions WHERE account_id=:account AND state NOT IN ('REVOKED','REJECTED','EXPIRED','CANCELLED'))",
            'OPEN_LEDGER_POSITION':"SELECT EXISTS(SELECT 1 FROM positions WHERE account_id=:account AND quantity<>0)",
            'OPEN_HYPERLIQUID_POSITION_SNAPSHOT':"SELECT EXISTS(SELECT 1 FROM hyperliquid_positions WHERE account_id=:account AND position_size<>0 AND snapshot_time=(SELECT max(snapshot_time) FROM hyperliquid_positions WHERE account_id=:account))",
            'BINANCE_ACTIVE_PLAN':"SELECT EXISTS(SELECT 1 FROM binance_strategy_states WHERE account_id=:account AND (active_plan_id IS NOT NULL OR upper(position_stage)<>'FLAT'))",
            'REVIEW_RUNNING':"SELECT EXISTS(SELECT 1 FROM strategy_review_sessions WHERE account_id=:account AND closed_at IS NULL)",
            'ECO_SYSTEM_JOB_RUNNING':"SELECT EXISTS(SELECT 1 FROM ecosystem_agent_jobs WHERE account_id=:account AND state IN ('REQUESTED','QUEUED','RUNNING','WAITING'))",
            'RESEARCH_INITIALIZATION_RUNNING':"SELECT EXISTS(SELECT 1 FROM adaptive_strategy_initializations WHERE account_id=:account AND status IN ('REQUESTED','QUEUED','RUNNING','CANCELLING','WAITING_NEXT_BATCH'))",
            'RESEARCH_RUNNING':"SELECT EXISTS(SELECT 1 FROM adaptive_strategy_research_jobs WHERE account_id=:account AND state IN ('REQUESTED','QUEUED','RUNNING','CANCELLING','WAITING_NEXT_BATCH','WAITING_CONTINUATION'))",
        }.items():
            if connection.execute(text(query),args).scalar_one():
                blockers.append(name)
        from sqlalchemy import inspect
        from services.evidence_hash import digest
        schema=inspect(connection)
        tables={item['table'] for item in entries if item['store']=='postgresql'}
        tables.add('accounts')
        fk_children={name:set() for name in tables}
        for name in tables:
            for relation in schema.get_foreign_keys(name):
                parent=relation['referred_table']
                if parent in tables and parent!=name:
                    fk_children[parent].add(name)
        # Include logical children without declared FKs in the ordering.
        for parent,child in (
            ('account_agent_configs','account_agent_model_bindings'),
            ('adaptive_strategy_initializations','adaptive_strategy_initialization_batches'),
            ('adaptive_strategy_initializations','adaptive_strategy_initialization_jobs'),
            ('adaptive_strategy_initialization_batches','adaptive_strategy_initialization_jobs'),
            ('adaptive_strategy_research_jobs','adaptive_strategy_initialization_jobs'),
            ('adaptive_strategy_research_jobs','adaptive_research_steps'),
            ('adaptive_strategy_research_jobs','adaptive_research_experiments'),
            ('agent_runs','adaptive_research_steps'),
        ):
            if parent in tables and child in tables:
                fk_children[parent].add(child)
        order=[]
        pending=set(tables)
        while pending:
            ready=sorted(name for name in pending if not fk_children[name]&pending)
            if not ready:
                blockers.append('LOCAL_DELETE_DEPENDENCY_CYCLE')
                break
            order.extend(ready)
            pending.difference_update(ready)
        cleanup_manifest={'owner_id':owner,'artifacts':sorted(artifact_ids),
                          'trace_groups':trace_groups,'state':'PENDING',
                          'counts':{item['table']:item['count'] for item in entries if item['store']=='postgresql'}}
        local_plan={'mode':'PREVIEW_ONLY','postgresql_order':order,'unresolved_tables':sorted(pending),
                    'preserve_validation_exposure':True,'artifact_count':len(artifact_ids),
                    'trace_run_count':len(trace_rows),'trace_snapshot_count':sum(len(group['snapshots']) for group in trace_groups),
                    'manifest_hash':digest(cleanup_manifest),'historical_cleanup_receipts':cleanup_receipts}
    coverage={'postgresql':'available','snapshot':'not_configured','clickhouse':'unavailable','gbrain':'unavailable','artifacts':'references_only'}
    # Inspect only existing ID-addressed directories; do not create an artifact root.
    from pathlib import Path
    from uuid import UUID
    artifact_root=Path(os.getenv('RESEARCH_ARTIFACT_ROOT') or '/app/data/research-experiments').absolute()
    if artifact_ids:
        present=0
        if artifact_root.is_dir() and not any(path.is_symlink() for path in [artifact_root,*artifact_root.parents]):
            for identifier in artifact_ids:
                try:
                    if str(UUID(identifier))!=identifier:
                        raise ValueError('Invalid artifact identity')
                    directory=artifact_root/identifier
                    if directory.is_symlink() or (directory.exists() and not directory.is_dir()):
                        raise ValueError('Invalid artifact directory')
                    if directory.is_dir():
                        if any(path.is_symlink() or not path.is_file() for path in directory.iterdir()):
                            raise ValueError('Invalid artifact contents')
                        present+=1
                except (TypeError,ValueError,OSError):
                    blockers.append('ARTIFACT_IDENTITY_OR_CONTENT_UNVERIFIED')
            coverage['artifacts']='observed_directories'
            entries.append({'store':'artifacts','table':'existing_research_directories','count':present})
            if present!=len(artifact_ids):
                blockers.append('ARTIFACT_REFERENCE_DIRECTORY_MISMATCH')
        else:
            blockers.append('ARTIFACT_ROOT_UNAVAILABLE')

    if os.getenv('SNAPSHOT_DATABASE_URL'):
        try:
            with snapshot_engine().connect() as connection:
                for name in ('hyperliquid_account_snapshots','hyperliquid_trades'):
                    count=connection.execute(text(f"SELECT count(*) FROM {name} WHERE account_id=:account"),args).scalar_one()
                    if count:
                        entries.append({'store':'snapshot','table':name,'count':count})
                        blockers.append('SNAPSHOT_HISTORY_REQUIRES_EXPLICIT_CLEANUP:'+name)
            coverage['snapshot']='available'
        except SQLAlchemyError:
            coverage['snapshot']='unavailable'
    if coverage['snapshot']!='available':
        blockers.append('SNAPSHOT_DEPENDENCIES_UNVERIFIED')
    try:
        client=get_clickhouse_client()
        for name in ('agent_llm_traces','agent_run_traces','analysis_results','trade_decisions',
                     'trade_reflections','decision_context_snapshots','market_snapshots'):
            if not client.query('EXISTS TABLE '+name).result_rows[0][0]:
                continue
            count=client.query('SELECT count() FROM '+name+' FINAL WHERE account_id={account:UInt64}',
                               parameters={'account':account}).result_rows[0][0]
            if count:
                entries.append({'store':'clickhouse','table':name,'count':count})
        coverage['clickhouse']='available'
    except (ClickHouseError,OSError):
        blockers.append('CLICKHOUSE_DEPENDENCIES_UNVERIFIED')
    try:
        entities={f'alpha-arena-account-{account}',
                  os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive').replace(':','-')+f'-account-{account}'}
        for entity in sorted(entities):
            result=call_memory_tool('recall',{'entity':entity,'limit':100})
            facts=result.get('facts')
            if not isinstance(facts,list):
                raise MemoryUnavailable('GBRAIN_RECALL_INVALID')
            facts=[fact for fact in facts if isinstance(fact,dict) and fact.get('entity_slug')==entity
                   and not (fact.get('expired_at') or fact.get('superseded_by'))]
            # Match the original entity predicate. The remote total can include
            # unfiltered results; only count the returned scoped, active facts.
            entries.append({'store':'gbrain','table':entity,'count':len(facts),'count_basis':'returned_only'})
            if facts and 'GBRAIN_ACCOUNT_MEMORY_PRESENT' not in blockers:
                blockers.append('GBRAIN_ACCOUNT_MEMORY_PRESENT')
        coverage['gbrain']='observed_default_source'
    except MemoryUnavailable:
        blockers.append('GBRAIN_DEPENDENCIES_UNVERIFIED')
    blockers.append('ORIGINAL_CASCADE_DELETE_NOT_MIGRATED')
    return {'account_id':account,'account':dict(state),'items':entries,'coverage':coverage,
            'blockers':list(dict.fromkeys(blockers)),'can_delete':False,'local_plan':local_plan}
