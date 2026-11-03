import hashlib
import json

import pytest

from atx_query.corpus import prepare
from test_corpus import record, tokenizer


@pytest.mark.parametrize('corruption', ['pages', 'malformed', 'structure', 'sha', 'extractor'])
def test_invalid_cache_reextracts_original_with_audit(tmp_path, corruption):
    source = tmp_path / 'source.txt'
    source.write_text('authentic source text')
    work = tmp_path / 'work'
    calls = []
    def extract(path):
        calls.append(path)
        return [(1, path.read_text())]
    prepare([record(source)], work, tokenizer(), extractor=extract)
    cache = next((work / 'extracted').glob('*.json'))
    value = json.loads(cache.read_text())
    if corruption == 'pages':
        value['pages'] = [[1, 'substituted malicious text']]
    elif corruption == 'structure':
        value['pages'] = [['not a page number', {'bad': 'text'}]]
    elif corruption == 'sha':
        value['source_sha256'] = '0' * 64
    elif corruption == 'extractor':
        value['extractor_identity'] = 'obsolete implementation'
    cache.write_text('{' if corruption == 'malformed' else json.dumps(value))
    prepare([record(source)], work, tokenizer(), extractor=extract)
    assert len(calls) == 2
    rows = [json.loads(line) for line in (work / 'corpus.jsonl').read_text().splitlines()]
    assert [row['body'] for row in rows] == ['authentic source text']
    assert 'cache_invalid' in (work / 'audit.jsonl').read_text()
    assert source.read_text() == 'authentic source text'


def test_extractor_implementation_change_invalidates_cache(tmp_path):
    source = tmp_path / 'source.txt'
    source.write_text('original')
    work = tmp_path / 'work'
    prepare([record(source)], work, tokenizer(), extractor=lambda p: [(1, 'first')])
    prepare([record(source)], work, tokenizer(), extractor=lambda p: [(1, 'second')])
    assert json.loads((work / 'corpus.jsonl').read_text())['body'] == 'second'


def test_prepare_tokenizer_identity_is_persisted_and_affects_input_id(tmp_path):
    source = tmp_path / 'source.txt'
    source.write_text('original')
    tok = tokenizer()
    identity = {'model': 'example/model', 'revision': 'a' * 40}
    first = prepare([record(source)], tmp_path / 'work', tok, model_identity=identity)
    assert first['tokenizer'] == {**identity, 'sha256': hashlib.sha256(tok.to_str().encode()).hexdigest()}
    second = prepare([record(source)], tmp_path / 'work', tok,
                     model_identity={**identity, 'revision': 'b' * 40})
    assert second['input_id'] != first['input_id']
    tok.add_tokens(['added'])
    third = prepare([record(source)], tmp_path / 'work', tok, model_identity=identity)
    assert third['input_id'] != first['input_id']
