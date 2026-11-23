"""Explicit administrative input only; never discover files or fetch source URLs."""
import json
import re
from dataclasses import dataclass
from pathlib import Path

SHA = re.compile(r"[a-f0-9]{64}\Z")
CORPUS = re.compile(r"[a-z][a-z0-9_]{0,31}\Z")
FILENAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._ -]{0,127}\Z")
MEDIA_TYPES = frozenset({
    "application/octet-stream", "application/pdf", "text/plain", "text/csv",
    "application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/rtf", "image/png", "image/jpeg", "image/tiff", "application/zip",
})


@dataclass(frozen=True)
class Original:
    corpus: str
    sha256: str
    path: Path
    media_type: str
    filename: str

    @property
    def key(self):
        return f"originals/sha256/{self.sha256[:2]}/{self.sha256}"


def parse_record(raw, corpora):
    sha = raw["sha256"]
    if not isinstance(sha, str) or not SHA.fullmatch(sha):
        raise ValueError("Invalid SHA256")
    if raw["document_id"] != "sha256:" + sha:
        raise ValueError("document_id must match SHA256; metadata IDs have no original")
    corpus = raw["corpus"]
    if not CORPUS.fullmatch(corpus) or corpus not in corpora:
        raise ValueError("Corpus is not configured")
    path = Path(raw["path"])
    name = raw.get("filename", path.name)
    if not FILENAME.fullmatch(name) or name.endswith((" ", ".")):
        raise ValueError("Unsafe filename; supply an explicit safe filename")
    media = raw.get("media_type", "application/octet-stream")
    if media not in MEDIA_TYPES:
        media = "application/octet-stream"
    return Original(corpus, sha, path, media, name)


def load_manifest(path, corpora):
    raw = json.loads(Path(path).read_text())
    if type(raw.get("version")) is not int or raw.get("version") != 1 or not isinstance(raw.get("records"), list):
        raise ValueError("Manifest version 1 and explicit records required")
    return [parse_record(row, corpora) for row in raw["records"]]
