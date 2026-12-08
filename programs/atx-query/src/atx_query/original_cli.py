"""Operator-only publisher CLI; credentials are explicit and never discovered."""
import argparse
import os
from urllib.parse import urlsplit

import boto3
from botocore.config import Config
from .original_manifest import CORPUS


def arguments(argv=None):
    parser = argparse.ArgumentParser(description="Publish verified exact archived originals")
    for name in ("manifest", "catalog", "endpoint", "region", "bucket"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--corpus", action="append", required=True,
                        help="Configured public corpus label; repeat for multiple labels")
    parser.add_argument("--allow-insecure-test", action="store_true")
    parser.add_argument("--path-style", action="store_true")
    return parser.parse_args(argv)


def endpoint_shape(url):
    if url.username or url.password or url.query or url.fragment or url.path not in ("", "/"):
        raise ValueError("Invalid S3 endpoint")
    if not url.hostname:
        raise ValueError("Explicit S3 endpoint required")


def validate_endpoint(raw, insecure):
    url = urlsplit(raw)
    endpoint_shape(url)
    if url.scheme == "https":
        return
    if not (insecure and url.scheme == "http" and url.hostname in {"127.0.0.1", "localhost", "::1"}):
        raise ValueError("HTTPS required except explicitly allowed loopback tests")


def client(args):
    validate_endpoint(args.endpoint, args.allow_insecure_test)
    key = os.environ.get("ATX_ORIGINALS_WRITE_ACCESS_KEY_ID")
    secret = os.environ.get("ATX_ORIGINALS_WRITE_SECRET_ACCESS_KEY")
    if not key or not secret:
        raise ValueError("Explicit publisher credentials required")
    return boto3.client(
        "s3", endpoint_url=args.endpoint, region_name=args.region,
        aws_access_key_id=key, aws_secret_access_key=secret,
        config=Config(signature_version="s3v4", connect_timeout=10, read_timeout=120,
                      retries={"mode": "standard", "max_attempts": 3},
                      s3={"addressing_style": "path" if args.path_style else "virtual"}),
    )


def main(argv=None):
    from .originals import publish_manifest
    args = arguments(argv)
    try:
        if any(not CORPUS.fullmatch(value) for value in args.corpus):
            raise ValueError("Invalid configured corpus")
        s3 = client(args)
        try:
            count = publish_manifest(args.manifest, args.catalog, s3, args.bucket, set(args.corpus))
        finally:
            s3.close()
        print(f"Published {count} verified manifest records")
        return 0
    except Exception:
        # No credential values, provider diagnostics, local paths or source data.
        print("Original publication failed; catalog contains only previously verified records", file=__import__("sys").stderr)
        return 1
