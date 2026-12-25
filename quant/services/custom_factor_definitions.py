"""Write expressions in the OpenMausBot Quant definition catalog."""
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from database.connection import factor_write_engine
from services.factor_expression_engine import parse_expression
from services.factor_reads import lock_factor_catalog
from services.factor_registry import FACTOR_BY_NAME


def _editable_definition(conn, factor_id):
    return conn.execute(text('''
        SELECT name, expression FROM custom_factors WHERE id = :id AND source <> 'builtin_expression' FOR UPDATE
    '''), {'id': factor_id}).mappings().one_or_none()


def _used_by_strategy(conn, name):
    return conn.execute(text('''
        SELECT EXISTS (
            SELECT 1 FROM adaptive_strategy_versions
            WHERE definition::jsonb -> 'factor_requirements' @> jsonb_build_array(jsonb_build_object('name', CAST(:name AS text)))
        )
    '''), {'name': name}).scalar_one()


def _has_factor_history(conn, name):
    return conn.execute(text('''
        SELECT EXISTS (SELECT 1 FROM factor_values WHERE factor_name = :name)
            OR EXISTS (SELECT 1 FROM factor_effectiveness WHERE factor_name = :name)
    '''), {'name': name}).scalar_one()


def save_definition(name, expression, description, factor_id=None, *, is_active=None):
    try:
        _, dependencies = parse_expression(expression)
    except (SyntaxError, ValueError, OverflowError) as error:
        return {'success': False, 'error': str(error)}
    try:
        with factor_write_engine().begin() as conn:
            lock_factor_catalog(conn, exclusive=True)
            values = dict(name=name, expression=expression, description=description, id=factor_id, is_active=is_active)
            if factor_id is None:
                if len(name) > 80:
                    return {'success': False, 'error': 'Computable factor names are limited to 80 characters'}
                if name in FACTOR_BY_NAME:
                    return {'success': False, 'error': 'A built-in factor already uses this name'}
                if _has_factor_history(conn, name):
                    return {'success': False, 'error': 'FACTOR_NAME_HAS_HISTORY'}
                ident = conn.execute(text('''
                    INSERT INTO custom_factors (name, expression, description, category, source, is_active)
                    VALUES (:name, :expression, :description, 'custom', 'manual', COALESCE(:is_active, true)) RETURNING id
                '''), values).scalar_one()
            else:
                previous = _editable_definition(conn, factor_id)
                if previous is None:
                    return {'success': False, 'error': 'Editable custom definition not found'}
                if name != previous['name'] and name in FACTOR_BY_NAME:
                    return {'success': False, 'error': 'A built-in factor already uses this name'}
                if name != previous['name'] and len(name) > 80:
                    return {'success': False, 'error': 'Computable factor names are limited to 80 characters'}
                definition_changed = name != previous['name'] or expression != previous['expression']
                if (definition_changed or is_active is False) and _used_by_strategy(conn, previous['name']):
                    return {'success': False, 'error': 'FACTOR_IN_USE_BY_STRATEGY'}
                if definition_changed and (_has_factor_history(conn, previous['name']) or _has_factor_history(conn, name)):
                    return {'success': False, 'error': 'FACTOR_NAME_HAS_HISTORY'}
                ident = conn.execute(text('''
                    UPDATE custom_factors SET name=:name, expression=:expression, description=:description,
                        is_active=COALESCE(:is_active, is_active)
                    WHERE id=:id RETURNING id
                '''), values).scalar_one()
    except IntegrityError as error:
        if getattr(error.orig, 'pgcode', None) != '23505':
            raise
        return {'success': False, 'error': 'A custom factor already uses this name'}
    return {'success': True, 'id': ident, 'name': name, 'dependencies': dependencies}


def delete_definition(factor_id):
    with factor_write_engine().begin() as conn:
        lock_factor_catalog(conn, exclusive=True)
        definition = _editable_definition(conn, factor_id)
        if definition is None:
            return {'success': False, 'error': 'Editable custom definition not found'}
        name = definition['name']
        if name in FACTOR_BY_NAME or _used_by_strategy(conn, name):
            return {'success': False, 'error': 'FACTOR_IN_USE_BY_STRATEGY'}
        conn.execute(text('DELETE FROM factor_values WHERE factor_name = :name'), {'name': name})
        conn.execute(text('DELETE FROM factor_effectiveness WHERE factor_name = :name'), {'name': name})
        conn.execute(text('DELETE FROM custom_factors WHERE id = :id'), {'id': factor_id})
    return {'success': True, 'id': factor_id, 'name': name}
