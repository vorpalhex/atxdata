"""Build immutable snapshots, verify them, then switch a stable distributed-table alias."""
import itertools
import json
import re
from pathlib import Path
import httpx
import numpy as np
from .corpus import digest, file_hash, write_json
from .encoding import QUERY_MODEL
from .kinds import canonical_kind, inspect_kind_projection

STATE = 'atxq_ingest_state'
SCHEMA_VERSION = 2


def quote(value):
    return "'" + str(value).replace('\\', '\\\\').replace("'", "\\'") + "'"


def checked_alias(name):
    if not re.fullmatch(r'[a-z][a-z0-9_]{0,31}', name) or name == STATE or name.startswith('atxq_'):
        raise ValueError('Table alias must be a lowercase identifier <=32 chars outside the atxq_ namespace')
    return name


def validate_alias_owner(schema, alias):
    lower = schema.lower()
    locals_ = re.findall(r"\blocal\s*=\s*'([^']+)'", lower)
    if "type='distributed'" not in lower or not locals_ or re.search(r'\bagent(?:_persistent)?\s*=', lower):
        raise ValueError('Refusing to replace an unowned table/remote alias')
    if any(not name.startswith(f'atxq_{alias}_') for name in locals_):
        raise ValueError('Refusing to replace an alias pointing outside its ingestion namespace')


class Manticore:
    def __init__(self, url, *, transport=None):
        origin = httpx.URL(url)
        if origin.scheme not in ('http','https') or not origin.host or origin.userinfo or origin.path != '/' or origin.query or origin.fragment:
            raise ValueError('Expected an HTTP(S) origin without credentials, path, query or fragment')
        self.client = httpx.Client(base_url=url.rstrip('/'), timeout=1800,
                                   trust_env=False, transport=transport)

    def __enter__(self): return self
    def __exit__(self, *args): self.client.close()

    def sql(self, query):
        response = self.client.post('/sql?mode=raw', content=query)
        response.raise_for_status()
        parts = response.json()
        if not isinstance(parts, list) or not parts:
            raise RuntimeError(f'Invalid SQL response: {parts}')
        for part in parts:
            if part.get('error'):
                raise RuntimeError(part['error'])
        return parts[0].get('data', [])

    def bulk(self, operations):
        body = '\n'.join(json.dumps(op, ensure_ascii=False) for op in operations) + '\n'
        response = self.client.post('/bulk', content=body,
                                    headers={'Content-Type': 'application/x-ndjson'})
        response.raise_for_status()
        result = response.json()
        if result.get('errors') is not False or result.get('error') or result.get('skipped_lines', 0) or not result.get('items'):
            raise RuntimeError(f'Bulk request failed/was partially skipped: {result}')
        return result

    def count(self, table):
        return int(self.sql(f'SELECT count(*) AS n FROM {table}')[0]['n'])

    def schema(self, table):
        return self.sql(f'SHOW CREATE TABLE {table}')[0]['Create Table']

    def replace(self, table, row_id, doc):
        return self.bulk([{'replace': {'index': table, 'id': row_id, 'doc': doc}}])


def index_corpus(work_dir, url, *, table='atx_documents', query_model=QUERY_MODEL, batch_size=128):
    table = checked_alias(table)
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', query_model):
        raise ValueError('query_model must be a local Hugging Face model identifier')
    work_dir = Path(work_dir)
    manifest = json.loads((work_dir / 'manifest.json').read_text())
    vectors_meta = json.loads((work_dir / 'vectors.json').read_text())
    if manifest['status'] != 'prepared' or vectors_meta['input_id'] != manifest['input_id']:
        raise ValueError('Prepared corpus/vector snapshot mismatch')
    corpus_sha256, kind_projection = inspect_kind_projection(work_dir / 'corpus.jsonl')
    if corpus_sha256 != manifest['corpus_sha256'] or file_hash(work_dir / 'vectors.npy') != vectors_meta['vector_sha256']:
        raise ValueError('Corpus/vector content hash mismatch')
    vectors = np.load(work_dir / 'vectors.npy', mmap_mode='r')
    count = manifest['counts']['chunks']
    if vectors.shape != (count, vectors_meta['dimensions']) or batch_size < 1:
        raise ValueError('Invalid vector shape or batch size')
    snapshot = f'atxq_{table}_' + digest([SCHEMA_VERSION, manifest['input_id'], corpus_sha256,
                                      kind_projection, vectors_meta, query_model])[:16]
    state_id = int(digest(snapshot)[:15], 16) + 1
    identity = {'schema_version': SCHEMA_VERSION, 'input_id': manifest['input_id'],
                'corpus_sha256': corpus_sha256, 'kind_projection': kind_projection,
                'vectors_sha256': vectors_meta['vector_sha256'], 'rows': count,
                'query_model': query_model, 'snapshot': snapshot}
    with Manticore(url) as client:
        tables = {r['Table']: r['Type'] for r in client.sql('SHOW TABLES')}
        if table in tables:
            validate_alias_owner(client.schema(table), table)
        client.sql(f'CREATE TABLE IF NOT EXISTS {STATE} (snapshot string, details json)')
        state = client.sql(f'SELECT snapshot,details FROM {STATE} WHERE id={state_id}')
        previous = state[0]['details'] if state else {}
        if isinstance(previous, str): previous = json.loads(previous)
        if previous and any(previous.get(k) != v for k, v in identity.items()):
            raise ValueError('Snapshot ownership/identity mismatch')
        if snapshot in tables and not previous:
            raise ValueError('Snapshot table exists without an ingestion ownership marker')
        ready = previous.get('status') == 'complete' and snapshot in tables and client.count(snapshot) == count
        if not ready:
            client.replace(STATE, state_id, {'snapshot': snapshot, 'details': {**identity, 'status': 'building'}})
            client.sql(f"CREATE TABLE IF NOT EXISTS {snapshot} (title text, body text, document_id string, "
                       "source_url string, kind string, source_kind string, meeting_dates multi, page uint, chunk_index uint, "
                       f"provenance json, embedding float_vector knn_type='hnsw' hnsw_similarity='cosine' "
                       f"hnsw_m='16' hnsw_ef_construction='200' model_name={quote(query_model)} "
                       "from='body' max_input_tokens='256') rt_mem_limit='256M' morphology='stem_en'")
            if f'model_name={quote(query_model)}'.lower() not in client.schema(snapshot).lower():
                raise ValueError('Existing snapshot model schema is incompatible')
            offset = 0
            with (work_dir / 'corpus.jsonl').open() as stream:
                while batch := [json.loads(s) for s in itertools.islice(stream, batch_size)]:
                    operations = []
                    for i, row in enumerate(batch):
                        row_id = row.pop('id')
                        row['source_kind'] = row['kind']
                        row['kind'] = canonical_kind(row['source_kind'])
                        row['embedding'] = vectors[offset+i].tolist()
                        operations.append({'replace': {'index': snapshot, 'id': row_id, 'doc': row}})
                    client.bulk(operations)
                    offset += len(batch)
                    if offset % (batch_size * 32) == 0:
                        print(json.dumps({'phase': 'index', 'rows': offset, 'of': count}), flush=True)
            if offset != count:
                raise ValueError('Corpus row count differs from manifest')
            client.sql(f'FLUSH RAMCHUNK {snapshot}')
            client.sql(f'OPTIMIZE TABLE {snapshot} OPTION sync=1')
        if client.count(snapshot) != count:
            raise RuntimeError('Server row count does not match the complete corpus')
        with (work_dir / 'corpus.jsonl').open() as stream:
            first = json.loads(next(stream))
        match = client.sql(f'SELECT id,knn_dist() AS distance FROM {snapshot} WHERE '
                           f"knn(embedding,{quote(first['body'])},{{ef=1000,early_termination=0}}) "
                           'LIMIT 1 OPTION embeddings_threads=1')
        if not match or match[0]['distance'] > 0.001:
            raise RuntimeError('Native query model is incompatible with document embeddings; alias unchanged')
        client.replace(STATE, state_id, {'snapshot': snapshot, 'details': {**identity, 'status': 'complete'}})
        if table in tables:
            client.sql(f'ALTER TABLE {table} local={quote(snapshot)}')
        else:
            client.sql(f"CREATE TABLE {table} type='distributed' local={quote(snapshot)}")
        if client.count(table) != count or f"local='{snapshot}'" not in client.schema(table):
            raise RuntimeError('Published alias read-back verification failed')
        result = {**identity, 'table': table, 'url': url, 'reused_snapshot': ready,
                  'native_self_distance': match[0]['distance'], 'status': 'indexed',
                  'table_status': client.sql(f'SHOW TABLE {snapshot} STATUS')}
        write_json(work_dir / 'indexed.json', result)
        return result
