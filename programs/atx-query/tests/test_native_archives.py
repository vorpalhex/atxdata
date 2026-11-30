"""Public native-schema fixtures: no workstation archives or network required."""
import hashlib
import json
import sqlite3
from pathlib import Path

import pytest

from atx_query import sources

ORIGIN = 'https://datahub.austintexas.gov'


def packed(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def socrata(tmp_path, asset='8c6z-qnmj', field='chk_eft_iss_dt'):
    root = tmp_path / asset
    transport = root / 'transport'
    transport.mkdir(parents=True)
    data = sqlite3.connect(root / 'data.sqlite')
    data.executescript('''CREATE TABLE snapshots(id TEXT,selection TEXT,status TEXT,source_count TEXT,revision TEXT);
    CREATE TABLE pages(snapshot TEXT,offset INTEGER,count INTEGER,label TEXT,sha256 TEXT);
    CREATE TABLE source_rows(snapshot TEXT,ordinal INTEGER,page_offset INTEGER,source_id TEXT,source_json TEXT,value_json TEXT);''')
    cx = sqlite3.connect(transport / 'state.sqlite')
    cx.executescript('''CREATE TABLE acquisition_options(run TEXT,options TEXT);
    CREATE TABLE runs(id TEXT,source TEXT,command TEXT,status TEXT);
    CREATE TABLE observations(run TEXT,label TEXT,url TEXT,sha256 TEXT,bytes INTEGER,path TEXT,status TEXT,kind TEXT);
    CREATE TABLE attempts(id TEXT,run TEXT,label TEXT,url TEXT,status INTEGER,bytes INTEGER,error TEXT);''')
    selection = {'asset': asset, 'maxRows': 100, 'pageSize': 10}
    schema = {'id': asset, 'name': 'Native', 'viewType': 'tabular', 'columns': [{'fieldName': 'amount', 'dataTypeName': 'number'}], 'rowsUpdatedAt': '123'}
    revision = sha(packed({'id': asset, 'columns': schema['columns'], 'rowsUpdatedAt': '123', 'viewLastModified': None, 'publicationDate': None}).encode())
    row = {':id': 'row-00~opaque.1', 'amount': '000123.4500', field: '2025-09-25T00:00:00.000', 'today': '2026-11-23T00:00:00.000'}
    raw_row = packed(row)

    def capture(label, url, value):
        raw = packed(value).encode()
        path = label.replace(':', '-') + '.body'
        (transport / path).write_bytes(raw)
        cx.execute('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?)', ('snapshot', label, url, sha(raw), len(raw), path, 'ready', 'text'))
        cx.execute('INSERT INTO attempts VALUES(?,?,?,?,?,?,?)', (path, 'snapshot', label, url, 200, len(raw), None))
        return sha(raw)

    from urllib.parse import urlencode
    base = ORIGIN + '/resource/' + asset + '.json'
    query = lambda values: base + '?' + urlencode(values, safe='*')
    capture('catalog', ORIGIN + '/api/catalog/v1?' + urlencode({'domains': 'datahub.austintexas.gov', 'limit': 1, 'offset': 0, 'only': 'datasets', 'ids': asset}), {'results': [{'resource': {'id': asset, 'name': 'Native', 'type': 'dataset'}, 'link': ORIGIN + '/d/' + asset}], 'resultSetSize': 1})
    for end in ['start', 'end']:
        capture('schema-' + end, ORIGIN + '/api/views/' + asset + '.json', schema)
        capture('count-' + end, query({'$select': 'count(*)'}), [{'count': '1'}])
    body_sha = capture('page:0', query({'$select': '*, :id', '$order': ':id', '$offset': 0, '$limit': 1}), [row])
    capture('page:end', query({'$select': '*, :id', '$order': ':id', '$offset': 1, '$limit': 1}), [])
    cx.execute('INSERT INTO acquisition_options VALUES(?,?)', ('snapshot', packed({'selection': selection, 'format': 'socrata-v3-catalog-decision', 'representation': 'fetch-decoded-body'})))
    cx.execute('INSERT INTO runs VALUES(?,?,?,?)', ('snapshot', 'socrata:austin', 'collect', 'succeeded'))
    data.execute('INSERT INTO snapshots VALUES(?,?,?,?,?)', ('snapshot', packed(selection), 'complete', '1', revision))
    data.execute('INSERT INTO pages VALUES(?,?,?,?,?)', ('snapshot', 0, 1, 'page:0', body_sha))
    data.execute('INSERT INTO source_rows VALUES(?,?,?,?,?,?)', ('snapshot', 0, 0, row[':id'], raw_row, raw_row))
    cx.commit(); cx.close(); data.commit(); data.close()
    return root, row, body_sha


def test_native_spending_row_is_searchable_metadata_with_original_page(tmp_path):
    root, row, body_sha = socrata(tmp_path)
    records = list(sources.read_socrata_archive(root))
    assert len(records) == 1
    record = records[0]
    assert record.text == '\n'.join(f'{key}: {value}' for key, value in row.items())
    assert record.meeting_dates == (20250925,)
    assert record.metadata['source_row_id'] == 'row-00~opaque.1'
    assert record.metadata['asset'] == '8c6z-qnmj'
    assert record.metadata['snapshot'] == 'snapshot'
    assert record.metadata['original_document_id'] == 'sha256:' + body_sha
    assert Path(record.metadata['original_path']).read_bytes() == (root / 'transport/page-0.body').read_bytes()
    assert record.path is None  # Derived rows must never masquerade as originals.


@pytest.mark.parametrize('mutation', [
    "UPDATE source_rows SET value_json='{}'",
    "UPDATE source_rows SET source_json='{}'",
    "UPDATE source_rows SET source_id='normalized-id'",
    "UPDATE source_rows SET ordinal=1",
    "UPDATE source_rows SET page_offset=10",
    "UPDATE snapshots SET status='partial'",
    "UPDATE snapshots SET source_count='2'",
    "UPDATE pages SET count=2",
    "UPDATE pages SET sha256='wrong'",
    "UPDATE snapshots SET revision='wrong'",
])
def test_socrata_refuses_unverified_derivations(tmp_path, mutation):
    root, _, _ = socrata(tmp_path)
    with sqlite3.connect(root / 'data.sqlite') as cx:
        cx.execute(mutation)
    with pytest.raises(ValueError):
        list(sources.read_socrata_archive(root))


@pytest.mark.parametrize('mutation', [
    "UPDATE observations SET url='https://other.invalid/page' WHERE label='page:0'",
    "UPDATE observations SET bytes=0 WHERE label='page:0'",
    "UPDATE observations SET status='pending' WHERE label='page:0'",
    "UPDATE acquisition_options SET options='{}'",
    "UPDATE runs SET source='socrata:other'",
    "DELETE FROM observations WHERE label='count-end'",
    "UPDATE attempts SET status=500 WHERE label='page:0'",
])
def test_socrata_refuses_broken_transport_binding(tmp_path, mutation):
    root, _, _ = socrata(tmp_path)
    with sqlite3.connect(root / 'transport/state.sqlite') as cx:
        cx.execute(mutation)
    with pytest.raises(ValueError):
        list(sources.read_socrata_archive(root))


def test_socrata_refuses_unindexed_capture_pages(tmp_path):
    root, _, _ = socrata(tmp_path)
    with sqlite3.connect(root / 'transport/state.sqlite') as cx:
        cx.execute("INSERT INTO observations SELECT run,'page:999',url,sha256,bytes,path,status,kind FROM observations WHERE label='page:0'")
    with pytest.raises(ValueError, match='inventory'):
        list(sources.read_socrata_archive(root))


def test_socrata_refuses_missing_snapshot_for_successful_collection(tmp_path):
    root, _, _ = socrata(tmp_path)
    with sqlite3.connect(root / 'transport/state.sqlite') as cx:
        cx.execute("INSERT INTO runs VALUES('lost-selection','socrata:austin','collect','succeeded')")
    with pytest.raises(ValueError, match='inventory'):
        list(sources.read_socrata_archive(root))


def test_socrata_refuses_corrupt_body(tmp_path):
    root, _, _ = socrata(tmp_path)
    (root / 'transport/page-0.body').write_bytes(b'[]')
    with pytest.raises(ValueError):
        list(sources.read_socrata_archive(root))


@pytest.mark.parametrize('asset,field,expected', [
    ('3ebq-e9iz', 'award_date', (20250925,)),
    ('3c89-i35a', 'meeting_date', (20250925,)),
    ('84ih-p28j', 'brd_awd_dt', ()),
])
def test_source_date_semantics_never_use_build_or_fabricate_contract_award_date(tmp_path, asset, field, expected):
    root, row, _ = socrata(tmp_path, asset, field)
    record, = sources.read_socrata_archive(root)
    assert record.meeting_dates == expected
    assert record.metadata['source_fields'] == row


def county_archive(tmp_path, published=False, date: str | None = '2024-08-29'):
    import pymupdf
    root = tmp_path / 'county'
    root.mkdir()
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), 'Gathered council minutes budget testimony')
    raw = doc.tobytes(); doc.close()
    digest = sha(raw)
    name = digest + '.candidate'
    (root / name).write_bytes(raw)
    (root / (digest + '.wire')).write_bytes(raw)
    (root / 'analyst-report.md').write_text('Not an original')
    url = 'https://services.austintexas.gov/edims/document.cfm?id=00437631'
    evidence = {'source': 'austin-council-archives', 'url': url, 'date': date, 'role': 'minutes', 'label': 'Minutes'}
    cx = sqlite3.connect(root / 'documents.sqlite')
    cx.executescript('''CREATE TABLE runs(id TEXT,source TEXT,status TEXT);
    CREATE TABLE snapshots(id TEXT,source TEXT,run TEXT);
    CREATE TABLE observations(id TEXT,snapshot TEXT,source TEXT,url TEXT,evidence TEXT,status TEXT);
    CREATE TABLE attempts(id TEXT,run TEXT,url TEXT,kind TEXT,status INTEGER,bytes INTEGER,sha TEXT,error TEXT);
    CREATE TABLE representations(attempt TEXT,decoded_bytes INTEGER,decoded_hash TEXT,decoded_path TEXT);
    CREATE TABLE artifact_checkpoints(path TEXT,sha TEXT,bytes INTEGER,status TEXT);
    CREATE TABLE versions(source TEXT,url TEXT,sha TEXT,bytes INTEGER,path TEXT,mime TEXT,validation TEXT);''')
    cx.execute('INSERT INTO runs VALUES(?,?,?)', ('run', 'austin-council-archives', 'complete'))
    cx.execute('INSERT INTO snapshots VALUES(?,?,?)', ('snapshot', 'austin-council-archives', 'run'))
    cx.execute('INSERT INTO observations VALUES(?,?,?,?,?,?)', ('observation', 'snapshot', 'austin-council-archives', url, packed(evidence), 'pending'))
    cx.execute('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)', ('attempt', 'run', url, 'pdf', 200, len(raw), digest, None))
    cx.execute('INSERT INTO representations VALUES(?,?,?,?)', ('attempt', len(raw), digest, name))
    cx.execute('INSERT INTO artifact_checkpoints VALUES(?,?,?,?)', (name, digest, len(raw), 'promoted'))
    if published:
        name = digest + '.pdf'
        (root / name).write_bytes(raw)
        validation = {'selection': evidence, 'documentSha256': digest, 'quality': 'text-identity-only', 'producing': {'attempt': 'attempt'}}
        cx.execute('INSERT INTO versions VALUES(?,?,?,?,?,?,?)', ('austin-council-archives', url, digest, len(raw), name, 'application/pdf', packed(validation)))
        cx.execute('INSERT INTO artifact_checkpoints VALUES(?,?,?,?)', (name, digest, len(raw), 'promoted'))
    cx.commit(); cx.close()
    return root / 'documents.sqlite', digest, url


def test_byte_verified_unvalidated_minutes_are_included_without_inventing_semantic_pass(tmp_path):
    database, digest, url = county_archive(tmp_path)
    record, = sources.read_county_documents(database)
    assert record.source_url == url
    assert record.kind == 'minutes'
    assert record.meeting_dates == (20240829,)
    assert record.expected_sha256 == digest
    assert record.path is not None
    assert record.path.suffix == '.candidate'
    assert record.metadata['validation_state'] == 'byte-verified-unvalidated'
    assert record.metadata['observation_id'] == 'observation'
    from atx_query.extraction import extract_pages
    assert 'budget testimony' in extract_pages(record.path)[0][1]


def test_county_prefers_published_version_not_candidate_or_wire_duplicate(tmp_path):
    database, digest, _ = county_archive(tmp_path, published=True)
    record, = sources.read_county_documents(database)
    assert record.path is not None
    assert record.path.name == digest + '.pdf'
    assert record.metadata['validation_state'] == 'published-validation-record'
    assert record.metadata['validation']['quality'] == 'text-identity-only'


def test_published_pdf_remains_usable_without_redundant_candidate_copy(tmp_path):
    database, digest, _ = county_archive(tmp_path, published=True)
    (database.parent / (digest + '.candidate')).unlink()
    record, = sources.read_county_documents(database)
    assert record.path is not None and record.path.suffix == '.pdf'


def test_county_missing_observed_date_stays_missing(tmp_path):
    database, _, _ = county_archive(tmp_path, date=None)
    record, = sources.read_county_documents(database)
    assert record.meeting_dates == ()


@pytest.mark.parametrize('mutation', [
    "UPDATE attempts SET status=500",
    "UPDATE attempts SET bytes=0",
    "UPDATE attempts SET sha='wrong'",
    "UPDATE attempts SET error='interrupted'",
    "UPDATE artifact_checkpoints SET status='writing'",
    "UPDATE artifact_checkpoints SET bytes=0",
    "UPDATE runs SET status='running'",
    "UPDATE snapshots SET source='other'",
    "UPDATE observations SET evidence='{}'",
    "UPDATE observations SET url='https://other.invalid/'",
    "UPDATE representations SET decoded_path=replace(decoded_path,'.candidate','.wire')",
])
def test_county_refuses_incomplete_or_unbound_captures(tmp_path, mutation):
    database, _, _ = county_archive(tmp_path)
    with sqlite3.connect(database) as cx:
        cx.execute(mutation)
    with pytest.raises(ValueError):
        list(sources.read_county_documents(database))


def test_county_refuses_tampered_published_validation_identity(tmp_path):
    database, _, _ = county_archive(tmp_path, published=True)
    with sqlite3.connect(database) as cx:
        validation = json.loads(cx.execute('SELECT validation FROM versions').fetchone()[0])
        validation['selection']['date'] = '2025-01-01'
        cx.execute('UPDATE versions SET validation=?', (packed(validation),))
    with pytest.raises(ValueError):
        list(sources.read_county_documents(database))


def test_county_refuses_corrupted_candidate(tmp_path):
    database, digest, _ = county_archive(tmp_path)
    (database.parent / (digest + '.candidate')).write_bytes(b'%PDF-broken')
    with pytest.raises(ValueError):
        list(sources.read_county_documents(database))


def test_cli_collects_both_native_source_families(tmp_path):
    from atx_query.ingest import collect, parser
    root, _, _ = socrata(tmp_path)
    database, _, _ = county_archive(tmp_path)
    args = parser().parse_args(['prepare', '--work-dir', str(tmp_path / 'work'),
                               '--socrata-archive', str(root), '--county-documents-db', str(database)])
    assert {r.kind for r in collect(args)} == {'spending', 'minutes'}


def test_prepare_maps_synthetic_rows_to_exact_original_captures(tmp_path):
    from test_corpus import tokenizer

    from atx_query.corpus import prepare
    root, _, digest = socrata(tmp_path)
    records = list(sources.read_socrata_archive(root))
    manifest = prepare(records, tmp_path / 'work', tokenizer())
    mapping = json.loads((tmp_path / 'work/derived-originals.jsonl').read_text())
    corpus = [json.loads(line) for line in (tmp_path / 'work/corpus.jsonl').read_text().splitlines()]
    assert mapping['derived_document_id'].startswith('metadata:')
    assert mapping['derived_document_id'] == corpus[0]['document_id']
    assert mapping['original_document_id'] == 'sha256:' + digest
    assert manifest['original_captures'][0]['document_id'] == 'sha256:' + digest
    assert manifest['original_captures'][0]['path'] == str(root / 'transport/page-0.body')
    assert manifest['derived_originals']['count'] == 1
    assert '000123.4500' in ''.join(row['body'] for row in corpus)


def test_prepare_rechecks_capture_after_discovery(tmp_path):
    from test_corpus import tokenizer

    from atx_query.corpus import prepare
    root, _, _ = socrata(tmp_path)
    records = list(sources.read_socrata_archive(root))
    (root / 'transport/page-0.body').write_bytes(b'[]')
    with pytest.raises(ValueError):
        prepare(records, tmp_path / 'work', tokenizer())


def test_county_does_not_silently_lose_published_versions_without_capture_receipt(tmp_path):
    database, _, _ = county_archive(tmp_path, published=True)
    with sqlite3.connect(database) as cx:
        cx.execute('DELETE FROM representations')
    with pytest.raises(ValueError):
        list(sources.read_county_documents(database))


def test_derived_original_overlap_is_rejected_before_runtime_writes(tmp_path):
    from test_corpus import tokenizer

    from atx_query.corpus import prepare
    root, _, _ = socrata(tmp_path)
    records = list(sources.read_socrata_archive(root))
    with pytest.raises(ValueError):
        prepare(records, root / 'transport', tokenizer())
    assert not (root / 'transport/extracted').exists()


def test_socrata_reads_committed_wal_without_checkpoint_or_source_writes(tmp_path):
    root, _, _ = socrata(tmp_path)
    database = root / 'data.sqlite'
    writer = sqlite3.connect(database)
    try:
        writer.execute('PRAGMA journal_mode=WAL')
        writer.execute("UPDATE snapshots SET status='partial'")
        writer.commit()
        wal = Path(str(database) + '-wal')
        before = (sha(database.read_bytes()), sha(wal.read_bytes()))
        with pytest.raises(ValueError, match='Partial snapshot'):
            list(sources.read_socrata_archive(root))
        assert (sha(database.read_bytes()), sha(wal.read_bytes())) == before
    finally:
        writer.close()


def test_lossless_source_numeric_tokens_retain_decimal_scale_and_opaque_id(tmp_path):
    root, row, _ = socrata(tmp_path)
    raw_row = packed(row).replace('"000123.4500"', '12345678901234567890.4500')
    row['amount'] = '12345678901234567890.4500'
    body = ('[\n ' + raw_row + '\n]').encode()
    (root / 'transport/page-0.body').write_bytes(body)
    with sqlite3.connect(root / 'data.sqlite') as cx:
        cx.execute('UPDATE pages SET sha256=?', (sha(body),))
        cx.execute('UPDATE source_rows SET source_json=?,value_json=?', (raw_row, packed(row)))
    with sqlite3.connect(root / 'transport/state.sqlite') as cx:
        cx.execute("UPDATE observations SET sha256=?,bytes=? WHERE label='page:0'", (sha(body), len(body)))
        cx.execute("UPDATE attempts SET bytes=? WHERE label='page:0'", (len(body),))
    record, = sources.read_socrata_archive(root)
    assert record.text is not None
    assert 'amount: 12345678901234567890.4500' in record.text
    assert record.metadata['source_row_id'] == 'row-00~opaque.1'
