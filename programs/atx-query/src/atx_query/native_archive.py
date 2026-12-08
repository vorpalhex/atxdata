"""Small read-only archive boundary checks shared by native source adapters."""
import hashlib
import json
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def packed(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def _pairs(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), 'Duplicate source JSON keys')
    return value


def lossless(text):
    return json.loads(text, parse_int=str, parse_float=str, object_pairs_hook=_pairs)


def verified_bytes(root, name, sha, size):
    path = Path(root) / name
    require(not Path(name).is_absolute() and '..' not in Path(name).parts, 'Unsafe archive artifact path')
    require(not any(p.is_symlink() for p in (path, *path.parents)), 'Symlink archive artifact')
    require(path.is_file(), f'Missing archive artifact: {path}')
    raw = path.read_bytes()
    require(len(raw) == size and hashlib.sha256(raw).hexdigest() == sha, f'Archive body hash/size mismatch: {path}')
    return path, raw
