"""Canonical digest used by OpenMausBot Quant adaptive evidence records."""
import hashlib
import json


def canonical_json(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical_json(value).encode()).hexdigest()
