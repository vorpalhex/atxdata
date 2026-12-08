"""Opt-in real Docker/model integration; never touches the default project/corpus."""
import json
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace
import uuid
from unittest.mock import patch
import pytest
from atx_query.corpus import prepare
from atx_query.encoding import ENCODER_MODEL, ENCODER_REVISION, load_tokenizer, encode_corpus
from atx_query.manticore import Manticore, index_corpus

pytestmark = pytest.mark.skipif(os.environ.get('ATX_QUERY_DOCKER_TESTS') != '1',
                                reason='Set ATX_QUERY_DOCKER_TESTS=1 for real Docker/model integration')
ROOT = Path(__file__).resolve().parents[1]


def test_snapshot_publication_resume_and_unchanged_rerun(tmp_path):
    project = 'atx-query-ingest-test-' + uuid.uuid4().hex[:12]
    env = {**os.environ, 'MANTICORE_HTTP_PORT':'0', 'MANTICORE_MEMORY':'1g','MANTICORE_CPUS':'1'}
    base = ['docker','compose','-p',project,'-f',str(ROOT/'compose.yaml')]
    def compose(*args):
        return subprocess.check_output(base+list(args),env=env,cwd=ROOT,text=True).strip()
    try:
        compose('up','--detach','--wait','--wait-timeout','90')
        port=compose('port','manticore','9308').rsplit(':',1)[1]
        url=f'http://127.0.0.1:{port}'
        tokenizer=load_tokenizer(tmp_path)
        def stage(text):
            records=[SimpleNamespace(key='fixture',title='Test fixture',source_url='https://example.org/fixture',
              kind='metadata',meeting_dates=(20260101,20260201),path=None,text=text,
              expected_sha256=None,metadata={})]
            prepare(records,tmp_path,tokenizer,extractor=lambda p:[],
                    model_identity={'model':ENCODER_MODEL,'revision':ENCODER_REVISION})
            encode_corpus(tmp_path)
        stage('Austin approved nonprofit grants for public health.')
        first=index_corpus(tmp_path,url,table='documents')
        assert index_corpus(tmp_path,url,table='documents')['reused_snapshot']
        with Manticore(url) as c:
            assert c.sql("SELECT id FROM documents WHERE MATCH('grants')")
            assert c.sql("SELECT id,knn_dist() FROM documents WHERE knn(embedding,'public health nonprofit funding') LIMIT 1")
            assert c.sql('SELECT id FROM documents WHERE meeting_dates=20260201')
        stage('Austin approved street maintenance and road repairs.')
        original=Manticore.bulk
        def fail_upload(self,operations):
            if 'body' in operations[0].get('replace',{}).get('doc',{}):
                raise RuntimeError('Injected upload failure')
            return original(self,operations)
        with patch.object(Manticore,'bulk',fail_upload):
            with pytest.raises(RuntimeError,match='Injected'):
                index_corpus(tmp_path,url,table='documents')
        with Manticore(url) as c:
            assert c.sql("SELECT id FROM documents WHERE MATCH('grants')")
        second=index_corpus(tmp_path,url,table='documents')
        assert second['snapshot']!=first['snapshot']
        with Manticore(url) as c:
            assert not c.sql("SELECT id FROM documents WHERE MATCH('grants')")
            assert c.sql("SELECT id FROM documents WHERE MATCH('repairs')")
            assert c.count(first['snapshot'])==1
            assert c.count(second['snapshot'])==1
        print('Real embeddings, native semantic compatibility, failed-build isolation, alias switch and idempotence passed.')
    finally:
        compose('down','--volumes','--timeout','30')
