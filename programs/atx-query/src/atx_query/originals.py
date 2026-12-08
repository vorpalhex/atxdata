"""Publish exact local archived bytes, then allowlist verified catalog membership."""
from pathlib import Path
from .original_catalog import catalog, publisher_lock, record_verified
from .original_manifest import load_manifest
from .original_s3 import publish_object


def publish_manifest(manifest, database, s3, bucket, corpora):
    records = load_manifest(manifest, corpora)
    database = Path(database).resolve()
    with publisher_lock(database), catalog(database) as conn:
        if s3.get_bucket_versioning(Bucket=bucket).get("Status") != "Enabled":
            raise ValueError("Bucket versioning must be enabled")
        for record in records:
            stored = conn.execute("SELECT object_key,bucket FROM originals WHERE sha256=?", (record.sha256,)).fetchone()
            if stored is not None and stored != (record.key, bucket):
                raise ValueError("Existing catalog storage identity mismatch")
            version, length = publish_object(s3, bucket, record)
            record_verified(conn, record, bucket, version, length)
    return len(records)


def main():
    from .original_cli import main as run
    return run()


if __name__ == "__main__":
    raise SystemExit(main())
