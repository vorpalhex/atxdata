"""Explicit, read-only archive discovery. No downloads or implicit source searches."""
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Iterable
from urllib.parse import urlsplit
import os
import re
import sqlite3


@dataclass
class SourceRecord:
    key: str
    title: str
    source_url: str
    kind: str
    meeting_dates: tuple[int, ...]
    path: Path | None = None
    text: str | None = None
    expected_sha256: str | None = None
    metadata: dict = field(default_factory=dict)


def _date(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?', value):
        raise ValueError(f'Invalid meeting date: {value!r}')
    datetime.fromisoformat(value.replace('Z', '+00:00'))
    return int(value[:10].replace('-', ''))


@contextmanager
def _snapshot(database, required):
    database = Path(database).absolute()
    if any(p.is_symlink() for p in (database, *database.parents)) or not database.is_file():
        raise ValueError(f'Not a regular archive database: {database}')
    cx = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)
    cx.row_factory = sqlite3.Row
    try:
        cx.execute('PRAGMA query_only=ON')
        cx.execute('BEGIN')
        for table, columns in required.items():
            found = {r['name'] for r in cx.execute(f'PRAGMA table_info({table})')}
            if not set(columns) <= found:
                raise ValueError(f'Invalid archive schema: {table} missing {sorted(set(columns)-found)}')
        yield cx
    finally:
        cx.rollback()
        cx.close()


def _mapped(path, maps):
    for old, new in sorted(maps, key=lambda pair: len(Path(pair[0]).parts), reverse=True):
        try:
            return Path(new) / path.relative_to(Path(old))
        except ValueError:
            continue
    return path


def _path(value, database, maps):
    if not value:
        return None
    raw = Path(value)
    candidates = [raw] if raw.is_absolute() else [database.parent / raw, database.parent.parent / raw]
    candidates = [_mapped(p, maps) for p in candidates]
    return next((p for p in candidates if p.is_file()), candidates[0])


def _text(row):
    return '\n'.join(f'{k}: {v}' for k, v in row.items() if v is not None)


def read_legistar(database: Path, path_maps: list[tuple[Path, Path]] = []) -> Iterable[SourceRecord]:
    database = Path(database).absolute()
    required = {'meetings': ('event_id','body_name','meeting_date','portal_url'),
                'meeting_items': ('event_item_id','event_id','title'),
                'documents': ('event_id','title','kind','source_url','download_status','storage_path','sha256')}
    with _snapshot(database, required) as cx:
        meetings = {r['event_id']: dict(r) for r in cx.execute('SELECT * FROM meetings')}
        for meeting in meetings.values():
            date = (_date(meeting['meeting_date']),)
            url = meeting.get('portal_url') or meeting.get('agenda_url')
            if not url or not urlsplit(url).netloc:
                raise ValueError('Legistar meeting requires a source URL for tenant identity')
            meeting['_url'] = url
            meeting['_tenant'] = urlsplit(url).netloc
            meeting['_dates'] = date
            meta = {k:v for k,v in meeting.items() if not k.startswith('_')}
            yield SourceRecord('legistar:meeting:' + url, meeting['body_name'], url, 'meeting', date, text=_text(meta), metadata=meta)
        matter_dates = {}
        for row in cx.execute('SELECT * FROM meeting_items'):
            meta = dict(row)
            meeting = meetings[meta['event_id']]
            if meta.get('matter_id') is not None:
                matter_dates.setdefault((meeting['_tenant'], meta['matter_id']), set()).update(meeting['_dates'])
            meta['body_name'] = meeting['body_name']
            url = meeting['_url']
            key = f"legistar:{meeting['_tenant']}:item:{meta['event_item_id']}"
            yield SourceRecord(key, meta.get('title') or '', url, 'meeting-item', meeting['_dates'], text=_text(meta), metadata=meta)
        for row in cx.execute('SELECT * FROM documents'):
            meta = dict(row)
            meeting = meetings[meta['event_id']]
            meta['body_name'] = meeting['body_name']
            # A repeated matter is a related lead, not proof this attachment appeared again.
            dates = meeting['_dates']
            related = matter_dates.get((meeting['_tenant'], meta.get('matter_id')), set())
            if related:
                meta['related_matter_meeting_dates'] = sorted(related)
            yield SourceRecord('legistar:document:' + meta['source_url'], meta['title'], meta['source_url'], meta['kind'], dates, path=_path(meta['storage_path'], database, path_maps), expected_sha256=meta['sha256'], metadata=meta)


def read_civicclerk(database: Path, path_maps: list[tuple[Path, Path]] = []) -> Iterable[SourceRecord]:
    database = Path(database).absolute()
    required = {'meetings': ('tenant','event_id','event_name','meeting_date'),
                'documents': ('tenant','event_id','file_id','file_type','kind','title','filename','source_url','download_status','sha256')}
    with _snapshot(database, required) as cx:
        meetings = {(r['tenant'],r['event_id']): dict(r) for r in cx.execute('SELECT * FROM meetings')}
        for (tenant, event), meta in meetings.items():
            dates = (_date(meta['meeting_date']),)
            url = tenant.rstrip('/') + f'/Events/{event}'
            yield SourceRecord(f'civicclerk:{tenant}:event:{event}', meta['event_name'], url, 'meeting', dates, text=_text(meta), metadata=meta.copy())
        for row in cx.execute('SELECT * FROM documents'):
            meta = dict(row)
            tenant, event = meta['tenant'], meta['event_id']
            meeting = meetings[(tenant,event)]
            meta['event_name'] = meeting['event_name']
            path = _mapped(database.parent / f'event-{event}' / meta['filename'], path_maps) if meta['filename'] else None
            key = f"civicclerk:{tenant}:event:{event}:file:{meta['file_type']}:{meta['file_id']}"
            yield SourceRecord(key, meta['title'], meta['source_url'], meta['kind'], (_date(meeting['meeting_date']),), path=path, expected_sha256=meta['sha256'], metadata=meta)


def read_socrata_archive(root: Path) -> Iterable[SourceRecord]:
    from .native_socrata import read_socrata_archive as read
    return read(root)


def read_county_documents(database: Path) -> Iterable[SourceRecord]:
    from .native_county import read_county_documents as read
    return read(database)


def read_documents(root: Path) -> Iterable[SourceRecord]:
    root = Path(root).absolute()
    if any(p.is_symlink() for p in (root, *root.parents)) or not (root.is_dir() or root.is_file()):
        raise ValueError(f'Not a regular source file/directory: {root}')
    if root.is_file():
        url = root.as_uri()
        yield SourceRecord('file:' + url, root.stem, url, 'document', (), path=root,
                           metadata={'relative_path': root.name, 'download_status': 'local'})
        return
    for folder, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d != 'node_modules' and not (Path(folder)/d).is_symlink())
        for name in sorted(files):
            path = Path(folder) / name
            if name.startswith('.') or path.is_symlink() or not path.is_file():
                continue
            url = path.as_uri()
            yield SourceRecord('file:' + url, path.stem, url, 'document', (), path=path, metadata={'relative_path': str(path.relative_to(root)), 'download_status': 'local'})
