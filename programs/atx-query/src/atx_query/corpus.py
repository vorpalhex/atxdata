"""Deterministic, token-bounded civic-document snapshots."""
import hashlib
import json
from contextlib import contextmanager
from pathlib import Path
import tempfile


def validate_source_paths(work_dir, paths):
    """Reject resolved runtime/source ancestry in either direction, even if absent."""
    work = Path(work_dir).expanduser().resolve()
    for path in paths:
        if path is None:
            continue
        source = Path(path).expanduser().resolve()
        if source.is_relative_to(work) or work.is_relative_to(source):
            raise ValueError(f'Source/runtime path overlap: {source} and --work-dir {work}')


@contextmanager
def atomic_text(path):
    """Write via an exclusively created sibling, never a predictable .tmp path."""
    path = Path(path)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                                         prefix='.' + path.name + '-', suffix='.tmp',
                                         delete=False) as stream:
            temporary = Path(stream.name)
            yield stream
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)

CHUNK_VERSION = 'wordpiece-pages-layout-v2'


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(',', ':')).encode()).hexdigest()


def file_hash(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def write_json(path, value):
    with atomic_text(path) as stream:
        stream.write(json.dumps(value, indent=2, ensure_ascii=False) + '\n')


def chunk_id(document_id, chunk):
    return int(digest([CHUNK_VERSION, document_id, chunk])[:16], 16) % (2**63 - 1) + 1


def _chunk_body(text, offsets, start, end):
    # Assign inter-token whitespace to the following token window. Keep the
    # token start when normalizer offsets overlap (e.g. Unicode expansion).
    left = 0 if start == 0 else min(offsets[start - 1][1], offsets[start][0])
    right = len(text) if end == len(offsets) else offsets[end - 1][1]
    return text[left:right]


def chunk_pages(pages, tokenizer, *, max_tokens=254, overlap=32):
    if max_tokens < 1 or not 0 <= overlap < max_tokens:
        raise ValueError('Require max_tokens > overlap >= 0')
    index = 0
    for page, raw in pages:
        text = raw.replace('\x00', '')
        offsets = tokenizer.encode(text, add_special_tokens=False).offsets
        start = 0
        while start < len(offsets):
            end = min(start + max_tokens, len(offsets))
            body = _chunk_body(text, offsets, start, end)
            # A cut inside a WordPiece can change tokenization at the new boundary.
            while len(tokenizer.encode(body, add_special_tokens=False).ids) > max_tokens:
                end -= 1
                if end <= start:
                    raise ValueError('Tokenizer cannot represent a nonempty bounded chunk')
                body = _chunk_body(text, offsets, start, end)
            yield {'page': page, 'chunk_index': index, 'body': body}
            index += 1
            if end == len(offsets):
                break
            start = max(start + 1, end - overlap)


def _reference(record):
    return {'key': record.key, 'title': record.title, 'source_url': record.source_url,
            'kind': record.kind, 'meeting_dates': sorted(set(record.meeting_dates)),
            'path': str(record.path) if record.path else None, 'metadata': record.metadata}


def _group_records(records):
    groups, audit = {}, []
    for record in records:
        ref = _reference(record)
        status = record.metadata.get('download_status')
        if status and status not in ('downloaded', 'skipped', 'local'):
            audit.append({**ref, 'status': 'not_downloaded'})
            continue
        try:
            if record.text is not None:
                key = 'metadata:' + digest([record.key, record.text])
            elif record.path is None or not record.path.is_file():
                audit.append({**ref, 'status': 'missing_file'})
                continue
            else:
                if record.path.is_symlink():
                    raise ValueError('Symlink source is not accepted')
                sha = file_hash(record.path)
                if record.expected_sha256 and sha.lower() != record.expected_sha256.lower():
                    audit.append({**ref, 'status': 'hash_mismatch', 'actual_sha256': sha,
                                  'expected_sha256': record.expected_sha256})
                    continue
                key = 'sha256:' + sha
            group = groups.setdefault(key, {'records': [], 'refs': []})
            group['records'].append(record)
            group['refs'].append(ref)
        except (OSError, ValueError) as exc:
            audit.append({**ref, 'status': 'source_error', 'error': str(exc)})
    return groups, audit


def extractor_identity(extractor):
    """Fingerprint implementation and installed backends once, not per source."""
    import inspect
    import marshal
    import platform
    import shutil
    from importlib.metadata import PackageNotFoundError, version
    from . import extraction

    modules = {extraction.__file__, inspect.getsourcefile(extractor)}
    modules.discard(None)
    libraries = {}
    for name in ('PyMuPDF', 'striprtf'):
        try:
            libraries[name] = version(name)
        except PackageNotFoundError:
            libraries[name] = None
    tools = {}
    for name in ('pdftotext', 'antiword', 'textutil'):
        path = shutil.which(name)
        tools[name] = {'path': path, 'sha256': file_hash(path)} if path else None
    code = getattr(extractor, '__code__', None)
    return digest({'version': 2, 'python': platform.python_version(),
                   'modules': {str(p): file_hash(p) for p in sorted(modules)},
                   'callable': [getattr(extractor, '__module__', None),
                                getattr(extractor, '__qualname__', type(extractor).__qualname__),
                                hashlib.sha256(marshal.dumps(code)).hexdigest() if code else None],
                   'libraries': libraries, 'tools': tools})


def _validate_pages(pages):
    if not isinstance(pages, list) or any(
            not isinstance(row, (list, tuple)) or len(row) != 2 or
            type(row[0]) is not int or row[0] < 1 or not isinstance(row[1], str)
            for row in pages):
        raise ValueError('Invalid extracted page structure')


def _validate_cache(result, source_sha, identity):
    if not isinstance(result, dict):
        raise ValueError('Invalid extraction cache object')
    if (result.get('version') != 2 or result.get('source_sha256') != source_sha or
            result.get('extractor_identity') != identity):
        raise ValueError('Extraction cache source/implementation identity mismatch')
    pages = result.get('pages')
    _validate_pages(pages)
    status = 'extracted' if any(s.strip() for _, s in pages) else 'empty_no_text'
    if result.get('status') != status or result.get('output_sha256') != digest([status, pages]):
        raise ValueError('Extraction cache output checksum/status mismatch')


def _extract_group(item, cache, extractor, identity):
    key, group = item
    record = sorted(group['records'], key=lambda r: str(r.path or r.key))[0]
    if record.text is not None:
        return key, {'status': 'extracted', 'pages': [(0, record.text)]}
    cached = cache / (digest(['extract-v1', key, record.path.suffix.lower()]) + '.json')
    source_sha = key.removeprefix('sha256:')
    cache_invalid = None
    if cached.exists():
        try:
            result = json.loads(cached.read_text(encoding='utf-8'))
            _validate_cache(result, source_sha, identity)
            if file_hash(record.path) != source_sha:
                raise ValueError('Source changed since discovery')
            return key, result
        except (OSError, ValueError, TypeError) as exc:
            cache_invalid = str(exc)
    try:
        pages = list(extractor(record.path))
        _validate_pages(pages)
        if file_hash(record.path) != source_sha:
            raise ValueError('Source changed during extraction')
        status = 'extracted' if any(s.strip() for _, s in pages) else 'empty_no_text'
        result = {'version': 2, 'source_sha256': source_sha, 'extractor_identity': identity,
                  'status': status, 'pages': pages, 'output_sha256': digest([status, pages])}
        write_json(cached, result)
    except Exception as exc:
        status = 'unsupported' if type(exc).__name__ == 'UnsupportedFormat' else 'extraction_error'
        result = {'status': status, 'pages': [], 'error': str(exc)}
    if cache_invalid is not None:
        result['cache_invalid'] = cache_invalid
    return key, result


def validate_original_only(original_only, groups):
    """Admit only explicit exact-byte file IDs already verified by discovery."""
    import re
    selected = dict(original_only or {})
    for key, reason in selected.items():
        if not isinstance(key, str) or not re.fullmatch(r'sha256:[0-9a-f]{64}', key):
            raise ValueError('Original-only requires sha256:<64 lowercase hex> file ID')
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 500:
            raise ValueError('Original-only reason must contain 1–500 characters of nonblank text')
        if key not in groups:
            raise ValueError(f'Unknown or invalid original-only file ID: {key}')
    return dict(sorted(selected.items()))


def prepare(records, work_dir, tokenizer, *, max_tokens=254, overlap=32, workers=4,
            extractor=None, model_identity=None, original_only=None):
    from collections import Counter
    from concurrent.futures import ThreadPoolExecutor
    if extractor is None:
        from .extraction import extract_pages
        extractor = extract_pages
    records = list(records)
    work_dir = Path(work_dir)
    validate_source_paths(work_dir, (r.path for r in records))
    validate_source_paths(work_dir, (r.metadata.get('original_path') for r in records))
    groups, audit = _group_records(records)
    original_only = validate_original_only(original_only, groups)
    identity = extractor_identity(extractor)
    model_identity = model_identity or {}
    tokenizer_identity = {'model': model_identity.get('model'),
                          'revision': model_identity.get('revision'),
                          'sha256': hashlib.sha256(tokenizer.to_str().encode('utf-8')).hexdigest()}
    work_dir.mkdir(parents=True, exist_ok=True)
    cache = work_dir / 'extracted'
    cache.mkdir(exist_ok=True)
    from .capture_links import write_capture_links
    capture_links = write_capture_links(records, work_dir)
    counts = Counter(r['status'] for r in audit)
    counts.update(source_records=len(records), unique_files=sum(k.startswith('sha256:') for k in groups),
                  metadata_records=sum(k.startswith('metadata:') for k in groups), chunks=0)
    counts['duplicate_file_references'] = sum(len(g['refs']) - 1 for k, g in groups.items() if k.startswith('sha256:'))
    corpus = work_dir / 'corpus.jsonl'
    ids = set()
    with atomic_text(corpus) as output, ThreadPoolExecutor(max_workers=workers) as pool:
        jobs = sorted(groups.items())
        results = pool.map(lambda item: (
            (item[0], {'status': 'original_only', 'pages': [], 'reason': original_only[item[0]]})
            if item[0] in original_only else _extract_group(item, cache, extractor, identity)), jobs)
        for number, (key, result) in enumerate(results, 1):
            group = groups[key]
            refs = sorted(group['refs'], key=lambda r: (
                not r['source_url'].startswith(('https://', 'http://')),
                json.dumps(r, sort_keys=True)))
            counts[result['status']] += 1
            if 'cache_invalid' in result:
                counts['cache_invalid'] += 1
                audit.append({'document_id': key, 'status': 'cache_invalid',
                              'error': result['cache_invalid'], 'provenance': refs})
            audit.append({'document_id': key, 'status': result['status'],
                          'error': result.get('error'), 'provenance': refs,
                          **({'reason': result['reason']} if key in original_only else {})})
            dates = sorted({date for r in refs for date in r['meeting_dates']})
            for chunk in chunk_pages(result['pages'], tokenizer, max_tokens=max_tokens, overlap=overlap):
                row_id = chunk_id(key, chunk)
                if row_id in ids:
                    raise ValueError('Stable chunk ID collision')
                ids.add(row_id)
                row = {**chunk, 'id': row_id, 'document_id': key,
                       'title': ' | '.join(sorted({r['title'] for r in refs})),
                       'source_url': refs[0]['source_url'], 'kind': refs[0]['kind'],
                       'meeting_dates': dates, 'provenance': refs}
                output.write(json.dumps(row, ensure_ascii=False) + '\n')
                counts['chunks'] += 1
            if number % 500 == 0:
                print(json.dumps({'phase': 'prepare', 'documents': number, 'of': len(jobs),
                                  'chunks': counts['chunks']}), flush=True)
    with atomic_text(work_dir / 'audit.jsonl') as stream:
        for entry in audit:
            stream.write(json.dumps(entry, ensure_ascii=False) + '\n')
    errors = sum(counts[s] for s in ['missing_file', 'hash_mismatch', 'source_error', 'extraction_error'])
    corpus_sha = file_hash(corpus)
    manifest = {'version': 1, **capture_links, 'status': 'failed' if errors or not counts['chunks'] else 'prepared',
                'input_id': digest([CHUNK_VERSION, corpus_sha, max_tokens, overlap, tokenizer_identity]
                                   + ([original_only] if original_only else [])),
                'original_only': original_only,
                'tokenizer': tokenizer_identity,
                'corpus_sha256': corpus_sha, 'counts': dict(counts),
                'chunking': {'version': CHUNK_VERSION, 'max_tokens': max_tokens, 'overlap': overlap},
                'no_ocr': True, 'page_zero_means': 'inline metadata; other numbers are format-specific pages/slides/sheets'}
    write_json(work_dir / 'manifest.json', manifest)
    if manifest['status'] == 'failed':
        raise ValueError('Source audit has errors or no searchable text; see audit.jsonl and manifest.json')
    return manifest

