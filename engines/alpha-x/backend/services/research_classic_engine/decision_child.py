"""Credential-free program decision process. Only the parent reads historical data."""
import builtins
import json
import math
from pathlib import Path
import resource
import sys
from types import SimpleNamespace

# -I excludes the script directory. Only this fixed, deployed model module is loaded.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from program_models import ActionType, Decision, Kline, MarketData, Position, RegimeInfo, Trade

LIMIT = 2 * 1024 * 1024


def send(message):
    raw = json.dumps(message, allow_nan=False, separators=(',', ':'))
    if len(raw.encode()) >= LIMIT:
        raise ValueError('CLASSIC_MESSAGE_TOO_LARGE')
    print(raw, flush=True)


def receive():
    raw = sys.stdin.buffer.readline(LIMIT)
    if not raw.endswith(b'\n'):
        raise ValueError('CLASSIC_MESSAGE_INVALID')
    return json.loads(raw)


class MarketReader:
    def __getattr__(self, method):
        def query(*args):
            send({'method': method, 'args': args})
            response = receive()
            value = response['value']
            if method == 'get_klines':
                return [Kline(**item) for item in value]
            if method == 'get_regime':
                return RegimeInfo(**value)
            return value
        return query


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (5, 6))
    memory = int(sys.argv[1])
    resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (16, 16))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    msg = receive()
    payload = msg['market']
    payload['positions'] = {k: Position(**v) for k, v in payload['positions'].items()}
    payload['recent_trades'] = [Trade(**t) for t in payload['recent_trades']]
    if payload['trigger_market_regime']:
        payload['trigger_market_regime'] = RegimeInfo(**payload['trigger_market_regime'])
    data = MarketData(**payload, _data_provider=MarketReader())
    names = ('abs min max sum len round int float str bool list dict tuple set range enumerate zip '
             'sorted reversed any all isinstance type __build_class__').split()
    allowed = {name: getattr(builtins, name) for name in names}
    logs = []
    def log(*args):
        logs.append(' '.join(str(x) for x in args))
    allowed['print'] = log
    namespace = {'__name__':'__strategy__', '__builtins__': allowed, 'MarketData': MarketData,
                 'Decision': Decision, 'ActionType': ActionType, 'log': log,
                 'math': SimpleNamespace(**{n: getattr(math, n) for n in
                     ('sqrt','log','log10','exp','pow','floor','ceil','fabs')}),
                 'time': SimpleNamespace(time=lambda: msg['timestamp_ms'] / 1000)}
    exec(compile(msg['code'], '<classic-program>', 'exec'), namespace)
    cls = next(obj for obj in namespace.values() if isinstance(obj, type) and hasattr(obj, 'should_trade'))
    strategy = cls()
    if hasattr(strategy, 'init'):
        strategy.init({})
    decision = strategy.should_trade(data)
    if not isinstance(decision, Decision):
        raise ValueError('CLASSIC_DECISION_REQUIRED')
    send({'decision': decision.to_dict(), 'logs': logs})


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        send({'error': type(exc).__name__ + ': ' + str(exc)[:1000]})
