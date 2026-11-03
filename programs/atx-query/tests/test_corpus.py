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

