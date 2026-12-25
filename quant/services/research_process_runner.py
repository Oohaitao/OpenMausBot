"""Bounded in-app subprocess supervisor; no HTTP runner and no shell commands."""
import importlib.metadata
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
import time
from functools import lru_cache
from .research_artifacts import ArtifactStore, sha, encoded, MAX_ARTIFACT
from .research_python_policy import check_code
from .research_python_contract import PythonResult, deployment_enabled

LAUNCHER = Path(__file__).with_name('research_python_launcher.py').resolve()
LOG_LIMIT = 262144
RESULT_LIMIT = 524288


class PythonResultContractError(ValueError):
    def __init__(self, reason):
        super().__init__('PYTHON_INVALID_RESULT')
        self.diagnostic = {'reason': reason}


def bind_result_identity(result_raw, experiment_id):
    """Bind platform metadata after receipt verification; keep raw artifact unchanged."""
    try:
        reported = json.loads(result_raw)
    except (ValueError, UnicodeError):
        raise PythonResultContractError('RESULT_JSON_INVALID') from None
    if not isinstance(reported, dict):
        raise PythonResultContractError('RESULT_MUST_BE_OBJECT')
    supplied_id = reported.get('experiment_id')
    binding = {'source': 'VERIFIED_PLATFORM_MANIFEST',
        'reported_experiment_id': supplied_id if isinstance(supplied_id, str) else None,
        'reported_id_matches': supplied_id == experiment_id,
        'identity_rebound': supplied_id != experiment_id}
    # An experiment ID is transport metadata, not a research finding. Do not
    # spend model retries generating it; all business fields still use the schema.
    normalized = dict(reported)
    limitations_defaulted = not isinstance(normalized.get('limitations'), list) or not normalized.get('limitations')
    # A missing limitation is a contract defect, but it should not discard
    # otherwise valid observations after the subprocess receipt has been
    # verified.  Preserve the result as bounded research evidence and make the
    # normalization explicit in the persisted result.
    if limitations_defaulted:
        normalized['limitations'] = ['Platform: limitations were omitted by the experiment; treat the result as descriptive training evidence only.']
        binding['limitations_defaulted'] = True
    result = PythonResult.model_validate({**normalized, 'experiment_id': experiment_id})
    return result, binding


@lru_cache(maxsize=4)
def probe_runtime(runtime_hash, time_bucket):
    """Fixed code only; credentials are absent even from this dependency probe."""
    if os.name != 'posix':
        return False
    try:
        probe = subprocess.run([sys.executable, '-I', '-B', '-c',
            'import numpy,pandas,scipy,resource; print("RESEARCH_RUNTIME_OK")'],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=8, shell=False,
            env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'OPENBLAS_NUM_THREADS': '1', 'OMP_NUM_THREADS': '1'})
        return probe.returncode == 0 and probe.stdout.strip() == b'RESEARCH_RUNTIME_OK'
    except (OSError, subprocess.TimeoutExpired):
        return False


def runtime_status(config=None):
    packages = {}
    missing = []
    for package in ('numpy', 'pandas', 'scipy'):
        try:
            packages[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            missing.append(package)
    runtime_hash = sha(encoded({'python': sys.version, 'packages': packages,
        'launcher': sha(LAUNCHER.read_bytes()) if LAUNCHER.is_file() else None}))
    available = os.name == 'posix' and not missing and LAUNCHER.is_file() and probe_runtime(runtime_hash, int(time.time()) // 60)
    writable = False
    try:
        store = ArtifactStore()
        writable = os.access(store.root, os.W_OK | os.X_OK)
    except (OSError, ValueError):
        pass
    available = available and writable
    enabled = deployment_enabled('RESEARCH_PYTHON_ENABLED') and bool(config and config.python_enabled)
    uid = os.getenv('RESEARCH_PYTHON_UID')
    # UID configuration alone is not proof of successful isolation.
    return {'python_runtime_available': available, 'python_sandbox_enabled': enabled and available and bool(uid),
        'python_execution_mode': 'EMBEDDED_SUBPROCESS',
        'mode': 'LOCAL_PYTHON' if uid else 'DSL_ONLY',
        'python_uid_isolation_verified': False, 'network_isolation_verified': False,
        'python_warning': '本地子进程不提供强恶意代码隔离；同 UID 文件和网络访问未隔离。',
        'python_version': sys.version.split()[0], 'packages': packages, 'missing_packages': missing,
        'runtime_hash': runtime_hash, 'dependency_probe_verified': available,
        'artifact_directory_writable': writable, 'max_concurrent': 1,
        'error_code': None if enabled and available and bool(uid) else
            'PYTHON_RUNTIME_UNAVAILABLE' if enabled and not available else 'PYTHON_RUNNER_DISABLED'}


class ResearchProcessRunner:
    def __init__(self, store=None):
        self.store = store or ArtifactStore()

    def run(self, experiment_id, job_id, account_id, code, dataset_manifest, config, *, cancelled=lambda: False, deadline=None, on_started=None):
        status = runtime_status(config)
        if not status['python_sandbox_enabled']:
            raise ValueError(status['error_code'])
        if dataset_manifest['account_id'] != account_id:
            raise ValueError('RESEARCH_SCOPE_INVALID')
        dataset = self.store.read(dataset_manifest['dataset_id'], 'dataset.json')
        if sha(dataset) != dataset_manifest['data_hash']:
            raise ValueError('PYTHON_INPUT_HASH_MISMATCH')
        directory = self.store.directory(experiment_id, create=True)
        self.store.write(experiment_id, 'dataset.json', dataset)
        self.store.write(experiment_id, 'research.py', code.encode())
        check_code(code)
        # A direct runner call without a dispatcher deadline still follows the
        # saved account budget. The old 120-second fallback silently overrode
        # the configured Python timeout and made long experiments fail early.
        fallback_deadline = time.monotonic() + config.max_runtime_seconds
        wall = min(config.python_timeout_seconds,
                   max(0, (deadline or fallback_deadline) - time.monotonic()))
        if wall <= 0:
            raise ValueError('RESEARCH_BUDGET_EXHAUSTED')
        memory = int(os.getenv('RESEARCH_PYTHON_MEMORY_MB', '2048')) * 1024 * 1024
        manifest = {'schema_version': 'embedded_python_experiment_v1', 'experiment_id': experiment_id,
            'research_job_id': job_id, 'account_id': account_id,
            'dataset_id': dataset_manifest['dataset_id'],
            'code_hash': sha(code.encode()), 'dataset_hash': sha(dataset), 'python_runtime_hash': status['runtime_hash'],
            'limits': {'cpu_seconds': max(1, int(wall)), 'memory_bytes': memory,
                'artifact_bytes': MAX_ARTIFACT, 'result_bytes': RESULT_LIMIT, 'wall_seconds': wall}}
        self.store.write(experiment_id, 'manifest.json', manifest)
        import fcntl
        lock_fd = os.open(self.store.root / '.runner.lock', os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
        proc = None
        selector = selectors.DefaultSelector()
        started = time.monotonic()
        logs = {'stdout': bytearray(), 'stderr': bytearray()}
        error = None
        try:
            # Shared filesystem lock enforces the deployment-wide single slot,
            # including multiple backend worker processes using this artifact root.
            while True:
                if cancelled():
                    raise ValueError('RESEARCH_CANCELLED')
                if deadline and time.monotonic() >= deadline:
                    raise ValueError('RESEARCH_BUDGET_EXHAUSTED')
                try:
                    fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    time.sleep(.1)
            env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8',
                'OPENBLAS_NUM_THREADS': '1', 'OMP_NUM_THREADS': '1', 'MKL_NUM_THREADS': '1'}
            uid, gid = os.getenv('RESEARCH_PYTHON_UID'), os.getenv('RESEARCH_PYTHON_GID')
            if not uid or not gid or int(uid) == 0 or int(gid) == 0 or int(uid) == os.getuid():
                raise ValueError('PYTHON_UID_CONFIGURATION_INVALID')
            kwargs = dict(user=int(uid), group=int(gid), extra_groups=[], umask=0o077)
            # Only the configured group can traverse the root. Other jobs
            # remain 0700 and owned by their own configured runner identity.
            os.chown(self.store.root, -1, int(gid))
            os.chmod(self.store.root, 0o710)
            for path in [directory, *directory.iterdir()]:
                os.chown(path, int(uid), int(gid))
            started = time.monotonic()
            proc = subprocess.Popen([sys.executable, '-I', '-B', str(LAUNCHER), 'manifest.json'],
                cwd=directory, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                start_new_session=True, shell=False, **kwargs)
            if on_started:
                on_started({'pid': proc.pid, 'uid_requested': int(uid),
                    'network_isolation_verified': False})
            for stream, name in ((proc.stdout, 'stdout'), (proc.stderr, 'stderr')):
                os.set_blocking(stream.fileno(), False)
                selector.register(stream, selectors.EVENT_READ, name)
            while proc.poll() is None or selector.get_map():
                elapsed = time.monotonic() - started
                if cancelled():
                    error = 'RESEARCH_CANCELLED'
                elif elapsed >= wall or (deadline and time.monotonic() >= deadline):
                    error = 'PYTHON_TIMEOUT'
                try:
                    # Linux RSS is observable independently of RLIMIT_AS.
                    rss = int(Path(f'/proc/{proc.pid}/statm').read_text().split()[1]) * os.sysconf('SC_PAGE_SIZE')
                    if rss > memory:
                        error = 'PYTHON_MEMORY_LIMIT'
                except (OSError, ValueError, IndexError):
                    pass
                total = 0
                for path in directory.iterdir():
                    if path.is_symlink() or not path.is_file():
                        error = 'PYTHON_ARTIFACT_PATH_INVALID'
                        break
                    size = path.stat().st_size
                    # Input is platform-authored, separately bounded and hash
                    # checked before/after execution; never charge it as output.
                    if path.name == 'dataset.json':
                        if size != len(dataset):
                            error = 'PYTHON_INPUT_HASH_MISMATCH'
                            break
                    else:
                        total += size
                if total + sum(len(v) for v in logs.values()) > MAX_ARTIFACT:
                    error = 'PYTHON_ARTIFACT_TOO_LARGE'
                if error:
                    break
                for key, _ in selector.select(.05):
                    chunk = os.read(key.fileobj.fileno(), 16384)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    remaining = LOG_LIMIT - len(logs[key.data])
                    logs[key.data].extend(chunk[:max(0, remaining)])
                    if len(chunk) > remaining:
                        error = 'PYTHON_OUTPUT_LIMIT'
                if error:
                    break
            if not error and proc.returncode != 0:
                error = 'PYTHON_CPU_LIMIT' if proc.returncode == -signal.SIGXCPU else 'PYTHON_PROCESS_FAILED'
        finally:
            if proc:
                # Also clear descendants after the leader has exited.
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    proc.wait(timeout=.5)
                except subprocess.TimeoutExpired:
                    pass
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait(timeout=3)
                for stream in (proc.stdout, proc.stderr):
                    stream.close()
            selector.close()
            os.close(lock_fd)
            for name, data in logs.items():
                self.store.write(experiment_id, name + '.log', bytes(data))
        if error:
            raise ValueError(error)
        try:
            result_raw = self.store.read(experiment_id, 'result.json', RESULT_LIMIT)
            done = json.loads(self.store.read(experiment_id, 'done.json', MAX_ARTIFACT))
        except (OSError, ValueError, UnicodeError):
            raise PythonResultContractError('RESULT_OR_RECEIPT_ARTIFACT_UNREADABLE') from None
        if not isinstance(done, dict):
            raise PythonResultContractError('EXECUTION_RECEIPT_MUST_BE_OBJECT')
        if (done.get('experiment_id') != experiment_id or done.get('result_sha256') != sha(result_raw)
                or done.get('pid') != proc.pid
                or done.get('uid') != (int(uid))
                or done.get('gid') != (int(gid))
                or done.get('code_hash') != manifest['code_hash'] or done.get('dataset_hash') != manifest['dataset_hash']
                or sha(self.store.read(experiment_id, 'research.py', 30000)) != manifest['code_hash']
                or sha(self.store.read(experiment_id, 'dataset.json')) != manifest['dataset_hash']):
            raise PythonResultContractError('EXECUTION_RECEIPT_OR_ARTIFACT_MISMATCH')
        result, identity_binding = bind_result_identity(result_raw, experiment_id)
        if result.training_window is not None and not (
            dataset_manifest['start'] <= result.training_window[0] < result.training_window[1]
            <= dataset_manifest['training_cutoff']
        ):
            raise PythonResultContractError('TRAINING_WINDOW_OUTSIDE_FROZEN_DATASET')
        values=result.model_dump()
        values['code_hash']=manifest['code_hash']
        values['dataset_hash']=manifest['dataset_hash']
        return {'result': values, 'exit_code': proc.returncode,
            'execution_identity': {'pid': done['pid'], 'uid': done['uid'], 'gid': done['gid'],
                'result_identity': identity_binding,
                'result_normalization': done.get('result_normalization', []),
                'python_uid_isolation_verified': bool(uid) and done['uid'] != os.getuid(),
                'network_isolation_verified': False},
            'wall_seconds': time.monotonic() - started, 'manifest': manifest,
            'artifacts': [{'name': p.name, 'sha256': sha(self.store.read(experiment_id, p.name)), 'bytes': p.stat().st_size}
                for p in directory.iterdir() if p.name in ('research.py', 'manifest.json', 'result.json', 'stdout.log', 'stderr.log', 'done.json')]}
