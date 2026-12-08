"""Runtime-only original capture inventory and explicit derived-row projection."""
import json
from pathlib import Path

from .corpus import atomic_text, digest, file_hash, validate_source_paths


def _capture(record):
    meta = record.metadata
    path = Path(meta['original_path'])
    sha = meta['original_sha256']
    if meta['original_document_id'] != 'sha256:' + sha:
        raise ValueError('Original capture ID must match exact bytes')
    if any(p.is_symlink() for p in (path, *path.parents)):
        raise ValueError('Symlink original capture')
    if path.stat().st_size != meta['original_bytes'] or file_hash(path) != sha:
        raise ValueError('Original capture changed after discovery')
    return {'document_id': 'sha256:' + sha, 'sha256': sha, 'path': str(path),
            'bytes': meta['original_bytes']}


def write_capture_links(records, work_dir):
    captures, mappings = {}, []
    for record in records:
        meta = record.metadata
        if 'original_document_id' not in meta:
            continue
        identity = (meta['original_document_id'], meta['original_path'])
        if identity not in captures:
            validate_source_paths(work_dir, [meta['original_path']])
            captures[identity] = _capture(record)
        if record.text is not None:
            mappings.append({'derived_document_id': 'metadata:' + digest([record.key, record.text]),
                             'source_key': record.key, 'source_row_id': meta['source_row_id'],
                             'asset': meta['asset'], 'snapshot': meta['snapshot'],
                             'original_document_id': meta['original_document_id']})
    path = work_dir / 'derived-originals.jsonl'
    with atomic_text(path) as stream:
        for mapping in sorted(mappings, key=lambda row: row['derived_document_id']):
            stream.write(json.dumps(mapping, ensure_ascii=False) + '\n')
    return {'original_captures': sorted(captures.values(), key=lambda row: (row['document_id'], row['path'])),
            'derived_originals': {'path': path.name, 'sha256': file_hash(path), 'count': len(mappings)}}
