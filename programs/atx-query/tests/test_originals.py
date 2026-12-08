"""Offline S3 boundary fixture; actual provider acceptance is a separate gate."""
import hashlib
import io
import json
import sqlite3
from pathlib import Path

import pytest
from botocore.exceptions import ClientError

from atx_query.originals import publish_manifest


class S3Fixture:
    def __init__(self):
        self.objects = {}
        self.puts = 0
        self.gets = []
        self.corrupt = False

    def get_bucket_versioning(self, **kw):
        return {"Status": "Enabled"}

    def head_object(self, *, Bucket, Key):
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "404"}}, "HeadObject")
        body, version = self.objects[Key]
        return {"VersionId": version, "ContentLength": len(body)}

    def put_object(self, *, Bucket, Key, Body, IfNoneMatch, **kw):
        assert IfNoneMatch == "*"
        assert Key not in self.objects
        self.puts += 1
        self.objects[Key] = (Body.read(), "fixture-version-1")
        return {"VersionId": "fixture-version-1"}

    def get_object(self, *, Bucket, Key, VersionId):
        body, version = self.objects[Key]
        assert VersionId == version
        self.gets.append(VersionId)
        if self.corrupt:
            body = body[:-1]
        return {"Body": io.BytesIO(body), "VersionId": version, "ContentLength": len(body)}

    def close(self):
        pass


def manifest(tmp_path, data=b"\x00\xff original\r\n", corpus="public"):
    source = tmp_path / "source.bin"
    source.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()
    record = {"corpus": corpus, "document_id": "sha256:" + sha, "sha256": sha,
              "path": str(source), "filename": "source.bin"}
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps({"version": 1, "records": [record]}))
    return path, sha


def test_publishes_verified_binary_and_reuses_exact_duplicate(tmp_path):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    with sqlite3.connect(db) as conn:
        assert conn.execute("pragma user_version").fetchone() == (1,)
        assert conn.execute("pragma journal_mode").fetchone() == ("delete",)
        row = conn.execute("select sha256,object_key,version_id,byte_length from originals").fetchone()
        assert row == (sha, f"originals/sha256/{sha[:2]}/{sha}", "fixture-version-1", 13)
        assert conn.execute("select * from corpus_originals").fetchall() == [("public", sha)]
    assert s3.puts == 1
    assert s3.gets == ["fixture-version-1", "fixture-version-1"]


class MultipartFixture(S3Fixture):
    def __init__(self):
        super().__init__()
        self.parts = []
        self.aborted = False
        self.fail_part = False

    def create_multipart_upload(self, **kw):
        return {"UploadId": "fixture-upload"}

    def upload_part(self, Body, PartNumber, **kw):
        assert len(Body) <= 8 * 1024 * 1024
        assert PartNumber == len(self.parts) + 1
        if self.fail_part:
            raise RuntimeError("upload interrupted")
        self.parts.append(Body)
        return {"ETag": f"part-{PartNumber}"}

    def complete_multipart_upload(self, Key, IfNoneMatch, **kw):
        assert IfNoneMatch == "*"
        assert Key not in self.objects
        assert kw["MultipartUpload"]["Parts"] == [
            {"PartNumber": n, "ETag": f"part-{n}"} for n in range(1, len(self.parts) + 1)
        ]
        self.objects[Key] = (b"".join(self.parts), "multipart-version")
        self.puts += 1
        return {"VersionId": "multipart-version"}

    def abort_multipart_upload(self, **kw):
        self.aborted = True
        self.parts.clear()


def test_large_binary_uses_bounded_multipart_and_pinned_readback(tmp_path):
    data = bytes(range(256)) * (70 * 1024)
    path, sha = manifest(tmp_path, data)
    s3 = MultipartFixture()
    publish_manifest(path, tmp_path / "catalog.sqlite", s3, "fixture-bucket", {"public"})
    assert len(s3.parts) == 3
    assert s3.gets == ["multipart-version"]
    assert s3.objects[f"originals/sha256/{sha[:2]}/{sha}"][0] == data


def test_cli_exposes_explicit_manifest_and_no_implicit_credentials():
    import subprocess
    import sys
    result = subprocess.run([sys.executable, "-m", "atx_query.originals", "--help"],
                            capture_output=True, text=True)
    assert result.returncode == 0
    assert "--manifest" in result.stdout
    assert "--allow-insecure-test" in result.stdout


def test_existing_catalog_cannot_silently_change_storage_bucket(tmp_path):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    with pytest.raises(ValueError, match="catalog"):
        publish_manifest(path, db, s3, "different-bucket", {"public"})


def row_count(db):
    with sqlite3.connect(db) as conn:
        return conn.execute("SELECT count(*) FROM corpus_originals").fetchone()[0]


def test_failed_get_is_not_servable_and_retry_reuses_unpublished_object(tmp_path):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    s3.corrupt = True
    with pytest.raises(ValueError, match="integrity"):
        publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert row_count(db) == 0
    s3.corrupt = False
    publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert row_count(db) == 1
    assert s3.puts == 1


def test_mismatched_existing_object_aborts_without_overwrite(tmp_path):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    s3.objects[f"originals/sha256/{sha[:2]}/{sha}"] = (b"wrong bytes", "wrong-version")
    with pytest.raises(ValueError, match="integrity"):
        publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert s3.puts == 0
    assert row_count(db) == 0


def test_upload_source_toctou_is_caught_by_readback(tmp_path):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    original = s3.put_object
    def tampered(**kw):
        (tmp_path / "source.bin").write_bytes(b"tampered after preflight")
        return original(**kw)
    s3.put_object = tampered
    with pytest.raises(ValueError, match="integrity"):
        publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert row_count(db) == 0


def test_interrupted_multipart_aborts_and_retry_publishes(tmp_path):
    path, sha = manifest(tmp_path, b"x" * (9 * 1024 * 1024))
    db = tmp_path / "catalog.sqlite"
    s3 = MultipartFixture()
    s3.fail_part = True
    with pytest.raises(RuntimeError, match="interrupted"):
        publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert s3.aborted
    assert row_count(db) == 0
    s3.fail_part = False
    publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert row_count(db) == 1
    assert s3.puts == 1


def test_network_readback_has_no_sqlite_write_transaction(tmp_path):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    get = s3.get_object
    def checked(**kw):
        with sqlite3.connect(db, timeout=0) as other:
            other.execute("BEGIN IMMEDIATE")
            other.rollback()
        return get(**kw)
    s3.get_object = checked
    publish_manifest(path, db, s3, "fixture-bucket", {"public"})


def test_single_publisher_lock_rejects_a_second_writer(tmp_path):
    from atx_query.original_catalog import publisher_lock
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    with publisher_lock(db):
        with pytest.raises(BlockingIOError):
            publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert not s3.objects


@pytest.mark.parametrize("status", [None, "Suspended"])
def test_versioning_required_before_upload(tmp_path, status):
    path, sha = manifest(tmp_path)
    s3 = S3Fixture()
    s3.get_bucket_versioning = lambda **kw: {"Status": status}
    with pytest.raises(ValueError, match="versioning"):
        publish_manifest(path, tmp_path / "catalog.sqlite", s3, "fixture-bucket", {"public"})
    assert not s3.objects


@pytest.mark.parametrize("version", [None, "null", ""])
def test_null_version_upload_is_never_published(tmp_path, version):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    put = s3.put_object
    def unversioned(**kw):
        put(**kw)
        return {"VersionId": version}
    s3.put_object = unversioned
    with pytest.raises(ValueError, match="versioned"):
        publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert row_count(db) == 0


def test_duplicate_content_can_be_allowlisted_without_searchable_metadata(tmp_path):
    path, sha = manifest(tmp_path)
    raw = json.loads(path.read_text())
    raw["records"].append({**raw["records"][0], "corpus": "unsearchable"})
    path.write_text(json.dumps(raw))
    s3 = S3Fixture()
    db = tmp_path / "catalog.sqlite"
    publish_manifest(path, db, s3, "fixture-bucket", {"public", "unsearchable"})
    assert s3.puts == 1
    assert row_count(db) == 2


@pytest.mark.parametrize("change", [
    {"sha256": "A" * 64}, {"document_id": "metadata:" + "a" * 64},
    {"document_id": "sha256:" + "b" * 64}, {"corpus": "Unknown"},
    {"corpus": "other"}, {"filename": "../escape.pdf"},
    {"filename": "evil\r\nheader.pdf"}, {"filename": 'quote".pdf'},
])
def test_manifest_boundary_fails_before_s3(tmp_path, change):
    path, sha = manifest(tmp_path)
    raw = json.loads(path.read_text())
    raw["records"][0].update(change)
    path.write_text(json.dumps(raw))
    s3 = S3Fixture()
    with pytest.raises(ValueError):
        publish_manifest(path, tmp_path / "catalog.sqlite", s3, "fixture-bucket", {"public"})
    assert s3.puts == 0


def test_wrong_source_sha_prevents_any_upload(tmp_path):
    path, sha = manifest(tmp_path)
    (tmp_path / "source.bin").write_bytes(b"not original")
    s3 = S3Fixture()
    with pytest.raises(ValueError, match="Source SHA256"):
        publish_manifest(path, tmp_path / "catalog.sqlite", s3, "fixture-bucket", {"public"})
    assert s3.puts == 0


def test_get_declared_length_must_match_verified_stream(tmp_path):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    s3 = S3Fixture()
    get = s3.get_object
    def inconsistent(**kw):
        response = get(**kw)
        response["ContentLength"] += 1
        return response
    s3.get_object = inconsistent
    with pytest.raises(ValueError, match="integrity"):
        publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert row_count(db) == 0


def test_publisher_lock_cannot_be_bypassed_by_catalog_symlink(tmp_path):
    from atx_query.original_catalog import catalog, publisher_lock
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    with catalog(db):
        pass
    alias = tmp_path / "alias.sqlite"
    alias.symlink_to(db)
    with publisher_lock(db):
        with pytest.raises(BlockingIOError):
            publish_manifest(path, alias, S3Fixture(), "fixture-bucket", {"public"})


def test_exact_part_threshold_uses_multipart(tmp_path):
    path, sha = manifest(tmp_path, b"x" * (8 * 1024 * 1024))
    s3 = MultipartFixture()
    publish_manifest(path, tmp_path / "catalog.sqlite", s3, "fixture-bucket", {"public"})
    assert len(s3.parts) == 1


@pytest.mark.parametrize("raw", [
    {"version": 2, "records": []}, {"version": 1, "records": {}},
    {"version": True, "records": []},
])
def test_manifest_version_and_records_are_strict(tmp_path, raw):
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps(raw))
    with pytest.raises(ValueError):
        publish_manifest(path, tmp_path / "catalog.sqlite", S3Fixture(), "fixture-bucket", {"public"})


def test_nonstring_sha_is_rejected_as_invalid_manifest(tmp_path):
    path, _ = manifest(tmp_path)
    raw = json.loads(path.read_text())
    raw["records"][0]["sha256"] = 123
    path.write_text(json.dumps(raw))
    with pytest.raises(ValueError):
        publish_manifest(path, tmp_path / "catalog.sqlite", S3Fixture(), "fixture-bucket", {"public"})


@pytest.mark.parametrize("version", ["bad\r\nversion", "x" * 1025, "nonascii-\u00e9"])
def test_publisher_version_must_be_compatible_with_readonly_reader(version):
    from atx_query.original_s3 import version_id
    with pytest.raises(ValueError):
        version_id({"VersionId": version})


@pytest.mark.parametrize("existing", [True, False], ids=["existing-object", "uploaded-readback"])
@pytest.mark.parametrize("encoding", ["gzip", "br", "identity", " ", False])
def test_encoded_exact_version_is_never_published_or_silently_rewritten(tmp_path, existing, encoding):
    path, sha = manifest(tmp_path)
    db = tmp_path / "catalog.sqlite"
    key = f"originals/sha256/{sha[:2]}/{sha}"
    data = (tmp_path / "source.bin").read_bytes()
    s3 = S3Fixture()
    if existing:
        s3.objects[key] = (data, "encoded-existing-version")
    get = s3.get_object
    bodies = []
    def encoded_get(**kw):
        response = get(**kw)
        response["ContentEncoding"] = encoding
        bodies.append(response["Body"])
        return response
    s3.get_object = encoded_get
    with pytest.raises(ValueError, match="ContentEncoding"):
        publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert row_count(db) == 0
    assert s3.puts == (0 if existing else 1)
    expected_version = "encoded-existing-version" if existing else "fixture-version-1"
    assert s3.gets == [expected_version]
    assert s3.objects == {key: (data, expected_version)}
    assert bodies and all(body.closed for body in bodies)


@pytest.mark.parametrize("encoding", [None, ""])
def test_only_absent_none_or_empty_content_encoding_is_compatible(tmp_path, encoding):
    path, sha = manifest(tmp_path)
    s3 = S3Fixture()
    get = s3.get_object
    bodies = []
    def unencoded_get(**kw):
        response = get(**kw)
        response["ContentEncoding"] = encoding
        bodies.append(response["Body"])
        return response
    s3.get_object = unencoded_get
    db = tmp_path / "catalog.sqlite"
    publish_manifest(path, db, s3, "fixture-bucket", {"public"})
    assert row_count(db) == 1
    assert bodies and all(body.closed for body in bodies)
