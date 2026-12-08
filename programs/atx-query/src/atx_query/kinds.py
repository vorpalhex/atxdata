"""Versioned index-only kind projection; never normalize archived source roles."""
import hashlib
import json
import re
from collections import Counter

KIND_PROJECTION_VERSION = 1


def canonical_kind(native):
    """Lowercase roles, replacing ASCII space runs with a hyphen; keep _ and -."""
    if not isinstance(native, str) or not native or native != native.strip():
        raise ValueError('Source kind must be a nonempty string without surrounding whitespace')
    value = re.sub(' +', '-', native.lower())
    if re.fullmatch(r'[a-z][a-z0-9_-]{0,63}', value) is None:
        raise ValueError(f'Source kind has no canonical public filter: {native!r}')
    return value


def inspect_kind_projection(corpus):
    """Hash and inventory the same exact bytes before any index writes."""
    checksum = hashlib.sha256()
    native_counts, filter_counts = Counter(), Counter()
    mapping = {}
    with corpus.open('rb') as stream:
        for line in stream:
            checksum.update(line)
            native = json.loads(line)['kind']
            projected = canonical_kind(native)
            mapping[native] = projected
            native_counts[native] += 1
            filter_counts[projected] += 1
    return checksum.hexdigest(), {
        'version': KIND_PROJECTION_VERSION,
        'native_to_filter': dict(sorted(mapping.items())),
        'native_chunk_counts': dict(sorted(native_counts.items())),
        'filter_chunk_counts': dict(sorted(filter_counts.items())),
    }
