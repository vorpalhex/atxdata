import json
import numpy as np
import pytest
from atx_query.corpus import file_hash
from atx_query.encoding import encode_corpus, ENCODER_MODEL, ENCODER_REVISION


class Encoder:
    def __init__(self): self.calls=0
    def get_sentence_embedding_dimension(self): return 4
    def encode(self,texts,**kwargs):
        self.calls+=1
        return np.array([[1,0,0,0] for _ in texts],dtype='float32')


def fixture(tmp_path):
    p=tmp_path/'corpus.jsonl';p.write_text(''.join(json.dumps({'body':str(i)})+'\n' for i in range(5)))
    (tmp_path/'manifest.json').write_text(json.dumps({'status':'prepared','input_id':'fixture',
      'corpus_sha256':file_hash(p),'counts':{'chunks':5},
      'tokenizer': {'model': ENCODER_MODEL, 'revision': ENCODER_REVISION, 'sha256': 'a' * 64}}))


def test_encoding_cache_verified_and_corruption_rebuilt(tmp_path):
    fixture(tmp_path);model=Encoder()
    first=encode_corpus(tmp_path,encoder_factory=lambda **kw:model,batch_size=2)
    assert model.calls==3 and first['rows']==5
    again=encode_corpus(tmp_path,encoder_factory=lambda **kw:model,batch_size=2)
    assert model.calls==3 and again['vector_sha256']==first['vector_sha256']
    (tmp_path/'vectors.npy').write_bytes(b'corrupt')
    encode_corpus(tmp_path,encoder_factory=lambda **kw:model,batch_size=2)
    assert model.calls==6


def test_changed_prepared_corpus_is_rejected(tmp_path):
    fixture(tmp_path)
    (tmp_path/'corpus.jsonl').write_text('{}\n')
    with pytest.raises(ValueError,match='hash'):
        encode_corpus(tmp_path,encoder_factory=lambda **kw:Encoder())
