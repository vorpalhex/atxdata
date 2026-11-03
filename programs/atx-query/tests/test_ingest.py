import pytest
from atx_query.ingest import main, work_lock, path_map


def test_help_is_offline_and_has_explicit_phases(capsys):
    with pytest.raises(SystemExit) as e:main(['--help'])
    assert e.value.code==0
    output=capsys.readouterr().out
    assert all(word in output for word in ['prepare','encode','index','ingest'])


def test_no_sources_fails_before_creating_output(tmp_path):
    target=tmp_path/'not-created'
    with pytest.raises(SystemExit) as e:main(['ingest','--work-dir',str(target)])
    assert e.value.code==2 and not target.exists()


def test_work_directory_lock_prevents_overlapping_writers(tmp_path):
    with work_lock(tmp_path):
        with pytest.raises(RuntimeError,match='locked'):
            with work_lock(tmp_path):pass
    with work_lock(tmp_path):pass


def test_index_phase_rejects_ignored_source_flags(tmp_path):
    target=tmp_path/'not-created'
    with pytest.raises(SystemExit) as e:
        main(['index','--work-dir',str(target),'--documents',str(tmp_path/'originals')])
    assert e.value.code==2 and not target.exists()


def test_path_maps_are_explicit_and_checked():
    old,new=path_map('/old/archive=/new/archive')
    assert str(old)=='/old/archive' and str(new)=='/new/archive'
    with pytest.raises(Exception):path_map('/missing-equals')
