"""Registered county-documents captures, including approved unvalidated PDFs."""
import json
from pathlib import Path

from .native_archive import require, verified_bytes
from .sources import SourceRecord, _date, _snapshot

SCHEMA = {'versions': ('source', 'url', 'sha', 'bytes', 'path', 'mime', 'validation'),
          'observations': ('id', 'snapshot', 'source', 'url', 'evidence'),
          'attempts': ('id', 'run', 'url', 'kind', 'status', 'sha', 'bytes', 'error'),
          'representations': ('attempt', 'decoded_hash', 'decoded_bytes', 'decoded_path'),
          'artifact_checkpoints': ('path', 'sha', 'bytes', 'status'),
          'runs': ('id', 'source', 'status'), 'snapshots': ('id', 'source', 'run')}


def _observations(cx, source, url):
    result = []
    for row in cx.execute('SELECT * FROM observations WHERE source=? AND url=? ORDER BY rowid', (source, url)):
        evidence = json.loads(row['evidence'])
        require(evidence.get('source') == source and evidence.get('url') == url, 'Observation evidence identity mismatch')
        snapshot = cx.execute('SELECT s.source, r.source AS run_source, r.status FROM snapshots s JOIN runs r ON r.id=s.run WHERE s.id=?', (row['snapshot'],)).fetchone()
        require(snapshot is not None and snapshot['source'] == source and snapshot['run_source'] == source and snapshot['status'] == 'complete', 'Observation snapshot/source incomplete')
        result.append((dict(row), evidence))
    require(bool(result), 'No corresponding observed document identity')
    return result


def _registered_pdf(cx, database, name, digest, size):
    require(Path(name).suffix.lower() in ('.candidate', '.pdf'), 'Not a registered PDF artifact')
    checkpoint = cx.execute('SELECT * FROM artifact_checkpoints WHERE path=?', (name,)).fetchone()
    require(checkpoint is not None and (checkpoint['sha'], checkpoint['bytes'], checkpoint['status']) == (digest, size, 'promoted'), 'PDF checkpoint incomplete/mismatched')
    path, raw = verified_bytes(database.parent, name, digest, size)
    require(raw.startswith(b'%PDF-'), 'Captured PDF bytes required')
    return path


def _validation_identity(validation, capture, observations):
    require(validation.get('documentSha256') == capture['decoded_hash'], 'Validation hash mismatch')
    selected = validation.get('selection', {})
    identity = (selected.get('source'), selected.get('url'), selected.get('date'), selected.get('role'))
    observed = [(o['source'], o['url'], e.get('date'), e.get('role')) for o, e in observations]
    require(identity in observed, 'Validation/observation identity mismatch')
    require(validation.get('producing', {}).get('attempt') == capture['id'], 'Validation producing attempt mismatch')


def _preferred_artifact(cx, database, capture):
    version = cx.execute('SELECT * FROM versions WHERE source=? AND url=? AND sha=?', (capture['source'], capture['url'], capture['decoded_hash'])).fetchone()
    if version is not None:
        path = _registered_pdf(cx, database, version['path'], capture['decoded_hash'], version['bytes'])
        return path, version['bytes'], json.loads(version['validation'])
    path = _registered_pdf(cx, database, capture['decoded_path'], capture['decoded_hash'], capture['decoded_bytes'])
    return path, capture['decoded_bytes'], None


def _observed_dates(observations):
    return tuple(sorted({_date(e['date']) for _, e in observations if e.get('date')}))


def _county_record(cx, database, capture):
    source = capture['source']
    require(capture['run_status'] == 'complete' and capture['status'] == 200 and capture['error'] is None, 'Incomplete HTTP PDF capture')
    require((capture['sha'], capture['bytes']) == (capture['decoded_hash'], capture['decoded_bytes']), 'HTTP representation hash/size mismatch')
    path, size, validation = _preferred_artifact(cx, database, capture)
    digest = capture['decoded_hash']
    observations = _observations(cx, source, capture['url'])
    if validation is not None:
        _validation_identity(validation, capture, observations)
    observation, evidence = max(observations, key=lambda pair: bool(pair[1].get('date')))
    dates = _observed_dates(observations)
    kind = evidence.get('role') or 'document'
    meta = {'source': source, 'observation_id': observation['id'], 'snapshot': observation['snapshot'],
            'observations': [dict(o, evidence=e) for o, e in observations],
            'attempt_id': capture['id'], 'validation': validation,
            'validation_state': 'published-validation-record' if validation is not None else 'byte-verified-unvalidated',
            'original_document_id': 'sha256:' + digest, 'original_sha256': digest,
            'original_path': str(path), 'original_bytes': size}
    return SourceRecord(f"county-documents:{source}:{capture['url']}:{digest}",
                        evidence.get('label') or kind, capture['url'], kind, dates,
                        path=path, expected_sha256=digest, metadata=meta)


def read_county_documents(database):
    database = Path(database).absolute()
    with _snapshot(database, SCHEMA) as cx:
        captures = cx.execute('''SELECT a.*, r.decoded_hash,r.decoded_bytes,r.decoded_path,run.source,run.status AS run_status
            FROM attempts a JOIN representations r ON r.attempt=a.id
            JOIN runs run ON run.id=a.run WHERE a.kind='pdf' ORDER BY a.rowid''').fetchall()
        identities = {(r['source'], r['url'], r['decoded_hash']) for r in captures}
        versions = {(r['source'], r['url'], r['sha']) for r in cx.execute('SELECT * FROM versions')}
        require(versions <= identities, 'Published PDF version missing corresponding HTTP capture')
        seen = set()
        for capture in captures:
            identity = (capture['source'], capture['url'], capture['decoded_hash'])
            if identity not in seen:
                seen.add(identity)
                yield _county_record(cx, database, capture)
