"""Invoke one restricted strategy decision in a disposable, unprivileged child."""
import ast
import dataclasses
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

from .program_models import Decision
from .validator import validate_strategy_code
from services.research_budget import check_budget
from services.research_python_contract import deployment_enabled

LIMIT = 2 * 1024 * 1024
LAUNCHER = Path(__file__).with_name('decision_child.py').resolve()
READS = frozenset(('get_current_prices', 'get_price_change', 'get_klines', 'get_indicator',
                  'get_flow', 'get_regime', 'get_market_data', 'get_factor', 'get_factor_ranking'))


def validate_program(code):
    if len(code.encode()) > 30000 or not validate_strategy_code(code).is_valid:
        raise ValueError('CLASSIC_PROGRAM_INVALID')
    for node in ast.walk(ast.parse(code)):
        if (isinstance(node, (ast.Import, ast.ImportFrom))
                or isinstance(node, ast.Attribute) and (node.attr.startswith('_') or node.attr in
                    {'format', 'format_map', 'mro', 'gi_frame', 'ag_frame', 'cr_frame', 'tb_frame'})
                or isinstance(node, ast.Name) and node.id.startswith('__')):
            raise ValueError('CLASSIC_PROGRAM_POLICY_REJECTED')


def runner_identity():
    if os.name != 'posix' or not deployment_enabled('RESEARCH_PYTHON_ENABLED'):
        raise ValueError('PYTHON_RUNNER_DISABLED')
    uid = int(os.getenv('RESEARCH_PYTHON_UID') or 0)
    gid = int(os.getenv('RESEARCH_PYTHON_GID') or 0)
    if uid <= 0 or gid <= 0 or uid == os.getuid():
        raise ValueError('PYTHON_UID_CONFIGURATION_INVALID')
    return uid, gid


def _send(proc, value):
    raw = json.dumps(value, allow_nan=False, separators=(',', ':')).encode()
    if len(raw) >= LIMIT - 1:
        raise ValueError('CLASSIC_MESSAGE_TOO_LARGE')
    proc.stdin.write(raw + b'\n')
    proc.stdin.flush()


class DecisionExecutor:
    def __init__(self, provider):
        self.provider = provider
        self.identity = runner_identity()

    def execute(self, code, data, params):
        market = {}
        for field in dataclasses.fields(data):
            if field.name.startswith('_'):
                continue
            value = getattr(data, field.name)
            if field.name == 'positions':
                value = {k: dataclasses.asdict(v) for k, v in value.items()}
            elif field.name == 'recent_trades':
                value = [dataclasses.asdict(v) for v in value]
            elif dataclasses.is_dataclass(value):
                value = dataclasses.asdict(value)
            market[field.name] = value
        uid, gid = self.identity
        memory = int(os.getenv('RESEARCH_PYTHON_MEMORY_MB', '2048')) * 1024 * 1024
        with tempfile.TemporaryDirectory() as cwd:
            proc = subprocess.Popen([sys.executable, '-I', '-B', str(LAUNCHER), str(memory)],
                env={'LANG':'C.UTF-8'}, cwd=cwd, user=uid, group=gid, extra_groups=[], umask=0o077,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                start_new_session=True)
            try:
                _send(proc, {'market': market, 'code': code, 'timestamp_ms': self.provider.current_time_ms})
                return self._read(proc)
            except (BrokenPipeError, OSError) as exc:
                raise ValueError('CLASSIC_PROGRAM_PROCESS_FAILED') from exc
            finally:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
                proc.stdin.close()
                proc.stdout.close()

    def _read(self, proc):
        end = time.monotonic() + 5
        buf = bytearray()
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ)
            while time.monotonic() < end:
                check_budget()
                if not selector.select(min(.1, max(0, end-time.monotonic()))):
                    continue
                chunk = os.read(proc.stdout.fileno(), 65536)
                if not chunk or len(buf) + len(chunk) >= LIMIT:
                    raise ValueError('CLASSIC_PROGRAM_RESPONSE_INVALID')
                buf.extend(chunk)
                if not buf.endswith(b'\n'):
                    continue
                msg = json.loads(buf)
                buf.clear()
                if 'method' in msg:
                    method = msg['method']
                    if method not in READS:
                        raise ValueError('CLASSIC_MARKET_READ_UNSUPPORTED')
                    value = self.provider.query(method, msg['args'])
                    _send(proc, {'value':value})
                    continue
                if 'error' in msg:
                    return SimpleNamespace(success=False, decision=None, error=msg['error'], logs=[])
                return SimpleNamespace(success=True, decision=Decision(**msg['decision']), error=None, logs=msg['logs'])
        raise ValueError('CLASSIC_PROGRAM_DECISION_TIMEOUT')
