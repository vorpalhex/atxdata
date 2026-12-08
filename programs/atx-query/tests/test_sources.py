import hashlib
import sqlite3
from pathlib import Path

import pytest

from atx_query.sources import SourceRecord, read_legistar, read_civicclerk, read_documents


def legistar(root, date='2024-02-29', tenant='alpha'):
    root.mkdir(parents=True, exist_ok=True)
    db = root / 'data' / 'archive.sqlite'
    db.parent.mkdir(exist_ok=True)
    with sqlite3.connect(db) as cx:
        cx.executescript('''CREATE TABLE meetings(event_id INTEGER, body_name TEXT, meeting_date TEXT, portal_url TEXT);
          CREATE TABLE meeting_items(event_item_id INTEGER,event_id INTEGER,title TEXT,agenda_number TEXT,matter_file TEXT);
          CREATE TABLE documents(id INTEGER,event_id INTEGER,kind TEXT,title TEXT,source_url TEXT,download_status TEXT,storage_path TEXT,sha256 TEXT);''')
        cx.execute('INSERT INTO meetings VALUES(1,?,?,?)', ('Council',date,f'https://{tenant}.legistar.com/MeetingDetail.aspx?ID=1'))
        cx.execute("INSERT INTO meeting_items VALUES(2,1,'Protect parks','7','24-123')")
        cx.execute('INSERT INTO documents VALUES(3,1,?,?,?,?,?,?)', ('agenda','Budget',f'https://{tenant}.legistar.com/agenda.pdf','downloaded','data/agenda.pdf','abc'))
        cx.execute('INSERT INTO documents VALUES(4,1,?,?,?,?,?,?)', ('attachment','Missing',f'https://{tenant}.legistar.com/missing.pdf','skipped',None,None))
    return db


def test_legistar_metadata_paths_missing_and_readonly(tmp_path):
    db = legistar(tmp_path)
    original = db.read_bytes()
    file = db.parent / 'agenda.pdf'
    file.write_bytes(b'PDF')
    rows = list(read_legistar(db))
    assert len(rows) == 4
    doc = next(r for r in rows if r.title == 'Budget')
    assert doc.path == file and doc.expected_sha256 == 'abc'
    assert doc.meeting_dates == (20240229,)
    assert doc.source_url == 'https://alpha.legistar.com/agenda.pdf'
    item = next(r for r in rows if r.kind == 'meeting-item')
    assert 'Protect parks' in item.text and '24-123' in item.text and 'Council' in item.text
    assert item.metadata['agenda_number'] == '7'
    missing = next(r for r in rows if r.title == 'Missing')
    assert missing.path is None and missing.metadata['download_status'] == 'skipped'
    assert db.read_bytes() == original
    assert SourceRecord('k','t','u','kind',()).metadata == {}


def test_reused_matter_dates_are_related_not_claimed_as_document_dates(tmp_path):
    db=legistar(tmp_path)
    with sqlite3.connect(db) as cx:
        cx.execute('ALTER TABLE documents ADD COLUMN matter_id INTEGER')
        cx.execute('ALTER TABLE meeting_items ADD COLUMN matter_id INTEGER')
        cx.execute('UPDATE documents SET matter_id=20 WHERE id=3')
        cx.execute('UPDATE meeting_items SET matter_id=20')
        cx.execute("INSERT INTO meetings VALUES(9,'Council','2024-03-01','https://alpha.legistar.com/MeetingDetail.aspx?ID=9')")
        cx.execute("INSERT INTO meeting_items VALUES(10,9,'Revisit parks','9','24-123',20)")
    doc=next(r for r in read_legistar(db) if r.title=='Budget')
    assert doc.meeting_dates == (20240229,)
    assert doc.metadata['related_matter_meeting_dates'] == [20240229,20240301]


def test_remap_longest_prefix_and_tenant_keys(tmp_path):
    db = legistar(tmp_path / 'one')
    other = legistar(tmp_path / 'two', tenant='beta')
    target = tmp_path / 'new'
    target.mkdir()
    (target / 'agenda.pdf').write_bytes(b'PDF')
    with sqlite3.connect(db) as cx:
        cx.execute("UPDATE documents SET storage_path='/old/specific/agenda.pdf' WHERE id=3")
    rows = list(read_legistar(db, [(Path('/old'),tmp_path/'wrong'),(Path('/old/specific'),target)]))
    assert next(r for r in rows if r.title == 'Budget').path == target/'agenda.pdf'
    assert not {r.key for r in rows} & {r.key for r in read_legistar(other)}


@pytest.mark.parametrize('date', ['2024-02-30','2024-13-01','2024-2-01','garbage'])
def test_invalid_dates_rejected(tmp_path, date):
    with pytest.raises(ValueError, match='date|day|month'):
        list(read_legistar(legistar(tmp_path, date=date)))


def test_snapshot_enforces_readonly_transaction(tmp_path, monkeypatch):
    db=legistar(tmp_path)
    original=sqlite3.connect
    opened=[]
    def connect(*args, **kwargs):
        assert args[0].endswith('?mode=ro') and kwargs['uri'] is True
        cx=original(*args, **kwargs)
        opened.append(cx)
        return cx
    monkeypatch.setattr('atx_query.sources.sqlite3.connect',connect)
    records=iter(read_legistar(db))
    next(records)
    cx=opened[0]
    assert cx.in_transaction
    assert cx.execute('PRAGMA query_only').fetchone()[0] == 1
    with pytest.raises(sqlite3.OperationalError):
        cx.execute("UPDATE meetings SET body_name='changed'")
    records.close()


def test_source_roots_reject_symlink_ancestors(tmp_path):
    db=legistar(tmp_path/'real')
    alias=tmp_path/'alias'
    alias.symlink_to(db.parent.parent,target_is_directory=True)
    with pytest.raises(ValueError,match='regular|symlink'):
        list(read_legistar(alias/'data'/'archive.sqlite'))
    with pytest.raises(ValueError,match='regular|symlink'):
        list(read_documents(alias/'data'))


def test_required_schema_and_no_creation(tmp_path):
    absent = tmp_path/'absent.sqlite'
    with pytest.raises(ValueError):
        list(read_legistar(absent))
    assert not absent.exists()
    with sqlite3.connect(absent):
        pass
    with pytest.raises(ValueError, match='schema'):
        list(read_legistar(absent))


def test_civic_tenants_dates_paths_and_missing(tmp_path):
    db = tmp_path/'civic.sqlite'
    with sqlite3.connect(db) as cx:
        cx.executescript('''CREATE TABLE meetings(tenant TEXT,event_id INTEGER,event_name TEXT,meeting_date TEXT);
          CREATE TABLE documents(tenant TEXT,event_id INTEGER,file_id INTEGER,file_type INTEGER,kind TEXT,title TEXT,filename TEXT,source_url TEXT,download_status TEXT,sha256 TEXT);''')
        for tenant in ('a','b'):
            cx.execute('INSERT INTO meetings VALUES(?,1,?,?)',(tenant,'Budget hearing','2024-03-01T09:00:00.000Z'))
            cx.execute('INSERT INTO documents VALUES(?,1,2,3,?,?,?,?,?,?)',(tenant,'agenda','Budget','budget.pdf',f'https://{tenant}.test/file/2','failed',None))
    rows = list(read_civicclerk(db))
    assert len(rows) == len({r.key for r in rows}) == 4
    docs = [r for r in rows if r.kind == 'agenda']
    assert all(r.path == tmp_path/'event-1'/'budget.pdf' for r in docs)
    assert all(r.meeting_dates == (20240301,) and r.metadata['download_status'] == 'failed' for r in docs)
    assert all('Budget hearing' in r.text for r in rows if r.kind == 'meeting')
    assert all(r.source_url.endswith('/Events/1') for r in rows if r.kind == 'meeting')


def test_explicit_documents_excludes_symlinks_hidden_and_dependencies(tmp_path):
    root = tmp_path/'originals'
    root.mkdir()
    for name in ('budget.pdf','image.png','opaque.bin'):
        (root/name).write_bytes(b'x')
    for name in ('.hidden','node_modules'):
        (root/name).mkdir()
        (root/name/'no.txt').write_text('no')
    (root/'link.pdf').symlink_to(root/'budget.pdf')
    (root/'linked').symlink_to(tmp_path, target_is_directory=True)
    rows = list(read_documents(root))
    assert {r.path.name for r in rows} == {'budget.pdf','image.png','opaque.bin'}
    assert len({r.key for r in rows}) == 3
    assert all(r.meeting_dates == () for r in rows)
    with pytest.raises(ValueError):
        list(read_documents(root/'linked'))
