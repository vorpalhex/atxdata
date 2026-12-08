"""Disposable loopback fixture ONLY. Does not read any archive or configure a live service."""
import argparse
import json
from pathlib import Path
from urllib.parse import urlsplit

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from atx_query.original_s3 import digest_stream


def fixture_client(endpoint):
    url = urlsplit(endpoint)
    if url.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("Fixture must use loopback")
    from atx_query.original_cli import validate_endpoint
    validate_endpoint(endpoint, True)
    return boto3.client("s3", endpoint_url=endpoint, region_name="us-east-1",
                        aws_access_key_id="atx-fixture-only",
                        aws_secret_access_key="atx-fixture-secret-not-for-production",
                        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}))


def bootstrap(s3):
    try:
        s3.create_bucket(Bucket="originals-fixture")
    except ClientError as error:
        if error.response["Error"]["Code"] != "BucketAlreadyOwnedByYou":
            raise
    s3.put_bucket_versioning(Bucket="originals-fixture", VersioningConfiguration={"Status": "Enabled"})
    assert s3.get_bucket_versioning(Bucket="originals-fixture")["Status"] == "Enabled"


def record(path):
    with path.open("rb") as stream:
        sha, _ = digest_stream(stream)
    return {"corpus": "fixture", "document_id": "sha256:" + sha, "sha256": sha,
            "path": str(path), "filename": path.name, "media_type": "application/octet-stream"}


def sources(work):
    work.mkdir(parents=True, exist_ok=True)
    small = work / "small.bin"
    small.write_bytes(b"\x00\xff\xfe exact fixture bytes\r\n\x00")
    large = work / "multipart.bin"
    with large.open("wb") as stream:
        for _ in range(17):
            stream.write(bytes(range(256)) * 4096)
    rows = [record(small), record(large), record(small)]
    manifest = work / "manifest.json"
    manifest.write_text(json.dumps({"version": 1, "records": rows}, indent=2))
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    s3 = fixture_client(args.endpoint)
    try:
        bootstrap(s3)
    finally:
        s3.close()
    print(sources(args.work.resolve()))


if __name__ == "__main__":
    main()
