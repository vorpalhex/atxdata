import json
import numpy as np
import pytest
from atx_query import encoding
from atx_query.encoding import encode_corpus
from test_encoding import Encoder, fixture


class InterruptedEncoder(Encoder):
    def encode(self, texts, **kwargs):
        if self.calls:
            raise RuntimeError('interrupted')
        return super().encode(texts, **kwargs)


def interrupt(path):
    fixture(path)
    with pytest.raises(RuntimeError, match='interrupted'):
        encode_corpus(path, encoder_factory=lambda **kw: InterruptedEncoder(), batch_size=2)


def test_corrupted_partial_prefix_is_recomputed(tmp_path):
    interrupt(tmp_path)
    partial = np.load(tmp_path / 'vectors.partial.npy', mmap_mode='r+')
    partial[:2] = 0
    partial.flush()
    del partial
    model = Encoder()
    encode_corpus(tmp_path, encoder_factory=lambda **kw: model, batch_size=2)
    assert model.calls == 3
    assert np.all(np.linalg.norm(np.load(tmp_path / 'vectors.npy'), axis=1) == 1)


def test_valid_resume_verifies_checksum_and_skips_prefix(tmp_path):
    interrupt(tmp_path)
    progress = json.loads((tmp_path / 'encoding-progress.json').read_text())
    assert len(progress['prefix_sha256']) == 64
    assert progress['tokenizer']['sha256'] == 'a' * 64
    model = Encoder()
    result = encode_corpus(tmp_path, encoder_factory=lambda **kw: model, batch_size=2)
    assert model.calls == 2
    assert result['tokenizer'] == progress['tokenizer']


@pytest.mark.parametrize('revision', ['main', 'v1.0', 'A' * 40, 'a' * 39, 'g' * 40, None])
@pytest.mark.parametrize('entry', ['validate_revision', 'load_tokenizer', 'load_encoder', 'encode_corpus'])
def test_mutable_revision_rejected_before_loading(tmp_path, monkeypatch, revision, entry):
    import sys
    def forbidden(*args, **kwargs):
        pytest.fail('Must reject revision before loading or cache writes')
    monkeypatch.setitem(sys.modules, 'huggingface_hub', type('Hub', (), {'hf_hub_download': forbidden}))
    monkeypatch.setitem(sys.modules, 'sentence_transformers', type('ST', (), {'SentenceTransformer': forbidden}))
    with pytest.raises(ValueError, match='revision'):
        if entry == 'validate_revision':
            encoding.validate_revision(revision)
        elif entry == 'load_tokenizer':
            encoding.load_tokenizer(tmp_path, revision=revision)
        elif entry == 'load_encoder':
            encoding.load_encoder(model='unused', revision=revision, cache_dir=str(tmp_path), device='cpu')
        else:
            encode_corpus(tmp_path, revision=revision, encoder_factory=forbidden)
    assert not list(tmp_path.iterdir())


def test_validate_revision_preserves_original():
    assert encoding.validate_revision(encoding.ENCODER_REVISION) is encoding.ENCODER_REVISION


@pytest.mark.parametrize('change', ['missing', 'model', 'revision', 'sha256'])
def test_prepared_identity_mismatch_blocks_encoding(tmp_path, change):
    fixture(tmp_path)
    path = tmp_path / 'manifest.json'
    manifest = json.loads(path.read_text())
    if change == 'missing':
        del manifest['tokenizer']
    else:
        manifest['tokenizer'][change] = 'other'
    path.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match='[Pp]repare again'):
        encode_corpus(tmp_path, encoder_factory=lambda **kw: pytest.fail('must not load encoder'))
    assert not (tmp_path / 'vectors.partial.npy').exists()


@pytest.mark.parametrize('kind', ['dtype', 'shape', 'rows', 'metadata_rows', 'identity'])
def test_completed_cache_structure_checked_even_with_matching_hash(tmp_path, kind):
    fixture(tmp_path)
    encode_corpus(tmp_path, encoder_factory=lambda **kw: Encoder())
    path = tmp_path / 'vectors.npy'
    data = np.load(path)
    meta_path = tmp_path / 'vectors.json'
    meta = json.loads(meta_path.read_text())
    if kind == 'dtype':
        data = data.astype('float64')
    elif kind == 'shape':
        data = data[:, :3]
    elif kind == 'rows':
        data = data[:4]
    elif kind == 'metadata_rows':
        meta['rows'] = 4
    else:
        meta['tokenizer']['sha256'] = 'b' * 64
    np.save(path, data)
    meta['vector_sha256'] = encoding.file_hash(path)
    meta_path.write_text(json.dumps(meta))
    model = Encoder()
    encode_corpus(tmp_path, encoder_factory=lambda **kw: model, batch_size=2)
    assert model.calls == 3
    assert np.load(path).shape == (5, 4)
    assert np.load(path).dtype == np.float32


@pytest.mark.parametrize('kind', ['dtype', 'zero', 'nan', 'dimensions'])
def test_invalid_new_batch_rejected(tmp_path, kind):
    fixture(tmp_path)
    class InvalidEncoder(Encoder):
        def encode(self, texts, **kwargs):
            values = super().encode(texts, **kwargs)
            if kind == 'dtype':
                return values.astype('float64')
            if kind == 'zero':
                return values * 0
            if kind == 'nan':
                values[0, 0] = np.nan
            if kind == 'dimensions':
                return values[:, :3]
            return values
    with pytest.raises(ValueError, match='invalid vectors'):
        encode_corpus(tmp_path, encoder_factory=lambda **kw: InvalidEncoder())
    assert not (tmp_path / 'vectors.npy').exists()


@pytest.mark.parametrize('link', ['symlink', 'hardlink'])
@pytest.mark.parametrize('filename', ['vectors.partial.npy', 'encoding-progress.json', 'encoding-progress.json.tmp'])
def test_unsafe_partial_cache_refused_without_modifying_target(tmp_path, link, filename):
    import os
    fixture(tmp_path)
    target = tmp_path / 'target'
    target.write_bytes(b'untouched')
    path = tmp_path / filename
    if link == 'symlink':
        path.symlink_to(target)
    else:
        os.link(target, path)
    with pytest.raises(ValueError, match='[Uu]nsafe'):
        encode_corpus(tmp_path, encoder_factory=lambda **kw: Encoder())
    assert target.read_bytes() == b'untouched'


@pytest.mark.parametrize('kind', ['dtype', 'shape', 'negative', 'overflow', 'fractional',
                                  'missing_rows', 'zero', 'nan', 'missing_hash', 'bad_json'])
def test_invalid_partial_cache_restarts_safely(tmp_path, kind):
    import hashlib
    interrupt(tmp_path)
    partial_path = tmp_path / 'vectors.partial.npy'
    progress_path = tmp_path / 'encoding-progress.json'
    progress = json.loads(progress_path.read_text())
    data = np.load(partial_path)
    if kind == 'dtype':
        data = data.astype('float64')
    elif kind == 'shape':
        data = data[:, :3]
    elif kind in ('zero', 'nan'):
        data[:2] = 0 if kind == 'zero' else np.nan
    elif kind in ('negative', 'overflow', 'fractional'):
        progress['rows'] = {'negative': -1, 'overflow': 6, 'fractional': 1.5}[kind]
    elif kind == 'missing_rows':
        del progress['rows']
    # Re-sign changed bytes to exercise sanity independently of checksum mismatch.
    progress['prefix_sha256'] = hashlib.sha256(data[:2].tobytes()).hexdigest()
    if kind == 'missing_hash':
        del progress['prefix_sha256']
    np.save(partial_path, data)
    progress_path.write_text('{' if kind == 'bad_json' else json.dumps(progress))
    model = Encoder()
    encode_corpus(tmp_path, encoder_factory=lambda **kw: model, batch_size=2)
    assert model.calls == 3
    assert np.load(tmp_path / 'vectors.npy').dtype == np.float32
    assert np.load(tmp_path / 'vectors.npy').shape == (5, 4)
    assert np.all(np.linalg.norm(np.load(tmp_path / 'vectors.npy'), axis=1) == 1)


def test_checkpoint_safety_rechecked_before_each_write(tmp_path):
    fixture(tmp_path)
    target = tmp_path / 'target'
    target.write_text('untouched')
    class LinkCreatingEncoder(Encoder):
        def encode(self, texts, **kwargs):
            (tmp_path / 'encoding-progress.json.tmp').symlink_to(target)
            return super().encode(texts, **kwargs)
    with pytest.raises(ValueError, match='[Uu]nsafe'):
        encode_corpus(tmp_path, encoder_factory=lambda **kw: LinkCreatingEncoder())
    assert target.read_text() == 'untouched'




