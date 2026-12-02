"""Private, bounded, ID-addressed research artifacts. Paths never come from models."""
import hashlib
import json
import os
from pathlib import Path
from uuid import UUID, uuid4

MAX_ARTIFACT = 10 * 1024 * 1024
# Platform-frozen minute input is separate from generated code/results. A valid
# 180-day window exceeds the output quota without producing any Python output.
MAX_DATASET = int(os.getenv('RESEARCH_DATASET_MAX_MB', '256')) * 1024 * 1024
READABLE = {'research.py', 'manifest.json', 'result.json', 'stdout.log', 'stderr.log', 'dataset.json', 'canonical_minutes.json', 'continuation.json', 'done.json', 'diagnostics.json'}


DATASET_FILES = {'dataset.json', 'canonical_minutes.json', 'continuation.json'}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


class ArtifactStore:
    def __init__(self, root=None):
        self.root = Path(root or os.getenv('RESEARCH_ARTIFACT_ROOT', '/app/data/research-experiments')).absolute()
        if any(p.is_symlink() for p in [self.root, *self.root.parents]):
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)

    def directory(self, identifier, create=False):
        if str(UUID(identifier)) != identifier:
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        path = self.root / identifier
        if path.is_symlink():
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        if create:
            path.mkdir(mode=0o700, exist_ok=False)
        if not path.is_dir() or path.resolve().parent != self.root.resolve():
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        return path

    def write(self, identifier, name, data):
        if name not in READABLE:
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        data = data if isinstance(data, bytes) else encoded(data)
        if len(data) > (MAX_DATASET if name in DATASET_FILES else MAX_ARTIFACT):
            raise ValueError('RESEARCH_DATASET_TOO_LARGE' if name in DATASET_FILES else 'PYTHON_ARTIFACT_TOO_LARGE')
        directory = self.directory(identifier)
        target = directory / name
        if target.is_symlink():
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        temp = directory / ('.' + uuid4().hex)
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
        os.replace(temp, target)
        return {'name': name, 'sha256': sha(data), 'bytes': len(data)}

    def read(self, identifier, name, limit=None):
        if name not in READABLE:
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        limit = limit if limit is not None else MAX_DATASET if name in DATASET_FILES else MAX_ARTIFACT
        path = self.directory(identifier) / name
        fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
        import stat
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                raise ValueError('PYTHON_ARTIFACT_TOO_LARGE')
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError('PYTHON_ARTIFACT_TOO_LARGE')
        return data

    def remove(self, identifier):
        directory = self.directory(identifier)
        entries = list(directory.iterdir())
        if any(p.is_symlink() or not p.is_file() for p in entries):
            raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
        for path in entries:
            path.unlink()
        directory.rmdir()
