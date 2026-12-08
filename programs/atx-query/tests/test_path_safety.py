import json
import sqlite3

import pytest

from atx_query import ingest
from atx_query.corpus import prepare, write_json, validate_source_paths
from test_corpus import record, tokenizer


def test_prepare_checks_all_paths_before_outputs(tmp_path):
    work = tmp_path / 'work'
    hidden_source = work / 'manifest.json'
    records = [record(tmp_path / 'missing.txt'), record(hidden_source)]
    records[-1].text = 'inline text still has a protected source path'
    with pytest.raises(ValueError, match='overlap'):
        prepare(iter(records), work, tokenizer())
    assert not work.exists()


@pytest.mark.parametrize('nested', [False, True])
def test_cli_rejects_explicit_source_overlap_without_changes(tmp_path, monkeypatch, capsys, nested):
    work = tmp_path / 'work'
    work.mkdir()
    source = work / 'manifest.json'
    source.write_text('original source')
    monkeypatch.setattr(ingest, 'load_tokenizer', lambda *a: tokenizer())
    supplied = tmp_path if nested else source
    with pytest.raises(SystemExit) as exc:
        ingest.main(['prepare', '--work-dir', str(work), '--documents', str(supplied)])
    assert exc.value.code == 2
    assert 'overlap' in capsys.readouterr().err
    assert source.read_text() == 'original source'
    assert sorted(p.name for p in work.iterdir()) == ['manifest.json']


def test_cli_checks_db_discovered_source_before_lock_or_report(tmp_path, monkeypatch, capsys):
    work = tmp_path / 'work'
    work.mkdir()
    source = work / 'manifest.json'
    source.write_text('original source')
    db = tmp_path / 'archive.db'
    with sqlite3.connect(db) as cx:
        cx.executescript('''
        CREATE TABLE meetings(event_id INTEGER, body_name TEXT, meeting_date TEXT, portal_url TEXT);
        INSERT INTO meetings VALUES(1, 'Council', '2026-01-01', 'https://example.org/1');
        CREATE TABLE meeting_items(event_item_id INTEGER, event_id INTEGER, title TEXT);
        CREATE TABLE documents(event_id INTEGER, title TEXT, kind TEXT, source_url TEXT,
            download_status TEXT, storage_path TEXT, sha256 TEXT);
        ''')
        cx.execute('INSERT INTO documents VALUES(1, ?, ?, ?, ?, ?, NULL)',
                   ('Title', 'attachment', 'https://example.org/file', 'downloaded', str(source)))
    monkeypatch.setattr(ingest, 'load_tokenizer', lambda *a: tokenizer())
    with pytest.raises(SystemExit) as exc:
        ingest.main(['prepare', '--work-dir', str(work), '--legistar-db', str(db)])
    assert exc.value.code == 2
    assert 'overlap' in capsys.readouterr().err
    assert source.read_text() == 'original source'
    assert sorted(p.name for p in work.iterdir()) == ['manifest.json']


def test_atomic_json_ignores_fixed_temporary_symlink(tmp_path):
    source = tmp_path / 'source.txt'
    source.write_text('original')
    target = tmp_path / 'out.json'
    target.with_suffix('.json.tmp').symlink_to(source)
    write_json(target, {'safe': True})
    assert source.read_text() == 'original'
    assert json.loads(target.read_text()) == {'safe': True}


@pytest.mark.parametrize('phase', ['prepare', 'encode', 'ingest'])
def test_cli_validates_revision_before_runtime_writes(tmp_path, monkeypatch, capsys, phase):
    source = tmp_path / 'original.txt'
    source.write_text('original')
    work = tmp_path / 'work'
    monkeypatch.setattr(ingest, 'load_tokenizer', lambda *a: tokenizer())
    argv = [phase, '--work-dir', str(work), '--encoder-revision', 'main']
    if phase != 'encode':
        argv += ['--documents', str(source)]
    with pytest.raises(SystemExit) as exc:
        ingest.main(argv)
    assert exc.value.code == 2
    assert 'revision' in capsys.readouterr().err.lower()
    assert not work.exists()


def test_cli_passes_preparation_model_identity(tmp_path, monkeypatch):
    source = tmp_path / 'original.txt'
    source.write_text('original')
    work = tmp_path / 'work'
    monkeypatch.setattr(ingest, 'load_tokenizer', lambda *a: tokenizer())
    revision = 'a' * 40
    assert ingest.main(['prepare', '--work-dir', str(work), '--documents', str(source),
                        '--encoder-model', 'example/model', '--encoder-revision', revision]) == 0
    assert json.loads((work / 'manifest.json').read_text())['tokenizer']['model'] == 'example/model'
    assert json.loads((work / 'manifest.json').read_text())['tokenizer']['revision'] == revision


@pytest.mark.parametrize('source_name', ['--legistar-db', '--civicclerk-db'])
def test_explicit_database_overlap_precedes_discovery(tmp_path, source_name):
    work = tmp_path / 'work'
    with pytest.raises(SystemExit) as exc:
        ingest.main(['prepare', '--work-dir', str(work), source_name, str(work / 'archive.db')])
    assert exc.value.code == 2
    assert not work.exists()


def test_guard_resolves_alias_and_accepts_disjoint_paths(tmp_path):
    work = tmp_path / 'work'
    work.mkdir()
    alias = tmp_path / 'alias'
    alias.symlink_to(work, target_is_directory=True)
    with pytest.raises(ValueError, match='overlap'):
        validate_source_paths(work, [alias / 'source.txt'])
    validate_source_paths(work, [tmp_path / 'original.txt', None])


def test_atomic_corpus_ignores_fixed_temporary_symlink(tmp_path):
    source = tmp_path / 'source.txt'
    source.write_text('original')
    work = tmp_path / 'work'
    work.mkdir()
    (work / 'corpus.jsonl.tmp').symlink_to(source)
    prepare([record(source)], work, tokenizer())
    assert source.read_text() == 'original'
