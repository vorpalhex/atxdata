from types import SimpleNamespace

import pytest
from atx_query import original_cli
from test_originals import S3Fixture, manifest


def args(**extra):
    return SimpleNamespace(endpoint="https://s3.example.invalid", region="us-east-1",
                           allow_insecure_test=False, path_style=False, **extra)


@pytest.mark.parametrize("endpoint,insecure", [
    ("https://s3.example.invalid", False), ("http://127.0.0.1:55000", True),
    ("http://localhost:55000", True), ("http://[::1]:55000", True),
])
def test_explicit_secure_or_loopback_test_endpoint(endpoint, insecure):
    original_cli.validate_endpoint(endpoint, insecure)


@pytest.mark.parametrize("endpoint", [
    "http://s3.example.invalid", "http://127.0.0.1:55000", "file:///private",
    "https://user:secret@s3.invalid", "https://s3.invalid/path", "https://s3.invalid/?secret=1",
    "https://user@s3.invalid",
    "https://s3.invalid/#fragment", "https://", "https://[invalid",
])
def test_unsafe_endpoint_rejected(endpoint):
    with pytest.raises(ValueError):
        original_cli.validate_endpoint(endpoint, False)


def test_client_requires_explicit_publisher_credentials(monkeypatch):
    monkeypatch.delenv("ATX_ORIGINALS_WRITE_ACCESS_KEY_ID", raising=False)
    monkeypatch.delenv("ATX_ORIGINALS_WRITE_SECRET_ACCESS_KEY", raising=False)
    with pytest.raises(ValueError, match="credentials"):
        original_cli.client(args())
    monkeypatch.setenv("ATX_ORIGINALS_WRITE_ACCESS_KEY_ID", "fixture-writer")
    monkeypatch.setenv("ATX_ORIGINALS_WRITE_SECRET_ACCESS_KEY", "fixture-writer-secret")
    s3 = original_cli.client(args())
    try:
        assert s3.meta.endpoint_url == "https://s3.example.invalid"
        assert s3.meta.config.signature_version == "s3v4"
        assert s3.meta.config.s3["addressing_style"] == "virtual"
        assert s3._request_signer._credentials.access_key == "fixture-writer"
    finally:
        s3.close()


def test_main_operator_success_and_failure_are_sanitized(tmp_path, monkeypatch, capsys):
    path, sha = manifest(tmp_path)
    s3 = S3Fixture()
    s3.close = lambda: None
    monkeypatch.setattr(original_cli, "client", lambda args: s3)
    argv = ["--manifest", str(path), "--catalog", str(tmp_path / "catalog.sqlite"),
            "--corpus", "public", "--endpoint", "https://s3.invalid", "--region", "us-east-1",
            "--bucket", "fixture-bucket"]
    assert original_cli.main(argv) == 0
    assert capsys.readouterr().out == "Published 1 verified manifest records\n"
    assert original_cli.main(argv + ["--corpus", "INVALID"]) == 1
    assert "INVALID" not in capsys.readouterr().err
    def failure(args):
        raise RuntimeError("private-bucket credential-secret /private/source")
    monkeypatch.setattr(original_cli, "client", failure)
    assert original_cli.main(argv) == 1
    output = capsys.readouterr().err
    assert "Original publication failed" in output
    assert "credential-secret" not in output
    assert "/private" not in output
    from atx_query import originals
    monkeypatch.setattr("sys.argv", ["atx-query-originals", *argv])
    assert originals.main() == 1


@pytest.mark.parametrize("missing", ["manifest", "catalog", "endpoint", "region", "bucket", "corpus"])
def test_cli_administrative_arguments_are_required(missing):
    argv = []
    for name in ("manifest", "catalog", "endpoint", "region", "bucket", "corpus"):
        if name != missing:
            argv += ["--" + name, "fixture"]
    with pytest.raises(SystemExit) as error:
        original_cli.arguments(argv)
    assert error.value.code == 2


@pytest.mark.parametrize("missing", ["ATX_ORIGINALS_WRITE_ACCESS_KEY_ID", "ATX_ORIGINALS_WRITE_SECRET_ACCESS_KEY"])
def test_each_explicit_credential_is_required(monkeypatch, missing):
    monkeypatch.setenv("ATX_ORIGINALS_WRITE_ACCESS_KEY_ID", "fixture-writer")
    monkeypatch.setenv("ATX_ORIGINALS_WRITE_SECRET_ACCESS_KEY", "fixture-writer-secret")
    monkeypatch.delenv(missing)
    with pytest.raises(ValueError, match="credentials"):
        original_cli.client(args())
