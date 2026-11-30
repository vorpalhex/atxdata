"""Native Socrata read adapter; derived rows are not original documents."""
import hashlib
import json
from pathlib import Path
from urllib.parse import urlencode

from .native_archive import lossless, packed, require, verified_bytes
from .sources import SourceRecord, _date, _snapshot, _text

ORIGIN = 'https://datahub.austintexas.gov'
ASSETS = {
    '8c6z-qnmj': ('spending', 'chk_eft_iss_dt'),
    '84ih-p28j': ('contract', None),
    '3ebq-e9iz': ('purchase-order', 'award_date'),
    '3c89-i35a': ('vote', 'meeting_date'),
}
DATA_SCHEMA = {'snapshots': ('id', 'selection', 'status', 'source_count', 'revision'),
               'pages': ('snapshot', 'offset', 'count', 'label', 'sha256'),
               'source_rows': ('snapshot', 'ordinal', 'page_offset', 'source_id', 'source_json', 'value_json')}
TRANSPORT_SCHEMA = {'observations': ('run', 'label', 'url', 'sha256', 'bytes', 'path', 'status', 'kind'),
                    'acquisition_options': ('run', 'options'), 'runs': ('id', 'source', 'command', 'status'),
                    'attempts': ('run', 'label', 'url', 'status', 'bytes', 'error')}


def _url(asset, query, selection):
    query = dict(query)
    if 'where' in selection:
        query['$where'] = selection['where']
    return ORIGIN + '/resource/' + asset + '.json?' + urlencode(query, safe='*')


def _page_url(selection, offset, cap):
    return _url(selection['asset'], {'$select': '*, :id', '$order': ':id', '$offset': offset, '$limit': cap}, selection)


def _capture(transport, root, run, label, url):
    row = transport.execute('SELECT * FROM observations WHERE run=? AND label=?', (run, label)).fetchone()
    require(row is not None, f'Missing capture: {run}/{label}')
    require(row['status'] == 'ready' and row['kind'] == 'text' and row['url'] == url, f'Capture identity/state mismatch: {label}')
    attempt = transport.execute('SELECT 1 FROM attempts WHERE run=? AND label=? AND url=? AND status=200 AND bytes=? AND error IS NULL', (run, label, url, row['bytes'])).fetchone()
    require(attempt is not None, f'Missing successful HTTP attempt: {label}')
    path, raw = verified_bytes(root / 'transport', row['path'], row['sha256'], row['bytes'])
    return dict(row), path, raw.decode('utf-8')


def _schema_revision(text, asset):
    schema = lossless(text)
    require(schema.get('id') == asset and schema.get('viewType') == 'tabular', 'Schema identity mismatch')
    columns = schema.get('columns')
    require(isinstance(columns, list) and bool(columns) and 'rowsUpdatedAt' in schema, 'Missing schema revision')
    value = {'id': asset, 'columns': columns, 'rowsUpdatedAt': schema['rowsUpdatedAt'],
             'viewLastModified': schema.get('viewLastModified'), 'publicationDate': schema.get('publicationDate')}
    return hashlib.sha256(packed(value).encode()).hexdigest()


def _selection(transport, snapshot):
    require(snapshot['status'] == 'complete', 'Partial snapshot refused')
    selection = json.loads(snapshot['selection'])
    require(selection.get('asset') in ASSETS, 'Unsupported Socrata asset')
    require(type(selection.get('pageSize')) is int and selection['pageSize'] > 0, 'Invalid page size')
    require(type(selection.get('maxRows')) is int and 0 <= int(snapshot['source_count']) <= selection['maxRows'], 'Invalid selection count/bound')
    saved = transport.execute('SELECT options FROM acquisition_options WHERE run=?', (snapshot['id'],)).fetchone()
    require(saved is not None, 'Missing immutable acquisition options')
    options = json.loads(saved['options'])
    require(options.get('selection') == selection and options.get('format') == 'socrata-v3-catalog-decision' and options.get('representation') == 'fetch-decoded-body', 'Immutable selection/format mismatch')
    run = transport.execute('SELECT * FROM runs WHERE id=?', (snapshot['id'],)).fetchone()
    require(run is not None and (run['source'], run['command'], run['status']) == ('socrata:austin', 'collect', 'succeeded'), 'Source/run identity mismatch')
    return selection


def _metadata_captures(transport, root, snapshot, selection):
    asset, run = selection['asset'], snapshot['id']
    def capture(label, url):
        return _capture(transport, root, run, label, url)[2]
    catalog_url = ORIGIN + '/api/catalog/v1?' + urlencode({'domains': 'datahub.austintexas.gov', 'limit': 1, 'offset': 0, 'only': 'datasets', 'ids': asset})
    catalog = lossless(capture('catalog', catalog_url))
    require([r['resource']['id'] for r in catalog['results']] == [asset], 'Catalog membership mismatch')
    for end in ('start', 'end'):
        schema = capture('schema-' + end, ORIGIN + '/api/views/' + asset + '.json')
        require(_schema_revision(schema, asset) == snapshot['revision'], 'Source revision mismatch')
        count = lossless(capture('count-' + end, _url(asset, {'$select': 'count(*)'}, selection)))
        require(count == [{'count': snapshot['source_count']}], 'Source count mismatch')
    require(lossless(capture('page:end', _page_url(selection, int(snapshot['source_count']), 1))) == [], 'Nonempty terminal page')


def _raw_rows(text):
    require(isinstance(json.loads(text), list), 'Expected source row array')
    decoder = json.JSONDecoder(object_pairs_hook=lambda pairs: dict(pairs))
    position = text.index('[') + 1
    while True:
        while position < len(text) and text[position] in ' \r\n\t,':
            position += 1
        if text[position] == ']':
            return
        _, end = decoder.raw_decode(text, position)
        raw = text[position:end]
        value = lossless(raw)
        require(isinstance(value, dict) and isinstance(value.get(':id'), str) and bool(value[':id']), 'Missing opaque source row ID')
        yield raw, value
        position = end


def _verified_page(data, transport, root, snapshot, selection, page, offset):
    require(page['offset'] == offset and page['label'] == f'page:{offset}', 'Page offset/label mismatch')
    cap = min(selection['pageSize'], int(snapshot['source_count']) - offset)
    capture, path, text = _capture(transport, root, snapshot['id'], page['label'], _page_url(selection, offset, cap))
    rows = list(_raw_rows(text))
    require(capture['sha256'] == page['sha256'] and 0 < len(rows) <= cap and len(rows) == page['count'], 'Page hash/count mismatch')
    saved = data.execute('SELECT * FROM source_rows WHERE snapshot=? AND page_offset=? ORDER BY ordinal', (snapshot['id'], offset)).fetchall()
    require(len(saved) == len(rows), 'Row inventory mismatch')
    for index, ((raw, value), stored) in enumerate(zip(rows, saved)):
        require((stored['ordinal'], stored['source_id'], stored['source_json'], stored['value_json']) == (offset + index, value[':id'], raw, packed(value)), 'Row derivation/provenance mismatch')
    return capture, path, rows


def _record(snapshot, selection, capture, path, value):
    asset = selection['asset']
    kind, date_field = ASSETS[asset]
    meta = {'asset': asset, 'snapshot': snapshot['id'], 'source_row_id': value[':id'],
            'original_document_id': 'sha256:' + capture['sha256'],
            'original_sha256': capture['sha256'], 'original_path': str(path),
            'source_fields': value, 'date_field': date_field, 'selection': selection,
            'capture_label': capture['label'], 'original_bytes': capture['bytes']}
    dates = (_date(value[date_field]),) if date_field and value.get(date_field) else ()
    return SourceRecord(f"socrata:{asset}:{snapshot['id']}:{value[':id']}",
                        f"Austin {kind}: {value[':id']}", capture['url'], kind, dates,
                        text=_text(value), metadata=meta)


def _records(data, transport, root, snapshot):
    selection = _selection(transport, snapshot)
    _metadata_captures(transport, root, snapshot, selection)
    registered = {row['label'] for row in data.execute('SELECT label FROM pages WHERE snapshot=?', (snapshot['id'],))}
    captured = {row['label'] for row in transport.execute("SELECT label FROM observations WHERE run=? AND label LIKE 'page:%'", (snapshot['id'],))}
    require(captured == registered | {'page:end'}, 'Capture/page inventory mismatch')
    offset, seen = 0, set()
    for page in data.execute('SELECT * FROM pages WHERE snapshot=? ORDER BY offset', (snapshot['id'],)):
        capture, path, rows = _verified_page(data, transport, root, snapshot, selection, page, offset)
        for _, value in rows:
            require(value[':id'] not in seen, 'Duplicate source row ID')
            seen.add(value[':id'])
            yield _record(snapshot, selection, capture, path, value)
        offset += len(rows)
    count = data.execute('SELECT count(*) FROM source_rows WHERE snapshot=?', (snapshot['id'],)).fetchone()[0]
    require(offset == count == int(snapshot['source_count']), 'Incomplete row inventory/count mismatch')


def read_socrata_archive(root):
    root = Path(root).absolute()
    with _snapshot(root / 'data.sqlite', DATA_SCHEMA) as data, _snapshot(root / 'transport/state.sqlite', TRANSPORT_SCHEMA) as transport:
        snapshots = data.execute('SELECT * FROM snapshots ORDER BY rowid').fetchall()
        require(bool(snapshots), 'Empty Socrata archive')
        _collection_inventory(transport, snapshots)
        for snapshot in snapshots:
            yield from _records(data, transport, root, snapshot)


def _collection_inventory(transport, snapshots):
    ids = {row['id'] for row in snapshots}
    for run in transport.execute("SELECT * FROM runs WHERE command='collect'"):
        page = transport.execute("SELECT 1 FROM observations WHERE run=? AND label LIKE 'page:%' LIMIT 1", (run['id'],)).fetchone()
        require(run['id'] in ids or (run['status'] != 'succeeded' and page is None), 'Collection/snapshot inventory mismatch')
