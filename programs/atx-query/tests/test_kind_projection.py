"""Index-only projection: prepared bytes and native source roles stay authoritative."""
import copy
import json

import numpy as np
import pytest

from atx_query.corpus import file_hash
from atx_query import manticore
from atx_query.kinds import canonical_kind, inspect_kind_projection


NATIVE_KINDS = {
    'Agenda': 'agenda', 'Agenda Packet': 'agenda-packet', 'Minutes': 'minutes',
    'Transcript': 'transcript', 'agenda': 'agenda', 'minutes': 'minutes',
    'matter_attachment': 'matter_attachment', 'meeting': 'meeting',
    'meeting-item': 'meeting-item', 'spending': 'spending', 'contract': 'contract',
    'purchase-order': 'purchase-order', 'vote': 'vote',
}


class MemoryManticore:
    """Network boundary only; retain exactly what the real indexer sends."""
    def __init__(self, _url):
        self.tables = {}
        self.docs = {}

    def __enter__(self): return self
    def __exit__(self, *args): pass
    def count(self, table):
        if table == 'documents':
            table = self.tables[table].split("local='")[1].split("'")[0]
        return len(self.docs.get(table, {}))
    def schema(self, table): return self.tables[table]
    def replace(self, table, row_id, doc):
        self.docs.setdefault(table, {})[row_id] = copy.deepcopy(doc)
    def bulk(self, operations):
        for operation in operations:
            value = operation['replace']
            self.replace(value['index'], value['id'], value['doc'])
    def sql(self, query):
        if query == 'SHOW TABLES':
            return [{'Table': table, 'Type': 'rt'} for table in self.tables]
        if query.startswith('CREATE TABLE'):
            table = query.split()[5 if 'IF NOT EXISTS' in query else 2]
            self.tables[table] = query
        elif query.startswith('ALTER TABLE'):
            self.tables[query.split()[2]] = query
        elif query.startswith('SELECT snapshot,details'):
            row = self.docs.get(manticore.STATE, {}).get(int(query.rsplit('=', 1)[1]))
            return [row] if row else []
        elif query.startswith('SELECT id,knn_dist()'):
            return [{'id': 1, 'distance': 0.0}]
        return []


def prepared_fixture(tmp_path):
    rows = [dict(id=i, title=kind, body='civic source', document_id=f'sha256:{i:064x}',
                 source_url='https://example.org/source', kind=kind, meeting_dates=[],
                 page=1, chunk_index=0, provenance=[{'kind': kind, 'metadata': {'role': kind}}])
            for i, kind in enumerate(NATIVE_KINDS, 1)]
    corpus = tmp_path / 'corpus.jsonl'
    corpus.write_text(''.join(json.dumps(row) + '\n' for row in rows))
    manifest = {'status': 'prepared', 'input_id': 'frozen-source-identity',
                'corpus_sha256': file_hash(corpus), 'counts': {'chunks': len(rows)}}
    (tmp_path / 'manifest.json').write_text(json.dumps(manifest))
    np.save(tmp_path / 'vectors.npy', np.tile(np.array([[1, 0]], dtype='float32'), (len(rows), 1)))
    (tmp_path / 'vectors.json').write_text(json.dumps({
        'input_id': manifest['input_id'], 'vector_sha256': file_hash(tmp_path / 'vectors.npy'),
        'dimensions': 2}))
    return rows


def test_mixed_corpus_indexes_canonical_filters_without_rewriting_native_roles(tmp_path, monkeypatch):
    rows = prepared_fixture(tmp_path)
    before = {name: (tmp_path / name).read_bytes()
              for name in ('corpus.jsonl', 'manifest.json', 'vectors.npy', 'vectors.json')}
    client = MemoryManticore('unused')
    monkeypatch.setattr(manticore, 'Manticore', lambda _url: client)
    result = manticore.index_corpus(tmp_path, 'http://unused.invalid', table='documents', batch_size=3)
    indexed = client.docs[result['snapshot']]
    assert len(indexed) == len(rows)
    for row in rows:
        doc = indexed[row['id']]
        assert doc['kind'] == NATIVE_KINDS[row['kind']]
        assert doc['source_kind'] == row['kind']
        assert doc['provenance'] == row['provenance']
        assert doc['document_id'] == row['document_id']
        assert doc['meeting_dates'] == row['meeting_dates']
    assert all((tmp_path / name).read_bytes() == value for name, value in before.items())
    assert result['kind_projection']['version'] == 1
    assert result['kind_projection']['native_to_filter'] == NATIVE_KINDS
    assert result['kind_projection']['native_chunk_counts'] == dict.fromkeys(NATIVE_KINDS, 1)
    assert result['kind_projection']['filter_chunk_counts']['agenda'] == 2
    assert result['kind_projection']['filter_chunk_counts']['minutes'] == 2
    assert result['corpus_sha256'] == file_hash(tmp_path / 'corpus.jsonl')
    assert result['schema_version'] == 2
    old_snapshot = 'atxq_documents_' + manticore.digest([
        1, 'frozen-source-identity', json.loads((tmp_path / 'vectors.json').read_text()),
        manticore.QUERY_MODEL])[:16]
    assert result['snapshot'] != old_snapshot
    assert 'source_kind string' in client.schema(result['snapshot'])
    assert json.loads((tmp_path / 'indexed.json').read_text()) == result
    again = manticore.index_corpus(tmp_path, 'http://unused.invalid', table='documents')
    assert again['reused_snapshot'] is True
    assert again['kind_projection'] == result['kind_projection']


@pytest.mark.parametrize('native, expected', [*NATIVE_KINDS.items(),
    ('backup', 'backup'), ('document', 'document'), ('New  County Role', 'new-county-role')])
def test_canonical_kind_is_not_a_family_allowlist(native, expected):
    assert canonical_kind(native) == expected
    assert canonical_kind(expected) == expected


@pytest.mark.parametrize('native', ['', None, 42, ' Agenda', 'Agenda ', 'Council/Minutes',
                                   'Council\tMinutes', 'évidence', 'a' * 65])
def test_unrepresentable_kind_fails_before_backend_writes(tmp_path, monkeypatch, native):
    rows = prepared_fixture(tmp_path)
    rows[-1]['kind'] = native
    corpus = tmp_path / 'corpus.jsonl'
    corpus.write_text(''.join(json.dumps(row) + '\n' for row in rows))
    manifest_path = tmp_path / 'manifest.json'
    manifest = json.loads(manifest_path.read_text())
    manifest['corpus_sha256'] = file_hash(corpus)
    manifest_path.write_text(json.dumps(manifest))
    def forbid_backend(_url):
        pytest.fail('Invalid native kind must fail preflight, not open a backend writer')
    monkeypatch.setattr(manticore, 'Manticore', forbid_backend)
    with pytest.raises(ValueError, match='[Ss]ource kind'):
        manticore.index_corpus(tmp_path, 'http://unused.invalid', table='documents')
    assert not (tmp_path / 'indexed.json').exists()


def test_projection_inventory_hashes_exact_corpus_bytes(tmp_path):
    rows = prepared_fixture(tmp_path)
    checksum, projection = inspect_kind_projection(tmp_path / 'corpus.jsonl')
    assert checksum == file_hash(tmp_path / 'corpus.jsonl')
    assert sum(projection['native_chunk_counts'].values()) == len(rows)
    assert sum(projection['filter_chunk_counts'].values()) == len(rows)


def test_snapshot_identity_binds_exact_bytes_even_with_identical_input_and_kind_counts(tmp_path, monkeypatch):
    prepared_fixture(tmp_path)
    client = MemoryManticore('unused')
    monkeypatch.setattr(manticore, 'Manticore', lambda _url: client)
    first = manticore.index_corpus(tmp_path, 'http://unused.invalid', table='documents')
    # Whitespace-only JSONL serialization change: same rows, text, input ID and vectors.
    corpus = tmp_path / 'corpus.jsonl'
    corpus.write_bytes(corpus.read_bytes().replace(b'\n', b' \n'))
    manifest_path = tmp_path / 'manifest.json'
    manifest = json.loads(manifest_path.read_text())
    manifest['corpus_sha256'] = file_hash(corpus)
    manifest_path.write_text(json.dumps(manifest))
    second = manticore.index_corpus(tmp_path, 'http://unused.invalid', table='documents')
    assert first['kind_projection'] == second['kind_projection']
    assert first['input_id'] == second['input_id']
    assert first['snapshot'] != second['snapshot']
    assert second['reused_snapshot'] is False
