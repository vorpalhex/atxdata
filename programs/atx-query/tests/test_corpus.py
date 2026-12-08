import pytest
from types import SimpleNamespace
from tokenizers import Tokenizer, models, pre_tokenizers

from atx_query.corpus import chunk_pages, chunk_id


def tokenizer():
    tok = Tokenizer(models.WordLevel({'[UNK]': 0, **{f'w{i}': i+1 for i in range(100)}}, unk_token='[UNK]'))
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    return tok


def test_chunks_cover_tail_and_preserve_page_citations():
    pages = [(3, ' '.join(f'w{i}' for i in range(30))), (4, 'last page needle')]
    chunks = list(chunk_pages(pages, tokenizer(), max_tokens=8, overlap=2))
    assert chunks[-1]['body'] == 'last page needle'
    assert chunks[-1]['page'] == 4
    assert all(len(tokenizer().encode(c['body']).ids) <= 8 for c in chunks)
    for i in range(30):
        assert any(f'w{i}' in c['body'].split() for c in chunks)
    assert 'w6' in chunks[0]['body'].split() and 'w6' in chunks[1]['body'].split()


def test_chunks_preserve_table_layout_whitespace():
    text = '\n  Project\t       Award       Status\n  Sand Hill     $50,000,000  Cancelled\n\n'
    chunks = list(chunk_pages([(9, text)], tokenizer(), max_tokens=100, overlap=0))
    assert chunks == [{'page': 9, 'chunk_index': 0, 'body': text}]


@pytest.mark.parametrize('separator', ['\n    ', '\r\n\t', '\t  ', '\n\n  ', '\u00a0\u2003'])
def test_nonoverlapping_chunks_retain_whitespace_at_boundaries(separator):
    text = '  w0 w1' + separator + 'w2 w3' + separator + 'w4 w5  \n'
    chunks = list(chunk_pages([(2, text)], tokenizer(), max_tokens=2, overlap=0))
    assert ''.join(c['body'] for c in chunks) == text
    assert all(len(tokenizer().encode(c['body'], add_special_tokens=False).ids) <= 2
               for c in chunks)
    assert [c['chunk_index'] for c in chunks] == [0, 1, 2]


def test_overlapping_chunks_keep_row_indentation_and_columns():
    text = 'w0 w1\n    w2\tw3\n    w4 w5\n'
    chunks = list(chunk_pages([(4, text)], tokenizer(), max_tokens=4, overlap=2))
    assert chunks[0]['body'] == 'w0 w1\n    w2\tw3'
    assert chunks[1]['body'] == '\n    w2\tw3\n    w4 w5\n'
    assert all(c['page'] == 4 for c in chunks)


def test_wordpiece_boundary_rechecking_preserves_layout_and_token_budget():
    tok = Tokenizer(models.WordPiece(
        {'[UNK]': 0, 'a': 1, '##bcd': 2, 'b': 3, '##c': 4, '##d': 5},
        unk_token='[UNK]'))
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    text = '  abcd\t e\n    f  g\n'
    chunks = list(chunk_pages([(1, text)], tok, max_tokens=3, overlap=2))
    assert chunks[0]['body'] == '  abcd\t e'
    assert chunks[-1]['body'].endswith('f  g\n')
    assert all(len(tok.encode(c['body'], add_special_tokens=False).ids) <= 3
               for c in chunks)


def test_overlapping_normalizer_offsets_do_not_drop_unicode_characters():
    from tokenizers import normalizers
    tok = Tokenizer(models.WordPiece(
        {'[UNK]': 0, 'f': 1, '##f': 2, '##i': 3}, unk_token='[UNK]'))
    tok.normalizer = normalizers.NFKC()
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    text = '  \ufb03\t w0\n   w1\n'
    chunks = list(chunk_pages([(1, text)], tok, max_tokens=3, overlap=2))
    assert chunks[1]['body'] == '\ufb03'
    assert chunks[-1]['body'].endswith('w1\n')
    assert all(len(tok.encode(c['body'], add_special_tokens=False).ids) <= 3
               for c in chunks)


def test_unrepresentable_normalizer_unit_fails_instead_of_exceeding_budget():
    from tokenizers import normalizers
    tok = Tokenizer(models.WordPiece(
        {'[UNK]': 0, 'f': 1, '##f': 2, '##i': 3}, unk_token='[UNK]'))
    tok.normalizer = normalizers.NFKC()
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    with pytest.raises(ValueError, match='cannot represent a nonempty bounded chunk'):
        list(chunk_pages([(1, '\ufb03')], tok, max_tokens=2, overlap=0))


def test_special_tokens_do_not_spend_the_content_chunk_budget():
    from tokenizers import processors
    tok = tokenizer()
    tok.post_processor = processors.TemplateProcessing(
        single='[CLS] $A [SEP]', special_tokens=[('[CLS]', 101), ('[SEP]', 102)])
    text = 'w0\tw1\n   w2\n'
    chunks = list(chunk_pages([(1, text)], tok, max_tokens=1, overlap=0))
    assert len(chunks) == 3
    assert ''.join(c['body'] for c in chunks) == text
    assert all(len(tok.encode(c['body'], add_special_tokens=False).ids) == 1
               for c in chunks)


def test_unrepresentable_later_unit_never_emits_an_empty_chunk():
    from tokenizers import normalizers
    tok = Tokenizer(models.WordPiece(
        {'[UNK]': 0, 'f': 1, '##f': 2, '##i': 3}, unk_token='[UNK]'))
    tok.normalizer = normalizers.NFKC()
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    chunks = chunk_pages([(1, 'w0 \ufb03')], tok, max_tokens=2, overlap=0)
    assert next(chunks)['body'] == 'w0'
    with pytest.raises(ValueError, match='cannot represent a nonempty bounded chunk'):
        next(chunks)


def test_blank_pages_and_nul_sanitation_remain_safe():
    chunks = list(chunk_pages([(1, ' \t\n'), (2, '  w0\x00\t w1\n')], tokenizer(),
                             max_tokens=4, overlap=0))
    assert chunks == [{'page': 2, 'chunk_index': 0, 'body': '  w0\t w1\n'}]


def test_ids_are_stable_order_independent_and_content_sensitive():
    chunk = {'page': 1, 'chunk_index': 0, 'body': 'budget grants'}
    assert chunk_id('doc-a', chunk) == chunk_id('doc-a', chunk)
    assert 0 < chunk_id('doc-a', chunk) < 2**63
    assert chunk_id('doc-a', chunk) != chunk_id('doc-b', chunk)
    assert chunk_id('doc-a', chunk) != chunk_id('doc-a', {**chunk, 'body': 'changed'})


@pytest.mark.parametrize('size,overlap', [(0,0),(8,8),(8,-1)])
def test_invalid_chunk_windows_rejected(size, overlap):
    with pytest.raises(ValueError):
        list(chunk_pages([(1,'x')], tokenizer(), max_tokens=size, overlap=overlap))


def record(path, date=20260101, key='source'):
    return SimpleNamespace(path=path, key=key, title='Title', source_url='https://example.org/doc',
                           kind='attachment', meeting_dates=(date,), text=None,
                           expected_sha256=None, metadata={})


def test_prepare_dedupes_bytes_retains_all_dates_and_is_repeatable(tmp_path):
    import json
    from atx_query.corpus import prepare
    p=tmp_path/'one.txt';p.write_text('w0 w1 w2 w3 w4 w5 w6 w7 w8 tail')
    q=tmp_path/'two.txt';q.write_bytes(p.read_bytes())
    work=tmp_path/'work';calls=[]
    def extract(path):
        calls.append(path)
        return [(1,path.read_text())]
    records=[record(p),record(q,20260201,'source2')]
    first=prepare(records,work,tokenizer(),max_tokens=8,overlap=2,extractor=extract)
    second=prepare(reversed(records),work,tokenizer(),max_tokens=8,overlap=2,extractor=extract)
    assert first['input_id']==second['input_id']
    assert first['counts']['unique_files']==1 and first['counts']['duplicate_file_references']==1
    assert len(calls)==1
    rows=[json.loads(s) for s in (work/'corpus.jsonl').read_text().splitlines()]
    assert rows[0]['meeting_dates']==[20260101,20260201]
    assert len(rows[0]['provenance'])==2
    assert any('tail' in r['body'] for r in rows)


def test_prepare_preserves_cached_layout_and_versions_new_chunk_policy(tmp_path):
    import json
    from atx_query.corpus import prepare
    text = '  Heading\tAmount\n  Grant\t\t$50,000,000\n\n'
    source = tmp_path / 'layout.txt'
    source.write_text(text)
    calls = []

    def extract(path):
        calls.append(path)
        return [(3, path.read_text())]

    work = tmp_path / 'work'
    first = prepare([record(source)], work, tokenizer(), extractor=extract)
    second = prepare([record(source)], work, tokenizer(), extractor=extract)
    row = json.loads((work / 'corpus.jsonl').read_text())
    assert row['body'] == text
    assert row['page'] == 3
    assert len(calls) == 1
    assert first['input_id'] == second['input_id']
    assert second['chunking']['version'] == 'wordpiece-pages-layout-v2'


def test_prepare_explicit_local_document_source_is_not_skipped(tmp_path):
    from atx_query.sources import read_documents
    from atx_query.corpus import prepare
    source=tmp_path/'source';source.mkdir();(source/'original.txt').write_text('budget grants')
    manifest=prepare(read_documents(source),tmp_path/'work',tokenizer(),
                     extractor=lambda p:[(1,p.read_text())])
    assert manifest['counts']['chunks']==1
    assert manifest['counts'].get('not_downloaded',0)==0


def test_duplicate_local_copy_keeps_public_source_as_canonical(tmp_path):
    import json
    from atx_query.corpus import prepare
    source=tmp_path/'source.txt';source.write_text('budget grants')
    local=record(source,key='file:local');local.source_url=source.as_uri()
    public=record(source,key='legistar:remote')
    prepare([local,public],tmp_path/'work',tokenizer(),extractor=lambda p:[(1,p.read_text())])
    row=json.loads((tmp_path/'work'/'corpus.jsonl').read_text().splitlines()[0])
    assert row['source_url']=='https://example.org/doc'
    assert len(row['provenance'])==2


def test_prepare_missing_or_hash_mismatched_sources_fail_with_audit(tmp_path):
    import json
    from atx_query.corpus import prepare
    work=tmp_path/'work'
    with pytest.raises(ValueError,match='audit'):
        prepare([record(tmp_path/'missing.txt')],work,tokenizer(),extractor=lambda p:[])
    assert json.loads((work/'manifest.json').read_text())['status']=='failed'
    assert 'missing_file' in (work/'audit.jsonl').read_text()
    p=tmp_path/'wrong.txt';p.write_text('content')
    r=record(p);r.expected_sha256='0'*64
    with pytest.raises(ValueError,match='audit'):
        prepare([r],work,tokenizer(),extractor=lambda p:[])
    assert 'hash_mismatch' in (work/'audit.jsonl').read_text()

