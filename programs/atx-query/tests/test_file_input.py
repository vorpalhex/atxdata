from atx_query.sources import read_documents


def test_explicit_file_input_does_not_collect_neighboring_derivatives(tmp_path):
    original=tmp_path/'budget.pdf';original.write_bytes(b'%PDF-test fixture')
    (tmp_path/'budget.md').write_text('Derivative analysis must not be implicitly ingested')
    records=list(read_documents(original))
    assert len(records)==1 and records[0].path==original
    assert records[0].metadata['download_status']=='local'
