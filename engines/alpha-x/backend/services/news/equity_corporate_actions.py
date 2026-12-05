"""Point-in-time observations from Alpaca's Corporate Actions v1 API."""
from datetime import date

import requests
from sqlalchemy import text

from services.evidence_hash import canonical_json, digest


SOURCE_URL = 'https://data.alpaca.markets/v1/corporate-actions'
SYMBOL_FIELDS = ('symbol', 'old_symbol', 'new_symbol', 'alternate_symbol',
                 'source_symbol', 'acquirer_symbol', 'acquiree_symbol')
DATE_FIELDS = ('effective_date', 'ex_date', 'payable_date', 'process_date')


class CorporateActionsUnavailable(ValueError):
    pass


def corporate_action_observations(groups, symbol):
    for kind, actions in groups.items():
        for action in actions:
            if not action.get('id') or not any(action.get(field) == symbol for field in SYMBOL_FIELDS):
                continue
            basis = next((field for field in DATE_FIELDS if action.get(field)), None)
            if basis is None:
                continue
            day = date.fromisoformat(action[basis])
            yield {'action_id': action['id'], 'kind': kind, 'action_date': day.isoformat(),
                   'date_basis': basis, 'published_at': None, 'source_url': SOURCE_URL, 'payload': action}


def fetch_corporate_actions(symbol, start_date, end_date, *, key, secret):
    if not key or not secret:
        raise CorporateActionsUnavailable('ALPACA_MARKET_DATA_NOT_CONFIGURED')
    params = {'symbols': symbol, 'start': start_date.isoformat(), 'end': end_date.isoformat(), 'limit': 1000}
    collected = {}
    with requests.Session() as session:
        session.headers.update({'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret,
                                'Accept': 'application/json'})
        while True:
            try:
                response = session.get(SOURCE_URL, params=params, timeout=(5, 15), allow_redirects=False)
            except requests.RequestException as error:
                raise CorporateActionsUnavailable('ALPACA_REQUEST_FAILED') from error
            if response.status_code != 200:
                raise CorporateActionsUnavailable(f'ALPACA_HTTP_{response.status_code}')
            data = response.json()
            for observation in corporate_action_observations(data['corporate_actions'] or {}, symbol):
                collected[observation['action_id']] = observation
            token = data.get('next_page_token')
            if not token:
                return list(collected.values())
            if token == params.get('page_token'):
                raise CorporateActionsUnavailable('ALPACA_PAGINATION_INVALID')
            params['page_token'] = token


def save_corporate_actions(connection, underlying_id, observations):
    rows = [{'underlying_id': underlying_id, 'action_id': row['action_id'], 'evidence_key': digest(row),
             'action_date': row['action_date'], 'payload': canonical_json(row)} for row in observations]
    if rows:
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:scope, 0))'),
                           {'scope': f'quant-equity-corporate-actions:{underlying_id}'})
        connection.execute(text("""
            INSERT INTO quant_equity_corporate_actions
                (underlying_id, action_id, evidence_key, action_date, payload)
            SELECT :underlying_id, :action_id, :evidence_key, CAST(:action_date AS date), CAST(:payload AS jsonb)
            WHERE :evidence_key IS DISTINCT FROM (
                SELECT evidence_key FROM quant_equity_corporate_actions
                WHERE underlying_id = :underlying_id AND action_id = :action_id
                ORDER BY received_at DESC, observation_id DESC LIMIT 1
            )
        """), rows)


def read_corporate_actions(connection, underlying_id, start_date, end_date, as_of, *, limit=100, offset=0):
    params = {'underlying_id': underlying_id, 'start': start_date, 'end': end_date,
              'as_of': as_of, 'limit': limit + 1, 'offset': offset}
    rows = connection.execute(text("""
        SELECT payload, evidence_key, received_at
        FROM (
            SELECT DISTINCT ON (action_id) action_id, payload, evidence_key, action_date, received_at
            FROM quant_equity_corporate_actions
            WHERE underlying_id = :underlying_id AND received_at <= :as_of
            ORDER BY action_id, received_at DESC, observation_id DESC
        ) current
        WHERE action_date BETWEEN :start AND :end
        ORDER BY action_date DESC, action_id
        LIMIT :limit OFFSET :offset
    """), params).mappings().all()
    return [
        {**row['payload'], 'evidence_key': row['evidence_key'],
         'received_at': row['received_at'], 'available_at': row['received_at']}
        for row in rows[:limit]
    ], len(rows) > limit
