import json

import pytest
from tokenizers import Tokenizer, models, pre_tokenizers

from atx_query.corpus import file_hash, prepare
from atx_query.sources import SourceRecord


def inputs(tmp_path):
    broken = tmp_path / 'broken.pdf'
    broken.write_bytes(b'%PDF-1.7\nnot a valid page tree\n%%EOF')
    good = tmp_path / 'good.txt'
    good.write_text('searchable retained text')
    records = [SourceRecord('broken', 'Broken', 'https://example.org/broken', 'pdf', (), path=broken),
               SourceRecord('good', 'Good', 'https://example.org/good', 'text', (), path=good)]
    records[0].metadata.update(original_document_id='sha256:' + file_hash(broken),
                               original_sha256=file_hash(broken), original_path=str(broken),
                               original_bytes=broken.stat().st_size)
    tok = Tokenizer(models.WordLevel({'[UNK]': 0}, unk_token='[UNK]'))
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    return records, tok, 'sha256:' + file_hash(broken)


def test_explicit_original_only_retains_original_and_no_fake_text(tmp_path):
    records, tok, key = inputs(tmp_path)
    work = tmp_path / 'runtime'
    with pytest.raises(ValueError, match='Source audit'):
        prepare(records, work, tok)
    assert json.loads((work / 'manifest.json').read_text())['counts']['extraction_error'] == 1
    manifest = prepare(records, work, tok, original_only={key: 'Approved exact original without text'})
    assert manifest['status'] == 'prepared'
    assert manifest['counts']['unique_files'] == 2
    assert manifest['counts']['original_only'] == 1
    assert manifest['original_captures'][0]['document_id'] == key
    assert manifest['original_only'] == {key: 'Approved exact original without text'}
    audit = [json.loads(line) for line in (work / 'audit.jsonl').read_text().splitlines()]
    row = next(row for row in audit if row['document_id'] == key)
    assert row['status'] == 'original_only'
    assert row['reason'] == manifest['original_only'][key]
    assert row['provenance'][0]['path'] == str(records[0].path)
    assert records[0].path is not None and records[0].path.is_file()
    assert key not in (work / 'corpus.jsonl').read_text()
    again = prepare(list(reversed(records)), work, tok, original_only=manifest['original_only'])
    assert again['input_id'] == manifest['input_id']
    changed = prepare(records, work, tok, original_only={key: 'Different approval'})
    assert changed['corpus_sha256'] == manifest['corpus_sha256']
    assert changed['input_id'] != manifest['input_id']


@pytest.mark.parametrize('selection', [
    {'sha256:' + '0' * 64: 'Approved'}, {'metadata:' + '0' * 64: 'Approved'},
    {'sha256:' + 'A' * 64: 'Approved'}, {'sha256:short': 'Approved'},
])
def test_unknown_or_nonfile_ids_refused_before_output(tmp_path, selection):
    records, tok, _ = inputs(tmp_path)
    work = tmp_path / 'absent'
    with pytest.raises(ValueError, match='[Oo]riginal-only'):
        prepare(records, work, tok, original_only=selection)
    assert not work.exists()


@pytest.mark.parametrize('reason', ['', '   ', 'x' * 501, None])
def test_invalid_reason_refused_before_output(tmp_path, reason):
    records, tok, key = inputs(tmp_path)
    work = tmp_path / 'absent'
    with pytest.raises(ValueError, match='reason'):
        prepare(records, work, tok, original_only={key: reason})
    assert not work.exists()


def test_unlisted_extraction_error_remains_fatal(tmp_path):
    records, tok, _ = inputs(tmp_path)
    good_id = 'sha256:' + file_hash(records[1].path)
    with pytest.raises(ValueError, match='Source audit'):
        prepare(records, tmp_path / 'runtime', tok, original_only={good_id: 'Approved'})


@pytest.mark.parametrize('fault', ['hash', 'symlink', 'missing', 'capture_size'])
def test_original_only_never_bypasses_integrity(tmp_path, fault):
    records, tok, key = inputs(tmp_path)
    record = records[0]
    assert record.path is not None
    if fault == 'hash':
        record.expected_sha256 = '0' * 64
    elif fault == 'symlink':
        link = tmp_path / 'link.pdf'
        link.symlink_to(record.path)
        record.path = link
    elif fault == 'missing':
        record.path.unlink()
    else:
        record.metadata.update(original_document_id=key, original_sha256=key[7:],
                               original_path=str(record.path), original_bytes=1)
    with pytest.raises(ValueError):
        prepare(records, tmp_path / 'runtime', tok, original_only={key: 'Approved'})


@pytest.mark.parametrize('fault', ['unknown', 'duplicate', 'nonfile', 'empty', 'long', 'uppercase'])
def test_cli_refuses_bad_exception_before_any_output(tmp_path, fault):
    from atx_query.ingest import main
    records, _, key = inputs(tmp_path)
    value = key + '=Approved'
    if fault == 'unknown':
        value = 'sha256:' + '0' * 64 + '=Approved'
    elif fault == 'nonfile':
        value = 'metadata:' + '0' * 64 + '=Approved'
    elif fault == 'empty':
        value = key + '= '
    elif fault == 'long':
        value = key + '=' + 'x' * 501
    elif fault == 'uppercase':
        value = key.upper() + '=Approved'
    work = tmp_path / 'absent'
    argv = ['prepare', '--work-dir', str(work), '--documents', str(records[0].path),
            '--original-only', value]
    if fault == 'duplicate':
        argv += ['--original-only', value]
    with pytest.raises(SystemExit) as exc:
        main(argv)
    assert exc.value.code == 2
    assert not work.exists()


def test_cli_passes_selected_exception_to_prepare(tmp_path, monkeypatch):
    from atx_query import ingest
    records, tok, key = inputs(tmp_path)
    monkeypatch.setattr(ingest, 'load_tokenizer', lambda *args: tok)
    work = tmp_path / 'runtime'
    assert ingest.main(['prepare', '--work-dir', str(work),
                        '--documents', str(records[0].path), '--documents', str(records[1].path),
                        '--original-only', key + '=Approved']) == 0
    assert json.loads((work / 'manifest.json').read_text())['original_only'] == {key: 'Approved'}
