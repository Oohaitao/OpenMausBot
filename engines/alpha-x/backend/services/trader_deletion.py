"""Account-scoped port of the original DeletionPlan local transaction.

The remote memory fence and final API orchestration remain outside this module.
No worker or HTTP route may invoke the local apply step before that integration.
"""
import hashlib
import json
from collections import defaultdict
from uuid import UUID,uuid4
from pathlib import Path
import os

from sqlalchemy import MetaData,Table,select,and_,or_,cast,String,inspect,text
from sqlalchemy.exc import SQLAlchemyError
from fastapi import HTTPException

from services.account_scope import require_owned_account

# Alpha-X 48e41c6 ORM registry and explicit logical links.
SOURCE_TABLES = ['account_agent_configs',
 'account_agent_model_bindings',
 'account_asset_snapshots',
 'account_program_bindings',
 'account_prompt_bindings',
 'account_strategy_configs',
 'accounts',
 'adaptive_account_active_strategies',
 'adaptive_account_settings',
 'adaptive_active_strategy_revisions',
 'adaptive_engine_events',
 'adaptive_execution_admissions',
 'adaptive_execution_journal',
 'adaptive_factor_snapshots',
 'adaptive_factor_statistics_snapshots',
 'adaptive_funding_settlements',
 'adaptive_live_capital_states',
 'adaptive_live_mandates',
 'adaptive_memory_records',
 'adaptive_outcome_evaluations',
 'adaptive_research_experiments',
 'adaptive_research_schedules',
 'adaptive_research_steps',
 'adaptive_strategy_deletions',
 'adaptive_strategy_initialization_batches',
 'adaptive_strategy_initialization_jobs',
 'adaptive_strategy_initializations',
 'adaptive_strategy_match_runs',
 'adaptive_strategy_pool_seats',
 'adaptive_strategy_research_jobs',
 'adaptive_strategy_templates',
 'adaptive_strategy_validation_runs',
 'adaptive_strategy_versions',
 'adaptive_trading_plans',
 'adaptive_trading_theses',
 'adaptive_validation_exposures',
 'agent_runs',
 'ai_attribution_conversations',
 'ai_attribution_messages',
 'ai_decision_logs',
 'ai_program_conversations',
 'ai_program_messages',
 'ai_prompt_conversations',
 'ai_prompt_messages',
 'ai_signal_conversations',
 'ai_signal_messages',
 'backtest_results',
 'backtest_trigger_logs',
 'binance_account_snapshots',
 'binance_backfill_tasks',
 'binance_strategy_plan_results',
 'binance_strategy_states',
 'binance_wallets',
 'bot_chat_bindings',
 'bot_configs',
 'crypto_klines',
 'crypto_price_ticks',
 'crypto_prices',
 'custom_factors',
 'ecosystem_agent_jobs',
 'ecosystem_memory_outbox',
 'exchange_account_bindings',
 'exchange_connections',
 'factor_effectiveness',
 'factor_values',
 'global_sampling_configs',
 'hyper_ai_conversations',
 'hyper_ai_memory',
 'hyper_ai_messages',
 'hyper_ai_profile',
 'hyperliquid_account_snapshots',
 'hyperliquid_backfill_tasks',
 'hyperliquid_exchange_actions',
 'hyperliquid_positions',
 'hyperliquid_wallets',
 'kline_ai_analysis_logs',
 'kline_collection_tasks',
 'llm_models',
 'llm_providers',
 'login_accounts',
 'macro_agent_schedules',
 'macro_digest_versions',
 'market_asset_metrics',
 'market_orderbook_snapshots',
 'market_regime_configs',
 'market_sentiment_metrics',
 'market_trades_aggregated',
 'news_articles',
 'news_factor_definitions',
 'news_factor_latest',
 'news_factor_snapshots',
 'orders',
 'pending_memory_receipts',
 'perp_funding',
 'positions',
 'price_samples',
 'program_execution_logs',
 'prompt_backtest_items',
 'prompt_backtest_tasks',
 'prompt_templates',
 'reflection_episodes',
 'research_factor_usage',
 'signal_definitions',
 'signal_pools',
 'signal_trigger_logs',
 'strategy_review_sessions',
 'system_configs',
 'trader_exchange_bindings',
 'trader_trigger_config',
 'trades',
 'trading_configs',
 'trading_programs',
 'user_auth_sessions',
 'user_exchange_config',
 'user_subscriptions',
 'users',
 'xbrain_bridge_outbox']
LOGICAL_LINKS = [('adaptive_strategy_versions','adaptive_validation_exposures','strategy_version_id','id'),
 ('adaptive_strategy_research_jobs', 'adaptive_research_steps', 'job_id', 'id'),
 ('adaptive_strategy_research_jobs', 'adaptive_research_experiments', 'job_id', 'id'),
 ('adaptive_strategy_research_jobs', 'adaptive_strategy_initialization_jobs', 'job_id', 'id'),
 ('adaptive_strategy_templates', 'adaptive_strategy_versions', 'template_id', 'id'),
 ('adaptive_strategy_versions', 'adaptive_strategy_validation_runs', 'strategy_version_id', 'id'),
 ('adaptive_strategy_versions', 'adaptive_research_experiments', 'strategy_version_id', 'id'),
 ('adaptive_strategy_versions', 'strategy_review_sessions', 'strategy_version_id', 'id'),
 ('adaptive_strategy_versions', 'adaptive_strategy_pool_seats', 'strategy_version_id', 'id'),
 ('adaptive_strategy_versions', 'research_factor_usage', 'strategy_version_id', 'id'),
 ('adaptive_strategy_versions', 'adaptive_memory_records', 'strategy_version_id', 'id'),
 ('adaptive_strategy_versions', 'adaptive_active_strategy_revisions', 'strategy_version_id', 'id'),
 ('adaptive_strategy_versions', 'adaptive_strategy_deletions', 'id', 'id'),
 ('adaptive_strategy_validation_runs', 'research_factor_usage', 'evaluation_id', 'id'),
 ('adaptive_strategy_validation_runs', 'strategy_review_sessions', 'evaluation_id', 'id'),
 ('adaptive_strategy_initializations', 'adaptive_strategy_initialization_batches', 'initialization_id', 'id'),
 ('adaptive_strategy_initializations', 'adaptive_strategy_initialization_jobs', 'initialization_id', 'id'),
 ('adaptive_strategy_initialization_batches', 'adaptive_strategy_initialization_jobs', 'batch_id', 'id'),
 ('macro_digest_versions', 'news_factor_snapshots', 'digest_id', 'id'),
 ('news_factor_definitions', 'news_factor_snapshots', 'factor_id', 'id'),
 ('news_factor_snapshots', 'news_factor_latest', 'snapshot_id', 'id'),
 ('news_factor_definitions', 'news_factor_latest', 'factor_id', 'id'),
 ('agent_runs', 'adaptive_research_steps', 'agent_run_id', 'run_id'),
 ('ecosystem_agent_jobs', 'macro_digest_versions', 'news_agent_run_id', 'id'),
 ('adaptive_factor_snapshots', 'adaptive_strategy_match_runs', 'factor_snapshot_id', 'id'),
 ('adaptive_strategy_match_runs', 'adaptive_account_active_strategies', 'match_run_id', 'id'),
 ('adaptive_strategy_match_runs', 'adaptive_active_strategy_revisions', 'match_run_id', 'id'),
 ('adaptive_strategy_match_runs', 'adaptive_trading_plans', 'match_run_id', 'id'),
 ('adaptive_trading_theses', 'adaptive_trading_plans', 'thesis_id', 'id'),
 ('bot_configs', 'bot_chat_bindings', 'platform', 'platform'),
 ('agent_runs', 'xbrain_bridge_outbox', 'run_id', 'run_id')]
PRESERVE = {'adaptive_validation_exposures'}
SHARED_PARENTS = {'users','login_accounts','user_auth_sessions','user_subscriptions','llm_models',
                  'llm_providers','prompt_templates','trading_programs','exchange_connections',
                  'signal_definitions','signal_pools','adaptive_strategy_templates','bot_configs'}
ACTIVE = {'REQUESTED','QUEUED','RUNNING','CANCELLING','PROCESSING','DELIVERING','WAITING_NEXT_BATCH',
          'WAITING_CONTINUATION','ENTRY_PENDING','INTENT_READY','SUBMITTED','NEW','PARTIALLY_FILLED','OPEN','PENDING'}


def stable(value):
    return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'),default=str)


def fingerprint(value):
    return hashlib.sha256(stable(value).encode()).hexdigest()


def guard(name,row):
    state=str(row.get('state',row.get('status','')) or '').upper()
    if name in ('pending_memory_receipts','ecosystem_memory_outbox'):
        if state in ('DELIVERING','PROCESSING','RUNNING'):
            return 'MEMORY_DELIVERY_RUNNING'
    elif state in ACTIVE and name not in ('signal_definitions','signal_pools'):
        return 'ACTIVE_RECORD'
    if name in ('account_prompt_bindings','account_program_bindings') and row.get('is_deleted') is not True:
        return 'BOUND_CONFIGURATION_PRESENT'
    if name=='accounts' and str(row.get('auto_trading_enabled')).lower()=='true':
        return 'ACCOUNT_AUTO_TRADING_ENABLED'
    if name in ('positions','hyperliquid_positions') and float(row.get('quantity') or row.get('position_size') or 0)!=0:
        return 'OPEN_POSITION'
    if name=='binance_strategy_states' and (row.get('active_plan_id') or str(row.get('position_stage')).upper()!='FLAT'):
        return 'BINANCE_ACTIVE_PLAN'
    if name=='ecosystem_memory_outbox' and row.get('attempts') and not (row.get('receipt') or {}).get('memory_id'):
        return 'ECOSYSTEM_MEMORY_DELIVERY_ID_UNVERIFIED'
    if name in ('ai_decision_logs','program_execution_logs'):
        operation=row.get('operation',row.get('decision_action'))
        if operation in ('buy','sell') and str(row.get('executed',row.get('success'))).lower()=='true' and row.get('realized_pnl') is None:
            return 'UNSETTLED_TRADE'
    if name=='adaptive_account_active_strategies':
        return 'ACTIVE_STRATEGY_PRESENT'
    if name=='adaptive_execution_journal' and state not in ('RECONCILED','CANCELLED','REJECTED','EXPIRED'):
        return 'LIVE_ORDERS_UNRESOLVED'
    if name=='adaptive_execution_admissions' and state not in ('REVOKED','REJECTED','EXPIRED','CANCELLED'):
        return 'LIVE_ADMISSION_PRESENT'
    if name=='adaptive_trading_plans' and row.get('execution_mode')=='LIVE' and state not in ('CLOSED','CANCELLED','REJECTED','EXPIRED','SUPERSEDED'):
        return 'LIVE_PLAN_UNRESOLVED'
    if name=='adaptive_live_mandates' and row.get('enabled'):
        return 'LIVE_MANDATE_ENABLED'
    if name=='strategy_review_sessions' and not row.get('closed_at'):
        return 'REVIEW_RUNNING'
    return None


def account_config_keys(connection,owner,account):
    return connection.execute(text("""
        SELECT key FROM system_configs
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
          'owner_text':str(owner),'account_text':str(account)}).scalars().all()


class LocalDeletionPlan:
    def __init__(self,connection,owner,account,*,strategy_ids=(),config_keys=(),artifacts=(),lock=False):
        self.connection,self.owner,self.account,self.lock=connection,owner,account,lock
        require_owned_account(account,owner,connection=connection)
        inspector=inspect(connection)
        self.schema=inspector.default_schema_name
        self.present=set(inspector.get_table_names(schema=self.schema))
        self.metadata=MetaData()
        self.tables={}
        self.rows=defaultdict(dict)
        self.blockers=set()
        self.artifacts=set(artifacts)
        self.preserved={}
        self.links=defaultdict(set)
        self.fks=defaultdict(set)
        # Known source tables only; external FK targets are checked, never deleted.
        for child in sorted(self.present):
            for fk in inspector.get_foreign_keys(child,schema=self.schema):
                parent=fk['referred_table']
                if fk.get('referred_schema') not in (None,self.schema):
                    continue
                if parent in SOURCE_TABLES:
                    edge=(child,tuple(fk['constrained_columns']),tuple(fk['referred_columns']))
                    self.links[parent].add(edge)
                    self.fks[parent].add(edge)
        for parent,child,field,parent_field in LOGICAL_LINKS:
            if parent in self.present and child in self.present:
                self.links[parent].add((child,(field,),(parent_field,)))
        for name in sorted(self.present.intersection(SOURCE_TABLES)):
            columns={column['name'] for column in inspector.get_columns(name,schema=self.schema)}
            if 'account_id' in columns and name!='accounts':
                self.links['accounts'].add((name,('account_id',),('id',)))
        for name in sorted(self.present-set(SOURCE_TABLES)):
            if 'account_id' in {column['name'] for column in inspector.get_columns(name,schema=self.schema)}:
                self.collect(name,{'account_id':account})
        self.collect('accounts',{'id':account,'user_id':owner})
        for identifier in sorted(set(strategy_ids)):
            self.collect('adaptive_strategy_versions',{'id':identifier,'owner_id':owner})
        for key in sorted(set(config_keys)):
            self.collect('system_configs',{'key':key})
        done=set()
        while True:
            pending=[(name,key,row) for name,items in self.rows.items() for key,row in items.items() if (name,key) not in done]
            if not pending:break
            for name,key,row in pending:
                done.add((name,key))
                for child,fields,parent_fields in sorted(self.links[name]):
                    values={field:row[parent] for field,parent in zip(fields,parent_fields)}
                    if all(value is not None for value in values.values()):
                        self.collect(child,values)
                self.expand_record(name,row)
        if self.rows.get('adaptive_strategy_versions'):
            for row in self.rows['adaptive_strategy_versions'].values():
                for name,field in (
                    ('adaptive_account_active_strategies','strategy_version_id'),
                    ('adaptive_trading_plans','origin_strategy_version_id'),
                    ('adaptive_trading_theses','strategy_version_id'),
                    ('adaptive_execution_journal','strategy_version_id'),
                    ('adaptive_execution_admissions','strategy_version_id'),
                    ('adaptive_strategy_match_runs','selected_version_id'),
                ):
                    if name not in self.present:continue
                    table=self.table(name)
                    if self.connection.execute(select(table.c[field]).where(table.c[field]==row['id']).limit(1)).first():
                        self.blockers.add('STRATEGY_TRADING_HISTORY_REFERENCE:'+name)
        for identifier in sorted(self.artifacts):
            if 'adaptive_research_experiments' in self.present:
                table=self.table('adaptive_research_experiments')
                if self.connection.execute(select(table.c.id).where(table.c.id==identifier,table.c.account_id!=self.account)).first():
                    self.blockers.add('ARTIFACT_REFERENCED_BY_OTHER_ACCOUNT')
            for job in self.references('adaptive_strategy_research_jobs',('result',),identifier):
                if job.get('owner_id')!=self.owner or job.get('account_id')!=self.account:
                    self.blockers.add('ARTIFACT_REFERENCED_BY_OTHER_RESEARCH')
        self.order=self.dependency_order()
        self.exposure_inserts=self.missing_exposures()

    def references(self,name,fields,identifier):
        if name not in self.present:return []
        table=self.table(name)
        query=select(table).where(or_(*(cast(table.c[field],String).contains(identifier,autoescape=True) for field in fields)))
        if self.lock:query=query.with_for_update()
        return [dict(row) for row in self.connection.execute(query).mappings()]

    def expand_record(self,name,row):
        identifier=row.get('id',row.get('run_id'))
        if name=='adaptive_research_experiments':
            self.artifacts.add(row['id'])
            if row.get('strategy_version_id'):
                self.collect('adaptive_strategy_versions',{'id':row['strategy_version_id']})
            for evaluation in self.references('adaptive_strategy_validation_runs',('report',),row['id']):
                self.collect('adaptive_strategy_validation_runs',{'id':evaluation['id']})
        elif name=='adaptive_strategy_validation_runs':
            self.collect('adaptive_strategy_versions',{'id':row['strategy_version_id']})
        elif name=='adaptive_research_steps' and row.get('agent_run_id'):
            self.collect('agent_runs',{'run_id':row['agent_run_id']})
        elif name=='adaptive_strategy_research_jobs':
            result=row.get('result') or {}
            dataset=(result.get('dataset') or {}).get('dataset_id')
            if dataset:self.artifacts.add(dataset)
            versions={item.get('strategy_version_id') for field in ('candidates','trials')
                      for item in (result.get(field) or []) if isinstance(item,dict)}
            versions.add(result.get('strategy_version_id'))
            for version in sorted(versions-{None}):
                self.collect('adaptive_strategy_versions',{'id':version})
        elif name=='adaptive_strategy_versions':
            for job in self.references('adaptive_strategy_research_jobs',('result',),row['id']):
                if job.get('owner_id')!=self.owner or job.get('account_id')!=self.account:
                    self.blockers.add('STRATEGY_REFERENCED_BY_OTHER_RESEARCH')
                elif str(job.get('state')).upper() in ACTIVE:
                    self.blockers.add('RESEARCH_RUNNING')
            for batch in self.references('adaptive_strategy_initialization_batches',('metrics',),row['id']):
                parent=self.table('adaptive_strategy_initializations')
                scope=self.connection.execute(select(parent).where(parent.c.id==batch['initialization_id'])).mappings().one_or_none()
                if scope is None or scope['owner_id']!=self.owner or scope['account_id']!=self.account:
                    self.blockers.add('STRATEGY_REFERENCED_BY_OTHER_INITIALIZATION')
                elif str(scope['status']).upper() in ACTIVE:
                    self.blockers.add('RESEARCH_INITIALIZATION_RUNNING')
        if isinstance(identifier,str) and len(identifier)>=32 and name not in ('system_configs','ecosystem_memory_outbox','ecosystem_agent_jobs','adaptive_engine_events'):
            for child,fields in (('ecosystem_memory_outbox',('fact_key','payload')),
                ('ecosystem_agent_jobs',('payload','result')),('pending_memory_receipts',('payload',)),
                ('reflection_episodes',('context',)),('adaptive_memory_records',('payload',))):
                for related in self.references(child,fields,identifier):
                    self.collect(child,{'id':related['id']})
            for child in ('adaptive_engine_events','adaptive_outcome_evaluations'):
                self.collect(child,{'target_id':identifier})
        if name in ('adaptive_research_experiments','adaptive_strategy_research_jobs'):
            for prefix in ('adaptive.research.history.deleted.','adaptive.python.history.deleted.'):
                self.collect('system_configs',{'key':f'{prefix}{self.owner}.{self.account}.{identifier}'})

    def table(self,name):
        if name not in self.tables:
            self.tables[name]=Table(name,self.metadata,schema=self.schema,autoload_with=self.connection,resolve_fks=False)
        return self.tables[name]

    def collect(self,name,criteria):
        if name not in self.present:return
        table=self.table(name)
        condition=and_(*(table.c[field]==value for field,value in criteria.items()))
        query=select(table).where(condition)
        if self.lock:query=query.with_for_update()
        for result in self.connection.execute(query).mappings():
            row=dict(result)
            if name in PRESERVE:
                if row.get('owner_id')!=self.owner:
                    self.blockers.add('CROSS_OWNER_REFERENCE:'+name)
                else:self.preserved[row['id']]=row
                continue
            if name not in SOURCE_TABLES or name in SHARED_PARENTS:
                self.blockers.add('SHARED_OR_UNREGISTERED_REFERENCE:'+name)
                continue
            if any(row.get(key) not in (None,self.owner) for key in ('owner_id','user_id','owner_user_id')):
                self.blockers.add('CROSS_OWNER_REFERENCE:'+name);continue
            if 'account_id' in row and row['account_id']!=self.account:
                self.blockers.add('CROSS_ACCOUNT_REFERENCE:'+name);continue
            pk=tuple(column.name for column in table.primary_key.columns)
            if not pk:
                self.blockers.add('PRIMARY_KEY_MISSING:'+name);continue
            identity=tuple(row[key] for key in pk)
            self.rows[name][identity]=row
            issue=guard(name,row)
            if issue:self.blockers.add(issue+':'+name)

    def dependency_order(self):
        pending=set(self.rows)
        result=[]
        while pending:
            ready=sorted(name for name in pending if not {child for child,_,_ in self.fks[name] if child!=name}&pending)
            if not ready:
                self.blockers.add('LOCAL_DELETE_DEPENDENCY_CYCLE')
                break
            if 'accounts' in ready and len(pending)>1:
                ready.remove('accounts')
                if not ready:
                    self.blockers.add('LOCAL_DELETE_DEPENDENCY_CYCLE');break
            result.extend(ready);pending.difference_update(ready)
        # Self-FK children are not assumed deletable by arbitrary order.
        for name in self.rows:
            for child,fields,parents in self.fks[name]:
                if child==name and any(all(row.get(field) is not None for field in fields) for row in self.rows[name].values()):
                    self.blockers.add('SELF_REFERENCE_REQUIRES_RECONCILIATION:'+name)
        return result

    def missing_exposures(self):
        if not self.rows.get('adaptive_strategy_versions'):
            return []
        if 'adaptive_validation_exposures' not in self.present:
            self.blockers.add('VALIDATION_EXPOSURE_TABLE_MISSING')
            return []
        known={(row['strategy_version_id'],row['symbol'],row['market_source']) for row in self.preserved.values()}
        versions={row['id']:row for row in self.rows['adaptive_strategy_versions'].values()}
        inserts=[]
        for evaluation in self.rows.get('adaptive_strategy_validation_runs',{}).values():
            version=versions.get(evaluation['strategy_version_id'])
            window=(evaluation.get('report') or {}).get('windows',{}).get('oos')
            if not version or not window:continue
            definition=version['definition']
            if len(window)!=2 or not all(type(value) is int for value in window) or window[0]>=window[1]:
                self.blockers.add('VALIDATION_WINDOW_IDENTITY_INVALID');continue
            for symbol in definition.get('symbols',[]):
                for source in definition.get('market_sources',[]):
                    identity=(version['id'],symbol,source)
                    if identity in known:continue
                    known.add(identity)
                    inserts.append({'owner_id':version['owner_id'],'strategy_version_id':version['id'],
                        'symbol':symbol,'market_source':source,'window_start':window[0],'window_end':window[1],
                        'family_hash':hashlib.sha256(str(definition.get('family')).encode()).hexdigest(),
                        'payload':{'historical_content_erased':True,'independent':False,'state':'HISTORICALLY_EXPOSED'}})
        return sorted(inserts,key=stable)

    def manifest(self):
        runs=self.rows.get('agent_runs',{}).values()
        runs=list(runs)
        return {'owner_id':self.owner,'account_id':self.account,'artifacts':sorted(self.artifacts),
                'trace_groups':[{'account':self.account,'runs':sorted(row['run_id'] for row in runs),
                    'snapshots':sorted({row['snapshot_id'] for row in runs if row.get('snapshot_id')})}] if runs else [],
                'state':'PENDING','counts':{name:len(rows) for name,rows in sorted(self.rows.items())}}

    def token(self):
        return fingerprint({'manifest':self.manifest(),'blockers':sorted(self.blockers),
            'rows':sorted((name,stable(key),fingerprint(row)) for name,rows in self.rows.items() for key,row in rows.items()),
            'preserved':sorted((key,fingerprint(row)) for key,row in self.preserved.items()),'exposure_inserts':self.exposure_inserts})

    def summary(self):
        manifest=self.manifest()
        return {'mode':'PREVIEW_ONLY','postgresql_order':self.order,
                'unresolved_tables':sorted(set(self.rows)-set(self.order)),
                'preserve_validation_exposure':True,'preserved_exposure_count':len(self.preserved),'reconstructed_exposure_count':len(self.exposure_inserts),
                'artifact_count':len(self.artifacts),'trace_run_count':sum(len(group['runs']) for group in manifest['trace_groups']),
                'trace_snapshot_count':sum(len(group['snapshots']) for group in manifest['trace_groups']),
                'manifest_hash':fingerprint(manifest),'row_fingerprint':self.token(),
                'row_counts':manifest['counts'],'blockers':sorted(self.blockers)}

    def _apply_local_after_remote_confirmation(self,confirmed_token):
        """Internal transaction phase only. Caller must re-lock/rebuild after G03,
        confirm no newly published memory, and verify all external blockers.
        This is deliberately not connected to a route or worker in this batch.
        """
        if not self.lock or self.blockers or self.token()!=confirmed_token:
            raise ValueError('LOCAL_DELETION_PLAN_CHANGED_OR_BLOCKED')
        from datetime import datetime,timezone
        for exposure in self.exposure_inserts:
            self.connection.execute(self.table('adaptive_validation_exposures').insert().values(
                **exposure,id=str(uuid4()),created_at=datetime.now(timezone.utc).isoformat()))
        for identifier in self.preserved:
            self.connection.execute(self.table('adaptive_validation_exposures').update().where(
                self.table('adaptive_validation_exposures').c.id==identifier).values(
                payload={'historical_content_erased':True,'independent':False,'state':'HISTORICALLY_EXPOSED'}))
        for name in self.order:
            table=self.table(name)
            keys=[column.name for column in table.primary_key.columns]
            for identity in self.rows[name]:
                result=self.connection.execute(table.delete().where(and_(*(table.c[key]==value for key,value in zip(keys,identity)))))
                if result.rowcount!=1:raise ValueError('LOCAL_DELETION_ROW_CHANGED')
        cleanup_id='data.deletion.cleanup.'+str(uuid4())
        self.connection.execute(text("INSERT INTO system_configs(key,value) VALUES(:key,:value)"),
            {'key':cleanup_id,'value':stable(self.manifest())})
        return cleanup_id


TRACE_TABLES=('agent_llm_traces','agent_run_traces','analysis_results','trade_decisions','trade_reflections',
              'decision_context_snapshots','market_snapshots')


def list_cleanup_receipts(owner):
    from database.connection import read_engine
    with read_engine().connect() as connection:
        return {'items':[{'id':key,'account_id':payload.get('account_id'),'state':payload['state'],
            'error':payload.get('error'),'counts':payload.get('counts',{})}
            for key,raw in connection.execute(text("SELECT key,value FROM system_configs WHERE key LIKE 'data.deletion.cleanup.%' ORDER BY id DESC"))
            if (payload:=json.loads(raw)).get('owner_id')==owner]}


def finish_cleanup(owner,identifier):
    """Resume an existing original durable cleanup receipt, independent of account existence.
    Internal only until account lifecycle integration; never create an unearned receipt.
    """
    from services.trading_settings import trading_write_engine
    from services.research_artifacts import ArtifactStore
    from database.clickhouse_connection import get_clickhouse_client
    from clickhouse_connect.driver.exceptions import ClickHouseError
    prefix='data.deletion.cleanup.'
    if not identifier.startswith(prefix) or str(UUID(identifier[len(prefix):]))!=identifier[len(prefix):]:
        raise HTTPException(404,'Cleanup receipt not found')
    with trading_write_engine().begin() as connection:
        raw=connection.execute(text("SELECT value FROM system_configs WHERE key=:key FOR UPDATE"),{'key':identifier}).scalar_one_or_none()
        payload=json.loads(raw) if raw is not None else None
        if not payload or payload.get('owner_id')!=owner:
            raise HTTPException(404,'Cleanup receipt not found')
        if payload.get('state')=='COMPLETE':
            return {'id':identifier,'state':'COMPLETE'}
        if payload.get('state') not in ('PENDING','RETRY_REQUIRED'):
            raise ValueError('CLEANUP_RECEIPT_STATE_INVALID')
        try:
            artifacts=payload['artifacts']
            if artifacts:
                root=Path(os.getenv('RESEARCH_ARTIFACT_ROOT') or '/app/data/research-experiments').absolute()
                if not root.is_dir():raise ValueError('ARTIFACT_ROOT_UNAVAILABLE')
                store=ArtifactStore(root)
                for artifact in artifacts:
                    if str(UUID(artifact))!=artifact:raise ValueError('ARTIFACT_IDENTITY_INVALID')
                    path=root/artifact
                    if path.is_symlink():raise ValueError('ARTIFACT_PATH_INVALID')
                    if path.exists():store.remove(artifact)
            if payload['trace_groups']:
                client=get_clickhouse_client()
                for group in payload['trace_groups']:
                    for table in TRACE_TABLES:
                        snapshots=table in ('decision_context_snapshots','market_snapshots')
                        if not group['snapshots' if snapshots else 'runs']:continue
                        if not client.query('EXISTS TABLE '+table).result_rows[0][0]:continue
                        condition='snapshot_id IN {snapshots:Array(String)}' if snapshots else 'run_id IN {runs:Array(String)}'
                        client.command('ALTER TABLE '+table+' DELETE WHERE account_id={account:UInt64} AND '+condition+' SETTINGS mutations_sync=2',
                                       parameters=group)
            payload.update(state='COMPLETE',error=None)
        except (OSError,ValueError,KeyError,SQLAlchemyError,ClickHouseError):
            payload.update(state='RETRY_REQUIRED',error='ARTIFACT_OR_TRACE_CLEANUP_UNCONFIRMED')
        connection.execute(text("UPDATE system_configs SET value=:value,updated_at=CURRENT_TIMESTAMP WHERE key=:key"),
                           {'key':identifier,'value':stable(payload)})
    return {'id':identifier,'state':payload['state'],'error':payload.get('error')}

def prepare_account_memory_cleanup(owner,account,expected_fingerprint,request_id):
    """Explicit preparation step; the user must inspect again before physical delete."""
    from services.trading_trader_settings import account_deletion_dependencies
    from services.quant_memory import cleanup_account_memories
    preview=account_deletion_dependencies(owner,account)
    if preview['local_plan']['row_fingerprint']!=expected_fingerprint:
        raise HTTPException(409,'DELETION_PLAN_CHANGED')
    if not preview['can_prepare_cleanup']:
        raise HTTPException(409,'ACCOUNT_CLEANUP_NOT_READY')
    result=cleanup_account_memories(owner,account,request_id=request_id,
        reason='User requested trader deletion',execute_remote=True,
        include_retired_index=True,include_ecosystem=True,include_classic=True)
    return {'account_id':account,'request_id':result['request_id'],'status':result['status'],
            'counts':result['counts'],'blockers':result['blockers'],'requires_new_preview':True}


def delete_confirmed_account(owner,account,expected_fingerprint):
    """Physical account deletion after the separately confirmed G03 phase.

    No remote deletion is initiated here. The primary transaction re-locks the
    exact row plan and repeats G03 inspection; external cleanup resumes from
    its original durable receipt only after commit.
    """
    from services.trading_trader_settings import account_deletion_dependencies
    from services.trading_settings import trading_write_engine
    from services.quant_memory import inspect_account_memory_cleanup,read_legacy_memory_mappings
    preview=account_deletion_dependencies(owner,account)
    if not preview['can_delete'] or preview['local_plan']['row_fingerprint']!=expected_fingerprint:
        raise HTTPException(409,'ACCOUNT_DELETION_NOT_READY_OR_CHANGED')
    with trading_write_engine().begin() as connection:
        connection.execute(text('SELECT id FROM accounts WHERE id=:account AND user_id=:owner FOR UPDATE'),
                           {'account':account,'owner':owner})
        plan=LocalDeletionPlan(connection,owner,account,config_keys=account_config_keys(connection,owner,account),lock=True)
        if plan.blockers or plan.token()!=expected_fingerprint:
            raise HTTPException(409,'ACCOUNT_DELETION_PLAN_CHANGED')
        # G03 inspection currently limits each history family to 500 rows. Do not
        # accept a truncated report as proof that every identity was withdrawn.
        rows=plan.rows
        if (len(rows.get('adaptive_memory_records',{}))>=500
            or len(rows.get('pending_memory_receipts',{}))>=500
            or len(rows.get('ecosystem_memory_outbox',{}))>=500):
            raise HTTPException(409,'G03_CLEANUP_HISTORY_COVERAGE_UNVERIFIED')
        memory=inspect_account_memory_cleanup(owner,account,connection=connection,check_remote=True)
        mappings=read_legacy_memory_mappings(owner,account,connection=connection,limit=500)
        terminal={'revoked_confirmed','local_only','retired_source_confirmed_withdrawn','retired_source_cancelled'}
        if memory.get('coverage_complete') is not True or memory['status']!='CONFIRMED' or memory['blockers'] or memory['counts'].get('remote_default_active_facts')!=0 or any(
                item['identity_status'] not in terminal for item in mappings['items']):
            raise HTTPException(409,'GBRAIN_ACCOUNT_CLEANUP_UNCONFIRMED')
        cleanup_id=plan._apply_local_after_remote_confirmation(expected_fingerprint)
    cleanup=finish_cleanup(owner,cleanup_id)
    return {'deleted':True,'account_id':account,'exchange_connections_preserved':True,
            'cleanup':cleanup,'deleted_counts':preview['local_plan']['row_counts']}
