"""Exercise recipe packaging locally without claiming provider acceptance."""
import importlib.util
import json
from pathlib import Path
import pytest

spec = importlib.util.spec_from_file_location("original_fixture_prepare", Path(__file__).parents[1] / "originals-local/prepare.py")
assert spec is not None and spec.loader is not None
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


def test_fixture_sources_repeatably_generate_multipart_and_duplicate_manifest(tmp_path):
    work = tmp_path / "nested" / "fixture"
    first = prepare.sources(work)
    first_text = first.read_text()
    manifest = json.loads(first_text)
    assert manifest["version"] == 1
    assert len(manifest["records"]) == 3
    assert manifest["records"][0] == manifest["records"][2]
    large = Path(manifest["records"][1]["path"])
    assert large.stat().st_size > 16 * 1024 * 1024
    assert prepare.sources(work).read_text() == first_text


def test_fixture_never_uses_a_nonloopback_provider():
    with pytest.raises(ValueError, match="loopback"):
        prepare.fixture_client("https://live.invalid")
    s3 = prepare.fixture_client("http://127.0.0.1:55000")
    assert s3._request_signer._credentials.access_key == "atx-fixture-only"
    s3.close()


def test_recipe_bootstrap_and_main_with_explicit_offline_boundary(tmp_path, monkeypatch, capsys):
    from botocore.exceptions import ClientError
    class LocalFixture:
        def __init__(self): self.enabled = False
        def create_bucket(self, **kw):
            raise ClientError({"Error": {"Code": "BucketAlreadyOwnedByYou"}}, "CreateBucket")
        def put_bucket_versioning(self, **kw):
            assert kw["VersioningConfiguration"]["Status"] == "Enabled"
            self.enabled = True
        def get_bucket_versioning(self, **kw):
            return {"Status": "Enabled" if self.enabled else "Suspended"}
        def close(self): pass
    fixture = LocalFixture()
    prepare.bootstrap(fixture)
    assert fixture.enabled
    monkeypatch.setattr(prepare, "fixture_client", lambda endpoint: fixture)
    monkeypatch.setattr("sys.argv", ["prepare.py", "--endpoint", "http://127.0.0.1:55000", "--work", str(tmp_path)])
    prepare.main()
    assert str(tmp_path / "manifest.json") in capsys.readouterr().out


@pytest.mark.parametrize("missing", ["endpoint", "work"])
def test_prepare_requires_explicit_target_and_workdir(monkeypatch, missing):
    other = "endpoint" if missing == "work" else "work"
    monkeypatch.setattr("sys.argv", ["prepare.py", "--" + other, "fixture"])
    with pytest.raises(SystemExit) as error:
        prepare.main()
    assert error.value.code == 2
