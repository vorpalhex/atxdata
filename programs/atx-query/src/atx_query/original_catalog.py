"""Schema v1. DELETE journal permits readers on read-only mounted directories."""
import sqlite3
from contextlib import contextmanager
from pathlib import Path
import fcntl

SCHEMA = """
CREATE TABLE originals (
 sha256 TEXT PRIMARY KEY, object_key TEXT NOT NULL, bucket TEXT NOT NULL,
 version_id TEXT NOT NULL, byte_length INTEGER NOT NULL,
 media_type TEXT NOT NULL, filename TEXT NOT NULL, verified_at TEXT NOT NULL
);
CREATE TABLE corpus_originals (
 corpus TEXT NOT NULL, sha256 TEXT NOT NULL REFERENCES originals(sha256),
 PRIMARY KEY (corpus, sha256)
);
PRAGMA user_version=1;
"""


@contextmanager
def publisher_lock(path: Path):
    # All publishers for this catalog must use this same permanent lock inode.
    with open(str(path) + ".publisher.lock", "a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


@contextmanager
def catalog(path: Path):
    conn = sqlite3.connect(path, timeout=30)
    try:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=DELETE")
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if version == 0:
            conn.executescript(SCHEMA)
        elif version != 1:
            raise ValueError("Unsupported original catalog schema")
        yield conn
    finally:
        conn.close()


def record_verified(conn, record, bucket, version, length):
    from datetime import datetime, timezone
    # No S3 calls inside this short atomic transaction.
    with conn:
        conn.execute(
            "INSERT INTO originals VALUES (?,?,?,?,?,?,?,?) "
            "ON CONFLICT(sha256) DO NOTHING",
            (record.sha256, record.key, bucket, version, length,
             record.media_type, record.filename, datetime.now(timezone.utc).isoformat()),
        )
        conn.execute("INSERT OR IGNORE INTO corpus_originals VALUES (?,?)",
                     (record.corpus, record.sha256))
