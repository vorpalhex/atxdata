"""Offline, resumable embeddings; native query inference remains inside Manticore."""
import hashlib
import importlib.metadata
import itertools
import json
import re
import stat
from pathlib import Path
import numpy as np
from .corpus import digest, file_hash, write_json

ENCODER_MODEL = 'sentence-transformers/all-MiniLM-L6-v2'
ENCODER_REVISION = '1110a243fdf4706b3f48f1d95db1a4f5529b4d41'
QUERY_MODEL = 'Xenova/all-MiniLM-L6-v2'


def validate_revision(revision):
    if not isinstance(revision, str) or re.fullmatch(r'[0-9a-f]{40}', revision) is None:
        raise ValueError('Encoder revision must be an immutable lowercase 40-hex commit')
    return revision


def load_tokenizer(work_dir, model=ENCODER_MODEL, revision=ENCODER_REVISION):
    validate_revision(revision)
    from huggingface_hub import hf_hub_download
    from tokenizers import Tokenizer
    path = hf_hub_download(model, 'tokenizer.json', revision=revision,
                          cache_dir=str(Path(work_dir) / 'models'))
    tokenizer = Tokenizer.from_file(path)
    tokenizer.no_truncation()
    tokenizer.no_padding()
    return tokenizer


def load_encoder(*, model, revision, cache_dir, device):
    validate_revision(revision)
    import torch
    from sentence_transformers import SentenceTransformer
    if device == 'auto':
        device = 'mps' if torch.backends.mps.is_available() else 'cuda' if torch.cuda.is_available() else 'cpu'
    encoder = SentenceTransformer(model, revision=revision, cache_folder=cache_dir,
                                  device=device, trust_remote_code=False)
    encoder.max_seq_length = 256
    return encoder


def _check_safe_cache(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError(f'Unsafe partial cache file: {path.name}')


def _valid_vectors(values, shape):
    return (isinstance(values, np.ndarray) and values.dtype == np.dtype('float32')
            and values.shape == shape and np.isfinite(values).all()
            and np.allclose(np.linalg.norm(values, axis=1), 1.0, rtol=1e-4, atol=1e-5))


def encode_corpus(work_dir, *, model=ENCODER_MODEL, revision=ENCODER_REVISION,
                  device='auto', batch_size=128, encoder_factory=None):
    validate_revision(revision)
    work_dir = Path(work_dir)
    manifest = json.loads((work_dir / 'manifest.json').read_text())
    tokenizer_identity = manifest.get('tokenizer')
    if (not isinstance(tokenizer_identity, dict)
            or tokenizer_identity.get('model') != model
            or tokenizer_identity.get('revision') != revision
            or not isinstance(tokenizer_identity.get('sha256'), str)
            or re.fullmatch(r'[0-9a-f]{64}', tokenizer_identity['sha256']) is None):
        raise ValueError('Prepared tokenizer identity missing/mismatch; prepare again')
    corpus = work_dir / 'corpus.jsonl'
    if manifest['status'] != 'prepared' or file_hash(corpus) != manifest['corpus_sha256']:
        raise ValueError('Prepared corpus status/hash mismatch; prepare again')
    if batch_size < 1:
        raise ValueError('batch_size must be positive')
    identity = {'input_id': manifest['input_id'], 'model': model, 'revision': revision,
                'normalized': True, 'max_seq_length': 256, 'tokenizer': manifest.get('tokenizer')}
    vectors = work_dir / 'vectors.npy'
    metadata = work_dir / 'vectors.json'
    rows = manifest['counts']['chunks']
    if vectors.exists() and metadata.exists():
        try:
            cached = json.loads(metadata.read_text())
            dimensions = cached.get('dimensions')
            if (all(cached.get(k) == v for k, v in identity.items())
                    and type(dimensions) is int and dimensions > 0
                    and cached.get('rows') == rows
                    and file_hash(vectors) == cached.get('vector_sha256')):
                saved = np.load(vectors, mmap_mode='r', allow_pickle=False)
                valid = saved.dtype == np.dtype('float32') and saved.shape == (rows, dimensions)
                del saved
                if valid:
                    return cached
        except (OSError, ValueError, TypeError, AttributeError):
            pass
    encoder = (encoder_factory or load_encoder)(model=model, revision=revision,
              cache_dir=str(work_dir / 'models'), device=device)
    dimensions = (getattr(encoder, 'get_embedding_dimension', None) or encoder.get_sentence_embedding_dimension)()
    rows = manifest['counts']['chunks']
    progress_path = work_dir / 'encoding-progress.json'
    temporary = work_dir / 'vectors.partial.npy'
    for path in (temporary, progress_path, progress_path.with_suffix('.json.tmp')):
        _check_safe_cache(path)
    fingerprint = digest([identity, dimensions, rows])
    try:
        progress = json.loads(progress_path.read_text()) if progress_path.exists() else {}
    except (OSError, ValueError):
        progress = {}
    if not isinstance(progress, dict):
        progress = {}
    offset = progress.get('rows')
    resume = (progress.get('fingerprint') == fingerprint and temporary.exists()
              and type(offset) is int and 0 <= offset <= rows
              and progress.get('tokenizer') == tokenizer_identity)
    prefix_hash = hashlib.sha256()
    offset = offset if isinstance(offset, int) and resume else 0
    if resume:
        try:
            previous = np.load(temporary, mmap_mode='r', allow_pickle=False)
            if previous.dtype != np.dtype('float32') or previous.shape != (rows, dimensions):
                raise ValueError('Invalid partial vector shape/dtype')
            # Exactly one bounded scan reconstructs the streaming hash on resume.
            for start in range(0, offset, 4096):
                block = previous[start:min(start + 4096, offset)]
                if not _valid_vectors(block, (len(block), dimensions)):
                    raise ValueError('Invalid partial vector prefix')
                prefix_hash.update(block.tobytes(order='C'))
            del previous
            resume = prefix_hash.hexdigest() == progress.get('prefix_sha256')
        except (OSError, ValueError, TypeError):
            resume = False
    if not resume:
        offset, prefix_hash = 0, hashlib.sha256()
    _check_safe_cache(temporary)
    array = np.lib.format.open_memmap(temporary, mode='r+' if resume else 'w+',
                                      dtype='float32', shape=(rows, dimensions))
    with corpus.open() as stream:
        for _ in range(offset):
            next(stream)
        while batch := [json.loads(s) for s in itertools.islice(stream, batch_size)]:
            values = encoder.encode([r['body'] for r in batch], batch_size=batch_size,
                                    normalize_embeddings=True, show_progress_bar=False)
            if not _valid_vectors(values, (len(batch), dimensions)):
                raise ValueError('Encoder returned invalid vectors')
            array[offset:offset+len(batch)] = values
            offset += len(batch)
            array.flush()
            prefix_hash.update(values.tobytes(order='C'))
            _check_safe_cache(progress_path)
            _check_safe_cache(progress_path.with_suffix('.json.tmp'))
            write_json(progress_path, {'fingerprint': fingerprint, 'rows': offset,
                                      'prefix_sha256': prefix_hash.hexdigest(),
                                      'tokenizer': identity['tokenizer']})
            if offset % (batch_size * 32) == 0:
                print(json.dumps({'phase': 'encode', 'rows': offset, 'of': rows}), flush=True)
    if offset != rows:
        raise ValueError('Corpus row count differs from manifest')
    del array
    temporary.replace(vectors)
    result = {**identity, 'dimensions': dimensions, 'rows': rows,
              'vector_sha256': file_hash(vectors),
              'versions': {p: importlib.metadata.version(p) for p in ['sentence-transformers', 'torch', 'numpy', 'tokenizers']}}
    write_json(metadata, result)
    progress_path.unlink(missing_ok=True)
    return result
