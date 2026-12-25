"""Account configuration on the original system_configs keys."""
import json
import os

from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.equity_factors import equity_factor_catalog
from services.factor_reads import factor_catalog
from services.research_configuration_contract import ResearchConfig, ResearchPreset
from services.research_topics import TOPIC_KEYS, TOPIC_DEFAULT_FACTORS, equity_topic_catalog, topic_catalog


KEYS = {
    'resources': 'adaptive.research.v25.',
    'research': 'adaptive.research.preset.',
    'topics': 'adaptive.research.topics.',
    'factor_pool': 'adaptive.research.factors.',
    'initialization': 'adaptive.initialization.',
    'approval': 'adaptive.ecosystem.',
}


def shared_research_account(connection, owner, account):
    """Reuse the existing Crypto research settings for the owner's equity research."""
    primary = connection.execute(text("""
        SELECT a.id FROM accounts a
        JOIN system_configs c ON c.key = 'adaptive.research.v25.' || a.id
        WHERE a.user_id=:owner AND a.market_type='CRYPTO'
          AND a.engine_type='FACTOR_DRIVEN' AND a.is_deleted IS FALSE
        ORDER BY a.id LIMIT 1
    """), {'owner': owner}).scalar_one_or_none()
    return primary if primary is not None else account


def shared_research_resources(connection, owner, account):
    return _read(connection, shared_research_account(connection, owner, account))['resources'] or {}


def _read(connection, account):
    keys = [prefix + str(account) for prefix in KEYS.values()]
    stored = dict(connection.execute(text("""
        SELECT key,value FROM system_configs WHERE key=ANY(:keys)
    """), {'keys':keys}).all())
    return {group:json.loads(stored[prefix+str(account)]) if prefix+str(account) in stored else None
            for group,prefix in KEYS.items()}


def _groups(raw):
    values = raw['resources'] or {}
    resources = ResearchConfig.model_validate({key:value for key,value in values.items()
                                               if key in ResearchConfig.model_fields}).model_dump()
    preset = raw['research']
    if preset:
        preset = dict(preset)
        periods = preset.pop('factorPeriods', None)
        if 'factorCombinations' not in preset and periods:
            preset['factorCombinations'] = [{'period':period,'factors':list(TOPIC_DEFAULT_FACTORS['MULTI_FACTOR'])}
                                            for period in dict.fromkeys(periods)]
    from services.strategy_review import ApprovalPolicy
    approval = dict(raw['approval'] or {})
    approval.pop('max_drawdown',None)
    topics = raw['topics'] or {}
    return {'resources':resources,'research':preset,'topics':{
        key:topics.get(key, {'allowed_factor_names':list(TOPIC_DEFAULT_FACTORS[key]),
                             'enabled':True,'news_enabled':True}) for key in TOPIC_KEYS},
        'factor_pool':raw['factor_pool'] or {'factors':{}},'initialization':raw['initialization'],
        'approval':ApprovalPolicy.model_validate(approval).model_dump()}



def topic_factors(topic, options, factor_pool):
    policy = options.get(topic, {})
    if not policy.get('enabled',True):
        return []
    disabled = {name for name,item in factor_pool.get('factors',{}).items()
                if not item.get('research_enabled',True)}
    return [name for name in dict.fromkeys(policy.get('allowed_factor_names',TOPIC_DEFAULT_FACTORS[topic]))
            if name not in disabled and (policy.get('news_enabled',True) or not name.startswith('NEWS_'))]

def projection(connection, owner, account, market_type='CRYPTO'):
    from services.research_jobs import python_dispatch_configured

    require_owned_account(account, owner, connection=connection, market_type=market_type)
    raw = _read(connection, shared_research_account(connection, owner, account) if market_type == 'US_EQUITY' else account)
    if market_type == 'US_EQUITY':
        resources = ResearchConfig.model_validate(raw['resources'] or {}).model_dump()
        return {'account_id': account, 'market_type': market_type, 'revision': digest(raw),
                'groups': {'resources': resources}, 'saved_groups': ['resources'] if raw['resources'] else [],
                'resource_schema': ResearchConfig.model_json_schema(), 'topics': equity_topic_catalog(),
                'factors': equity_factor_catalog()['items'],
                'python_dispatch_available': python_dispatch_configured(),
                'research_dispatch_configured': os.getenv('QUANT_RESEARCH_DISPATCH_OWNER') == 'openmausbot'}
    groups = _groups(raw)
    return {'account_id':account,'revision':digest(raw),'groups':groups,
            'saved_groups':[key for key,value in raw.items() if value is not None],
            'resource_schema':ResearchConfig.model_json_schema(),
            'topics':topic_catalog(),
            'factors':[{key:row.get(key) for key in ('name','category','display_name','display_name_zh')}
                       for row in factor_catalog(owner,connection=connection)['factors']],
            'python_dispatch_available':python_dispatch_configured(),
            'research_dispatch_configured':os.getenv('QUANT_RESEARCH_DISPATCH_OWNER')=='openmausbot'}


def read_configuration(owner, account, market_type='CRYPTO'):
    with read_engine().connect() as connection:
        return projection(connection,owner,account,market_type)


def save_configuration(owner, request):
    from services.research_jobs import require_research_dispatch_owner
    from services.strategy_review import ApprovalPolicy
    require_research_dispatch_owner()
    account = request.account_id
    with strategy_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection, market_type=request.market_type)
        engine = connection.execute(text("""
            SELECT engine_type FROM accounts WHERE id=:account AND user_id=:owner FOR UPDATE
        """),{'account':account,'owner':owner}).scalar_one()
        if engine!='FACTOR_DRIVEN':
            raise HTTPException(422,'FACTOR_DRIVEN_ACCOUNT_REQUIRED')
        config_account = shared_research_account(connection, owner, account) if request.market_type == 'US_EQUITY' else account
        raw = _read(connection,config_account)
        if digest(raw)!=request.expected_revision:
            raise HTTPException(409,'LAB_CONFIGURATION_REVISION_CONFLICT')
        changes = request.model_dump(exclude={'account_id','market_type','expected_revision'},exclude_none=True)
        # Explicit null costs are part of the account contract, not omitted values.
        if request.resources is not None:
            changes['resources']=request.resources.model_dump()
        if request.research is not None:
            changes['research']=request.research.model_dump()
        if not changes:
            raise HTTPException(422,'LAB_CONFIGURATION_GROUP_INVALID')
        if request.market_type == 'US_EQUITY':
            if set(changes) != {'resources'}:
                raise HTTPException(422, 'EQUITY_RESOURCE_CONFIGURATION_REQUIRED')
            connection.execute(text('''
                INSERT INTO system_configs(key,value) VALUES (:key,:value)
                ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=CURRENT_TIMESTAMP
            '''), {'key': KEYS['resources'] + str(config_account), 'value': canonical_json(changes['resources'])})
            return projection(connection, owner, account, request.market_type)
        if 'approval' in changes:
            changes['approval']=ApprovalPolicy.model_validate(changes['approval']).model_dump()
        groups = _groups({**raw,**changes})
        definitions = {row['name']:row for row in factor_catalog(owner,connection=connection)['factors']}
        if 'topics' in changes:
            topics=changes['topics']
            if set(topics)!=set(TOPIC_KEYS):
                raise HTTPException(422,'FIXED_TOPIC_CONFIGURATION_REQUIRED')
            for row in topics.values():
                if set(row['allowed_factor_names'])-set(definitions):
                    raise HTTPException(422,'TOPIC_FACTOR_NOT_REGISTERED')
                row['allowed_factor_names']=list(dict.fromkeys(row['allowed_factor_names']))
        if 'factor_pool' in changes and set(changes['factor_pool']['factors'])-set(definitions):
            raise HTTPException(422,'FACTOR_NOT_REGISTERED')
        if groups['research'] and ('research' in changes or 'resources' in changes):
            preset = ResearchPreset.model_validate(groups['research']).model_dump()
            effective = topic_factors(preset['topicKey'],groups['topics'],groups['factor_pool'])
            if not effective:
                raise HTTPException(422,'RESEARCH_TOPIC_FACTOR_NOT_ALLOWED')
            if preset['selection']=='MANUAL':
                names={name.strip() for name in preset['factors'].split(',') if name.strip()}
                disabled={name for name,policy in groups['factor_pool']['factors'].items() if not policy.get('research_enabled',True)}
                if not names or names-set(definitions) or names-set(effective) or names & disabled:
                    raise HTTPException(422,'MANUAL_FACTOR_DISABLED_OR_UNAVAILABLE')
            if 'research' in changes:
                preset['factorCombinations']=[{'period':row['period'],'factors':list(effective)} for row in preset['factorCombinations']]
            preset['budget']=''
            preset['python']=groups['resources']['python_enabled']
            changes['research']=preset
        for group,value in changes.items():
            connection.execute(text("""
                INSERT INTO system_configs(key,value) VALUES (:key,:value)
                ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=CURRENT_TIMESTAMP
            """),{'key':KEYS[group]+str(account),'value':canonical_json(value)})
        if set(changes) & {'research','resources','topics','factor_pool'}:
            # Only pending schedule requests are rebuilt after explicit settings edits.
            # Existing research jobs retain the original frozen inputs.
            row = connection.execute(text("""
                SELECT values FROM adaptive_research_schedules
                WHERE account_id=:account AND owner_id=:owner FOR UPDATE
            """),{'account':account,'owner':owner}).mappings().one_or_none()
            if row:
                values = dict(row['values'])
                for key in ('pending_requests','topic_queue','topic_selection','selected_topic_keys'):
                    values.pop(key,None)
                if groups['research']:
                    values['preset']=changes.get('research',groups['research'])
                connection.execute(text("""
                    UPDATE adaptive_research_schedules SET values=CAST(:values AS json),revision=revision+1
                    WHERE account_id=:account AND owner_id=:owner
                """),{'values':canonical_json(values),'account':account,'owner':owner})
        return projection(connection,owner,account)
