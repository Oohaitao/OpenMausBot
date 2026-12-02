"""Owner-scoped Alpha-X templates and immutable DRAFT strategy versions."""
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid4, uuid5

from pydantic import ValidationError
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.evidence_hash import canonical_json, digest
from services.factor_reads import factor_catalog, lock_factor_catalog
from services.strategy_schema import FAMILIES, StrategyDSL, registered_names


VERSION_FIELDS = '''id, template_id, version, definition, definition_hash,
                    state, evaluation_id, created_at, approved_at'''


def list_templates():
    return [{'code': code, 'name': name, 'family': code, 'source_type': 'builtin_template',
             'status': 'RESEARCH_ONLY'} for code, name in FAMILIES.items()]


def list_versions(owner_id, offset, limit, template_id=None):
    condition = '''owner_id = :owner AND deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM users WHERE users.id = :owner AND users.is_active = 'true')'''
    parameters = {'owner': owner_id, 'offset': offset, 'limit': limit}
    if template_id is not None:
        condition += ' AND template_id = :template'
        parameters['template'] = template_id
    order = 'version DESC, id DESC' if template_id else 'created_at DESC, id DESC'
    with read_engine().connect() as connection:
        total = connection.execute(text(f'SELECT COUNT(*) FROM adaptive_strategy_versions WHERE {condition}'), parameters).scalar_one()
        rows = connection.execute(text(f'''
            SELECT {VERSION_FIELDS} FROM adaptive_strategy_versions WHERE {condition}
            ORDER BY {order} LIMIT :limit OFFSET :offset
        '''), parameters).mappings().all()
    return {'items': [dict(row) for row in rows], 'offset': offset, 'total': total}


def save_draft(owner_id, definition, request_id, template_id=None):
    now = datetime.now(timezone.utc).isoformat()
    target_template = template_id or str(uuid5(NAMESPACE_URL, 'openmausbot:strategy-template:' + request_id))
    with strategy_write_engine().begin() as connection:
        active = connection.execute(text(
            "SELECT id FROM users WHERE id = :owner AND is_active = 'true'"
        ), {'owner': owner_id}).scalar_one_or_none()
        if active is None:
            return {'state': 'UNAVAILABLE', 'reason': 'STRATEGY_OWNER_UNAVAILABLE'}
        lock_factor_catalog(connection)
        registered = frozenset(factor['name'] for factor in factor_catalog(owner_id, connection=connection)['factors'])
        token = registered_names.set(registered)
        try:
            dsl = StrategyDSL.model_validate(definition)
        except ValidationError as error:
            return {'state': 'UNAVAILABLE', 'reason': 'INVALID_STRATEGY_DEFINITION',
                    'issues': [{'field': '.'.join(map(str, item['loc'])), 'message': item['msg']}
                               for item in error.errors(include_input=False, include_context=False, include_url=False)]}
        finally:
            registered_names.reset(token)
        if any(rule.name not in registered for rule in dsl.factor_requirements):
            return {'state': 'UNAVAILABLE', 'reason': 'FACTOR_NOT_REGISTERED'}
        document = dsl.model_dump()
        definition_hash = digest(document)
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:operation, 0))'),
                           {'operation': 'openmausbot:strategy-draft:' + request_id})
        saved = connection.execute(text(f'''
            SELECT {VERSION_FIELDS}, owner_id, deleted_at FROM adaptive_strategy_versions WHERE id = :id
        '''), {'id': request_id}).mappings().one_or_none()
        if saved is not None:
            if (saved.owner_id != owner_id or saved.deleted_at is not None
                    or saved.template_id != target_template or saved.definition_hash != definition_hash):
                return {'state': 'UNAVAILABLE', 'reason': 'STRATEGY_REQUEST_CONFLICT'}
            return {'state': 'SAVED', 'item': {key: value for key, value in saved.items() if key not in ('owner_id', 'deleted_at')}}
        removed = connection.execute(text(
            'SELECT EXISTS (SELECT 1 FROM adaptive_strategy_deletions WHERE id = :id)'
        ), {'id': request_id}).scalar_one()
        if removed:
            return {'state': 'UNAVAILABLE', 'reason': 'STRATEGY_REQUEST_CONFLICT'}
        if template_id is None:
            connection.execute(text('''
                INSERT INTO adaptive_strategy_templates (id, owner_id, code, name, family, source_type, created_at)
                VALUES (:template, :owner, :code, :name, :family, 'builtin_template', :created)
            '''), {'template': target_template, 'owner': owner_id, 'code': f'user_{owner_id}_{uuid4().hex[:12]}',
                   'name': dsl.name, 'family': dsl.family, 'created': now})
        else:
            owned = connection.execute(text('''
                SELECT id FROM adaptive_strategy_templates
                WHERE id = :template AND owner_id = :owner FOR UPDATE
            '''), {'template': template_id, 'owner': owner_id}).scalar_one_or_none()
            if owned is None:
                return {'state': 'UNAVAILABLE', 'reason': 'TEMPLATE_NOT_OWNED'}
        number = connection.execute(text('''
            SELECT GREATEST(
                COALESCE((SELECT MAX(version) FROM adaptive_strategy_versions WHERE template_id = :template), 0),
                COALESCE((SELECT MAX(version) FROM adaptive_strategy_deletions WHERE template_id = :template), 0)
            ) + 1
        '''), {'template': target_template}).scalar_one()
        row = connection.execute(text(f'''
            INSERT INTO adaptive_strategy_versions (id, template_id, owner_id, version, definition,
                definition_hash, state, created_at)
            VALUES (:id, :template, :owner, :number, CAST(:definition AS json), :hash, 'DRAFT', :created)
            RETURNING {VERSION_FIELDS}
        '''), {'id': request_id, 'template': target_template, 'owner': owner_id, 'number': number,
               'definition': canonical_json(document), 'hash': definition_hash, 'created': now}).mappings().one()
        return {'state': 'SAVED', 'item': dict(row)}
