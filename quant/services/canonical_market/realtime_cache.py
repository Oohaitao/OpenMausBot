"""Redis projections used by OpenMausBot Quant market context."""
import json
import logging
import os
from functools import cache
from urllib.parse import quote

from redis import Redis
from redis.exceptions import RedisError


log = logging.getLogger(__name__)
COLLECTION_WORKER_KEY = 'market:collector:mainnet:worker'
RESEARCH_WORKER_KEY = 'quant:worker:research'


@cache
def market_redis():
    url = os.environ.get('REDIS_URL', '').strip()
    return Redis.from_url(url, decode_responses=True, socket_timeout=3, socket_connect_timeout=3) if url else None


def instrument_cache_key(market_type, instrument_id, projection):
    from .source import MARKET_TYPES
    if market_type not in MARKET_TYPES or not instrument_id.startswith(market_type + '/'):
        raise ValueError('Instrument belongs to a different market')
    return ':'.join(('market', 'instrument', market_type, quote(instrument_id, safe=''), quote(projection, safe='')))


def write_cache(key, value, ttl):
    client = market_redis()
    if client is None:
        return
    try:
        client.setex(key, ttl, json.dumps(value, allow_nan=False))
    except RedisError as error:
        log.warning('Market cache update unavailable: %s', type(error).__name__)


def read_cache(key):
    client = market_redis()
    if client is None:
        return {}
    try:
        raw = client.get(key)
        if raw:
            value = json.loads(raw)
            if isinstance(value, dict):
                return value
    except (RedisError, ValueError) as error:
        log.warning('Market cache read unavailable: %s', type(error).__name__)
    return {}
