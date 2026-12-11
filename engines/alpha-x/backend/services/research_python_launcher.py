"""Fixed standalone launcher. This file runs only in the disposable child PID."""
import hashlib
import json
import os
from pathlib import Path
import sys
import math


def json_result(value):
    """Serialize scientific values without dropping fields or inventing zeros.

    Non-finite results have no JSON number representation. Retain their positions
    as null and record exact paths in the execution receipt, outside model data.
    """
    changes = []

    def visit(item, path):
        module = type(item).__module__.split('.')[0]
        if module == 'numpy':
            import numpy as np
            if isinstance(item, np.ndarray):
                item = item.tolist()
            elif isinstance(item, np.generic):
                native = item.item()
                if type(native) is type(item):
                    raise TypeError('Unsupported NumPy result dtype: ' + str(item.dtype))
                item = native
        if isinstance(item, float) and not math.isfinite(item):
            changes.append({'path': path, 'value': repr(item), 'reason': 'NON_FINITE_TO_NULL'})
            return None
        if item is None or isinstance(item, (str, bool, int, float)):
            return item
        if isinstance(item, dict):
            if any(not isinstance(key, str) for key in item):
                raise TypeError('Python result object keys must be strings')
            return {key: visit(child, path + [key]) for key, child in item.items()}
        if isinstance(item, (list, tuple)):
            return [visit(child, path + [index]) for index, child in enumerate(item)]
        raise TypeError('Unsupported Python result type: ' + type(item).__name__)

    return visit(value, []), changes


def main():
    import resource
    # Linux terminates the child if the supervising app process disappears.
    # AST policy never exposes ctypes to generated research code.
    import ctypes
    parent_pid = os.getppid()
    if sys.platform.startswith('linux'):
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(1, 9, 0, 0, 0) != 0 or os.getppid() != parent_pid:
            raise RuntimeError('PYTHON_PARENT_GONE')
    manifest_path = Path(sys.argv[1])
    manifest = json.loads(manifest_path.read_text())
    limits = manifest['limits']
    resource.setrlimit(resource.RLIMIT_CPU, (limits['cpu_seconds'], limits['cpu_seconds'] + 1))
    resource.setrlimit(resource.RLIMIT_AS, (limits['memory_bytes'], limits['memory_bytes']))
    resource.setrlimit(resource.RLIMIT_FSIZE, (limits['artifact_bytes'], limits['artifact_bytes']))
    resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    root = manifest_path.parent
    code = (root / 'research.py').read_bytes()
    dataset = (root / 'dataset.json').read_bytes()
    if hashlib.sha256(code).hexdigest() != manifest['code_hash'] or hashlib.sha256(dataset).hexdigest() != manifest['dataset_hash']:
        raise ValueError('PYTHON_INPUT_HASH_MISMATCH')
    runtime_dataset = json.loads(dataset)
    runtime_dataset.update(data_hash=manifest['dataset_hash'], dataset_id=manifest.get('dataset_id'))
    if runtime_dataset.get('schema_version') == 'research_period_dataset_v2':
        for group in runtime_dataset['periods'].values():
            records = group['bars']
            if isinstance(records, dict):
                group['bars'] = [dict(zip(records['columns'], row)) for row in records['data']]
        runtime_dataset['bars'] = runtime_dataset['periods'][runtime_dataset['bars_period']]['bars']
    context = {'__name__': '__research__', 'dataset': runtime_dataset,
        'experiment_id': manifest['experiment_id'], 'result': None}
    # Deliberately in the child interpreter, never in the API/Worker process.
    exec(compile(code, '<research>', 'exec'), context)
    result, normalization = json_result(context.get('result'))
    raw = json.dumps(result, allow_nan=False, ensure_ascii=False).encode()
    if len(raw) > limits['result_bytes']:
        raise ValueError('PYTHON_ARTIFACT_TOO_LARGE')
    target = root / 'result.json'
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(raw)
    receipt = json.dumps({'experiment_id': manifest['experiment_id'],
        'pid': os.getpid(), 'uid': os.getuid(), 'gid': os.getgid(),
        'result_sha256': hashlib.sha256(raw).hexdigest(), 'code_hash': manifest['code_hash'],
        'dataset_hash': manifest['dataset_hash'], 'result_normalization': normalization}).encode()
    fd = os.open(root / 'done.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(receipt)


if __name__ == '__main__':
    main()
