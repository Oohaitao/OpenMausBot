"""Classic frozen rule validation on original decision snapshots and forward OOS windows."""
import json
from copy import deepcopy
from datetime import datetime,timezone
from uuid import UUID,uuid4,uuid5,NAMESPACE_URL
from sqlalchemy import text
from clickhouse_connect.driver.exceptions import ClickHouseError
from fastapi import HTTPException
from database.connection import read_engine
from services.account_scope import require_owned_account
from services.evidence_hash import digest,canonical_json
from services.native_reflection import FrozenRule,epoch,evaluate_frozen_rule,synthetic_episode,validate_canonical_bars,ReflectionResult
from services.quant_memory import notify_memory_event

DAY=86400
MAX_SNAPSHOTS=2000

def iso(value):
    return datetime.fromtimestamp(epoch(value),timezone.utc).isoformat()

def stored_snapshot_hash(payload):
    excluded={'storage_hash'} if payload.get('storage_schema')=='decision_snapshot_v2' else {'storage_hash','available_at','cycle_result'}
    return digest({key:value for key,value in payload.items() if key not in excluded})

class ValidationRepository:
    def __init__(self):
        from services.canonical_market.repository import MarketDataRepository
        self.market = MarketDataRepository(source='hyperliquid')

    def read_snapshots(self, account_id, symbol, start, end, limit):
        return list(self.market.client.query('''SELECT account_id, symbol, snapshot_id,
            toUnixTimestamp64Milli(ts)/1000 AS ts, ingested_at, payload, version
            FROM decision_context_snapshots FINAL WHERE account_id={account:UInt64}
            AND symbol={symbol:String} AND ts>=fromUnixTimestamp({start:Int64})
            AND ts<fromUnixTimestamp({end:Int64}) ORDER BY ts, snapshot_id LIMIT {limit:UInt32}''',
            parameters={'account': account_id, 'symbol': symbol, 'start': int(start), 'end': int(end),
                        'limit': min(MAX_SNAPSHOTS, limit)}).named_results())

    def read_1m(self, symbol, start, end):
        return self.market.read_1m(symbol, start, end)


class ExperienceValidationService:
    def __init__(self):
        self.repository=None

    def _repository(self):
        if self.repository is None:
            self.repository=ValidationRepository()
        return self.repository

    @staticmethod
    def key(account_id,task_id):
        UUID(task_id)
        return f'experience_validation.{int(account_id)}.{task_id}'

    def get(self,connection,account_id,task_id,lock=False):
        raw=connection.execute(text('SELECT value FROM system_configs WHERE key=:key'+(' FOR UPDATE' if lock else '')),
                               {'key':self.key(account_id,task_id)}).scalar_one_or_none()
        if raw is None:
            raise HTTPException(404,'Validation task not found')
        task=json.loads(raw)
        self._validate_identity(task,account_id,task_id)
        return task

    @staticmethod
    def _validate_identity(task, account_id, task_id):
        if task['account_id'] != account_id or task['task_id'] != task_id or digest(task['rule']) != task['frozen_rule_hash']:
            raise ValueError('validation_task_identity_mismatch')
        frozen = epoch(task['frozen_at'])
        if not (task['split_timestamp'] == frozen and task['train_start'] == frozen-30*DAY
                and task['train_end'] == frozen and task['oos_start'] == frozen and task['oos_end'] == frozen+30*DAY
                and task['environment'] == 'mainnet' and task['market_source'] == 'hyperliquid'
                and task['cost_source'] == 'modeling_assumptions'):
            raise ValueError('validation_frozen_ranges_mismatch')
        if digest(task['train_dataset']) != task['train_digest']:
            raise ValueError('validation_train_digest_mismatch')
        if task.get('dataset_digest') != digest({'train': task['train_dataset'], 'oos': task['oos_dataset']}):
            raise ValueError('validation_dataset_digest_mismatch')
        if task.get('result') is not None and task.get('result_digest') != digest(task['result']):
            raise ValueError('validation_result_digest_mismatch')

    def _dataset(self, account_id, rule, start, end, now, *, read_prices=True, observation_end=None):
        observations, bars, excluded, seen = [], {}, 0, set()
        repository = self._repository()
        try:
            rows = repository.read_snapshots(account_id, rule['symbol'], start, end, MAX_SNAPSHOTS)
        except (ClickHouseError,ValueError,TypeError,KeyError):
            return {'observations': [], 'bars': [], 'excluded_count': 0, 'status': 'unavailable',
                    'reason': 'snapshot_storage_unavailable'}
        for row in rows:
            try:
                payload = json.loads(row['payload']) if isinstance(row['payload'], str) else deepcopy(row['payload'])
                if payload.get('preview_only') is True:
                    raise ValueError('independent_preview_not_validation_observation')
                selected = payload.get('storage_schema') == 'decision_snapshot_v2'
                snap_time = epoch(row['ts'] if selected else payload['timestamp'])
                known_at=row['ingested_at'] if selected else payload['available_at']
                if isinstance(known_at,datetime) and known_at.tzinfo is None:
                    known_at=known_at.replace(tzinfo=timezone.utc)
                known=epoch(known_at)
                selected_factors = payload.get('market_context', {}).get('factors', {}) if selected else payload.get('factors', {})
                if selected and not any(selected_factors.values()):
                    raise ValueError('selected_factors_not_recorded')
                entry = (int(known)//60+1)*60
                facts = {k: v for k, v in payload.items() if k not in {'snapshot_hash', 'available_at', 'cycle_result'}}
                if payload.get('storage_schema') in {'decision_snapshot_v1', 'decision_snapshot_v2'}:
                    integrity_valid = payload.get('storage_hash') == stored_snapshot_hash(payload)
                else:
                    integrity_valid = payload['snapshot_hash'] == digest(facts)
                quality = payload.get('data_quality') or {}
                if not (row['account_id'] == account_id and row['symbol'] == rule['symbol']
                        and (selected or (payload['symbol'] == rule['symbol'] and payload['snapshot_id'] == row['snapshot_id']))
                        and abs(epoch(row['ts'])-snap_time) < .001 and integrity_valid
                        and payload.get('market_source') == 'hyperliquid' and payload.get('environment') == 'mainnet'
                        and known >= snap_time and start <= snap_time < end
                        and start <= entry < (end if observation_end is None else observation_end)
                        and entry >= snap_time and known <= epoch(now)
                        and (selected or quality.get('block_new_trade') is False)
                        and not quality.get('errors') and entry not in seen):
                    raise ValueError('snapshot_not_point_in_time_eligible')
                window_quality = (quality.get('timeframes') or {}).get(rule['timeframe'], {})
                if window_quality.get('indicators_valid') is False or window_quality.get('complete') is False:
                    raise ValueError('invalid_original_factors')
                # Crossing windows are retained as observations for evaluator purge; never read future prices.
                outcome_end = entry+rule['horizon_seconds']
                path = []
                if read_prices and outcome_end <= end and outcome_end <= epoch(now):
                    path = validate_canonical_bars(repository.read_1m(rule['symbol'], entry, outcome_end),
                        rule['symbol'], entry, outcome_end, now)
                observations.append({'timestamp': entry, 'available_at': iso(known),
                    'snapshot_timestamp': iso(snap_time), 'symbol': rule['symbol'],
                    'snapshot_id': row['snapshot_id'], 'snapshot_hash': payload.get('runtime_snapshot_hash', payload.get('snapshot_hash')),
                    'source_version': row.get('version'), 'factors': selected_factors})
                seen.add(entry)
                for bar in path:
                    bars.setdefault(bar['timestamp'], bar)
            except (ClickHouseError,ValueError,TypeError,KeyError):
                excluded += 1
        observations.sort(key=lambda r: r['timestamp'])
        return {'observations': observations, 'bars': [bars[t] for t in sorted(bars)],
                'excluded_count': excluded, 'status': 'available' if observations else 'unavailable',
                'reason': None if observations else 'no_eligible_point_in_time_observations'}

    def create(self, connection, *, account_id, rule, source_episode_id=None, cost_source='modeling_assumptions', now=None, origin=None):
        if cost_source != 'modeling_assumptions':
            raise ValueError('cost_source_must_be_modeling_assumptions')
        rule = FrozenRule.model_validate(rule).model_dump(mode='json')
        now = now or datetime.now(timezone.utc)
        frozen = epoch(now)
        if source_episode_id:
            self._source_episode(connection, account_id, source_episode_id, rule['symbol'])
        train = self._dataset(account_id, rule, frozen-30*DAY, frozen, now)
        task = {'task_id': str(uuid4()), 'account_id': account_id, 'environment': 'mainnet',
            'market_source': 'hyperliquid', 'rule': rule, 'frozen_rule_hash': digest(rule),
            'frozen_at': iso(now), 'split_timestamp': frozen, 'train_start': frozen-30*DAY,
            'train_end': frozen, 'oos_start': frozen, 'oos_end': frozen+30*DAY,
            'cost_source': cost_source, 'source_episode_id': source_episode_id,
            'train_dataset': train, 'train_digest': digest(train),
            'oos_dataset': {'observations': [], 'bars': []}, 'result': None,
            'status': 'frozen', 'evaluator_version': 'frozen_rule_v1', 'receipt_id': None, 'bot_origin': origin}
        task['dataset_digest'] = digest({'train': train, 'oos': task['oos_dataset']})
        connection.execute(text("""
            INSERT INTO system_configs(key,value,description) VALUES(:key,:value,'Immutable frozen rule and forward OOS validation')
        """),{'key':self.key(account_id,task['task_id']),'value':canonical_json(task)})
        return task

    def run(self, connection, *, account_id, task_id, now=None):
        task=self.get(connection,account_id,task_id,lock=True)
        if task.get('receipt_id'):
            return task  # Publication permanently freezes the proof and dataset.
        now = now or datetime.now(timezone.utc)
        upper = min(epoch(now), task['oos_end'])
        previous = task['oos_dataset']
        # Each previously observed entry and canonical version is immutable across retries.
        new = self._dataset(account_id, task['rule'], task['oos_start'], upper, now,
            read_prices=False, observation_end=task['oos_end']) if upper > task['oos_start'] else {'observations': [], 'bars': []}
        obs = {r['timestamp']: r for r in previous['observations']}
        bars = {r['timestamp']: r for r in previous['bars']}
        seen_snapshots = {r['snapshot_id'] for r in previous['observations']}
        for r in new['observations']:
            if r['snapshot_id'] not in seen_snapshots and r['timestamp'] not in obs:
                obs[r['timestamp']] = r
                seen_snapshots.add(r['snapshot_id'])
        # Freeze cognition immediately, independently of outcome maturity. Later source
        # revisions cannot move its entry/known-at or replace its original factors.
        # Price windows are read solely against that saved observation's symbol/entry.
        for observed in obs.values():
            entry = observed['timestamp']
            outcome_end = entry+task['rule']['horizon_seconds']
            if outcome_end > upper or all(t in bars for t in range(int(entry), int(outcome_end), 60)):
                continue
            try:
                path = validate_canonical_bars(self._repository().read_1m(observed['symbol'], entry, outcome_end),
                    observed['symbol'], entry, outcome_end, now)
                for bar in path:
                    bars.setdefault(bar['timestamp'], bar)
            except (ClickHouseError,ValueError,TypeError,KeyError):
                pass  # Pending or incomplete outcome never discards frozen cognition.
        task['oos_dataset'] = {'observations': [obs[t] for t in sorted(obs)], 'bars': [bars[t] for t in sorted(bars)]}
        result = evaluate_frozen_rule(task['rule'], task['train_dataset']['observations']+task['oos_dataset']['observations'],
            task['train_dataset']['bars']+task['oos_dataset']['bars'], split_timestamp=task['split_timestamp'])
        task.update(result=result, result_digest=digest(result), status=result['status'], verified_at=iso(now),
                    dataset_digest=digest({'train': task['train_dataset'], 'oos': task['oos_dataset']}))
        connection.execute(text("UPDATE system_configs SET value=:value,updated_at=timezone('UTC',now()) WHERE key=:key"),
                           {'key':self.key(account_id,task_id),'value':canonical_json(task)})
        return task


    @staticmethod
    def _source_episode(connection,account_id,episode_id,symbol):
        row=connection.execute(text("""
            SELECT id,trade_id,symbol,context,reflection,reflection_run_id,market_source
            FROM reflection_episodes WHERE account_id=:account AND id=:id AND symbol=:symbol
              AND market_source='hyperliquid' AND status='completed'
        """),{'account':account_id,'id':episode_id,'symbol':symbol}).mappings().one_or_none()
        if row is None or synthetic_episode(row['trade_id'],row['context']):
            raise ValueError('real_completed_source_episode_required')
        context=row['context']
        reflected=ReflectionResult.model_validate(row['reflection'])
        snapshot=context.get('original_snapshot') or {}
        if not (reflected.trade_id==row['trade_id'] and context.get('snapshot_id')==snapshot.get('snapshot_id')
                and snapshot.get('symbol')==symbol and context.get('account_id')==account_id
                and context.get('trade_id')==row['trade_id'] and context.get('orders') and context.get('fills')
                and snapshot.get('environment')=='mainnet'):
            raise ValueError('real_completed_source_episode_identity_required')
        for role,run_id in [('analysis',context.get('analysis_run_id')),('decision',context.get('decision_run_id')),('reflection',row['reflection_run_id'])]:
            proof=connection.execute(text("""
                SELECT run_id FROM agent_runs WHERE run_id=:id AND account_id=:account AND agent_key=:role
                   AND snapshot_id=:snapshot AND status=:status
            """),{'id':run_id,'account':account_id,'role':role,'snapshot':context['snapshot_id'],
                  'status':'succeeded' if role=='reflection' else 'completed'}).scalar_one_or_none()
            if proof is None:
                raise ValueError('real_completed_source_episode_runs_required')
        return dict(row)

    def stage_publish(self, connection, account_id, task_id):
        from services.quant_memory import _permission, _epoch
        from services.memory_epoch import MEMORY_SINCE
        task=self.get(connection,account_id,task_id,lock=True)
        engine=connection.execute(text('SELECT engine_type FROM accounts WHERE id=:account'),{'account':account_id}).scalar_one()
        if engine!='CONFIG_DRIVEN':
            raise ValueError('classic_account_required')
        if not _permission(connection,account_id,'reflection','write'):
            raise ValueError('memory_write_disabled')
        result=task.get('result') or {}
        if task['status']!='supported' or result.get('status')!='supported' or not task.get('source_episode_id'):
            raise ValueError('supported_server_result_and_source_episode_required')
        episode=self._source_episode(connection,account_id,task['source_episode_id'],task['rule']['symbol'])
        actual=evaluate_frozen_rule(task['rule'],task['train_dataset']['observations']+task['oos_dataset']['observations'],
            task['train_dataset']['bars']+task['oos_dataset']['bars'],split_timestamp=task['split_timestamp'])
        if digest(actual)!=task['result_digest']:
            raise ValueError('server_result_manifest_mismatch')
        context=episode['context']
        reflected=ReflectionResult.model_validate(episode['reflection'])
        provenance={key:context[key] for key in ('trade_id','decision_id','snapshot_id','analysis_run_id','decision_run_id')}
        provenance.update(reflection_run_id=episode['reflection_run_id'],symbol=episode['symbol'],
            market_source=episode['market_source'],timestamp=context['closed_at'],fingerprint=None)
        payload={'account_id':account_id,'type':'market_pattern','lesson':reflected.lesson,'pattern':reflected.pattern,
            'future_rule':reflected.future_rule,'confidence':reflected.memory_confidence,'provenance':provenance,
            'frozen_rule':task['rule'],'verification_status':'supported','source_type':'deterministic_historical_validation',
            'sample_support':{'train_sample_count':result['train']['sample_count'],'oos_sample_count':result['oos']['sample_count'],
                              'oos_net_expectation':result['oos']['net_expectation']},'verified_at':task['verified_at'],
            'verification':{'source':'deterministic_historical_validation','task_id':task_id,
                'frozen_rule_hash':task['frozen_rule_hash'],'dataset_digest':task['dataset_digest'],'result_digest':task['result_digest'],
                'train_start':iso(result['train']['start']),'train_end':iso(result['train']['end']),
                'oos_start':iso(result['oos']['start']),'oos_end':iso(result['oos']['end'])}}
        if (_epoch(task.get('verified_at')) or 0) < MEMORY_SINCE:
            raise ValueError('validation_before_memory_reset')
        payload['memory_epoch'] = MEMORY_SINCE
        key=f'{account_id}:{task_id}:validated_pattern'
        args={'id':str(uuid5(NAMESPACE_URL,key)),'account':account_id,'key':key,'payload':canonical_json(payload)}
        connection.execute(text("""
            INSERT INTO pending_memory_receipts(id,account_id,idempotency_key,operation,payload,status,attempts,max_attempts,next_attempt_at,created_at,updated_at)
            VALUES(:id,:account,:key,'remember_pattern',CAST(:payload AS json),'pending',0,3,timezone('UTC',now()),timezone('UTC',now()),timezone('UTC',now()))
            ON CONFLICT(idempotency_key) DO NOTHING
        """),args)
        notify_memory_event(connection, 'pending', account_id=account_id)
        receipt=connection.execute(text("""
            SELECT id,status,payload FROM pending_memory_receipts WHERE account_id=:account AND idempotency_key=:key
        """),args).mappings().one()
        if digest({k:v for k,v in receipt['payload'].items() if k!='delivery_receipt'})!=digest(payload):
            raise ValueError('validation_receipt_payload_mismatch')
        task['receipt_id']=receipt['id']
        connection.execute(text("UPDATE system_configs SET value=:value,updated_at=timezone('UTC',now()) WHERE key=:key"),
            {'key':self.key(account_id,task_id),'value':canonical_json(task)})
        return self.summary(task,connection)

    def list(self,connection,account_id):
        return [self.summary(json.loads(raw),connection) for raw in connection.execute(text("""
            SELECT value FROM system_configs WHERE key LIKE :prefix ORDER BY id DESC LIMIT 50
        """),{'prefix':f'experience_validation.{account_id}.%'}).scalars()]

    @staticmethod
    def summary(task,connection=None):
        result={key:value for key,value in task.items() if key not in ('train_dataset','oos_dataset')}
        result.update(train_data_status=task['train_dataset'].get('status'),
                      train_data_reason=task['train_dataset'].get('reason'),
                      train_observation_count=len(task['train_dataset']['observations']),
                      oos_observation_count=len(task['oos_dataset']['observations']),
                      publication_available=task["status"]=="supported" and bool(task.get("source_episode_id")))
        if connection is not None and task.get("receipt_id"):
            receipt=connection.execute(text("SELECT id,status,error_code,payload FROM pending_memory_receipts WHERE id=:id AND account_id=:account"),
                {"id":task["receipt_id"],"account":task["account_id"]}).mappings().one_or_none()
            if receipt:
                result["publication"]={"receipt_id":receipt["id"],"status":receipt["status"],"error_code":receipt["error_code"],
                    "memory_id":(receipt["payload"].get("delivery_receipt") or {}).get("memory_id")}
        return result

def validation_list(owner,account):
    with read_engine().connect() as connection:
        require_owned_account(account,owner,connection=connection)
        service=ExperienceValidationService()
        items=service.list(connection,account)
        sources=[]
        for row in connection.execute(text("""
            SELECT id,symbol,trade_id,context,reflection FROM reflection_episodes WHERE account_id=:account
              AND status='completed' AND market_source='hyperliquid' ORDER BY closed_at DESC LIMIT 50
        """),{'account':account}).mappings():
            try:
                service._source_episode(connection,account,row['id'],row['symbol'])
            except ValueError:
                continue
            sources.append({'id':row['id'],'symbol':row['symbol'],'trade_id':row['trade_id'],
                'closed_at':row['context'].get('closed_at'),'pattern':row['reflection'].get('pattern')})
    return {'items':items,'source_episodes':sources}
