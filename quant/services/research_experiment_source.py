"""Verify retained Python research source against the immutable experiment hash."""
from uuid import UUID
from services.research_artifacts import sha


def load_verified_source(row, store):
    """A retained file must match; only missing files may use the DB archive."""
    if str(UUID(row.id))!=row.id:
        raise ValueError('PYTHON_REUSE_ARTIFACT_MISSING')
    directory=store.root/row.id
    path=directory/'research.py'
    if directory.is_symlink() or path.is_symlink():
        raise ValueError('PYTHON_ARTIFACT_PATH_INVALID')
    if path.exists():
        try:
            raw=store.read(row.id,'research.py',30000)
            if sha(raw)!=row.code_sha256:
                raise ValueError('PYTHON_REUSE_CODE_HASH_MISMATCH')
            return raw.decode('utf-8')
        except (OSError,UnicodeError):
            raise ValueError('PYTHON_REUSE_ARTIFACT_MISSING') from None
    archive=(row.artifact_manifest_json or {}).get('source_archive',{})
    code=archive.get('code')
    if not isinstance(code,str):
        raise ValueError('PYTHON_REUSE_ARTIFACT_MISSING')
    raw=code.encode('utf-8')
    if len(raw)>30000 or archive.get('sha256')!=row.code_sha256 or sha(raw)!=row.code_sha256:
        raise ValueError('PYTHON_REUSE_CODE_HASH_MISMATCH')
    return code
