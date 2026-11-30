"""Explicit offline-source ingestion; operational paths never live in repository code."""
import argparse
from contextlib import contextmanager
import datetime
import fcntl
import itertools
import json
import os
from pathlib import Path
import sys
import uuid
from .corpus import prepare, write_json, validate_source_paths, validate_original_only, _group_records
from .encoding import ENCODER_MODEL, ENCODER_REVISION, QUERY_MODEL, load_tokenizer, encode_corpus, validate_revision
from .manticore import index_corpus, checked_alias


def path_map(value):
    old, separator, new = value.partition('=')
    if not separator or not old or not new:
        raise argparse.ArgumentTypeError('Expected OLD_ROOT=NEW_ROOT')
    return Path(old).expanduser().absolute(), Path(new).expanduser().absolute()


def positive(value):
    number = int(value)
    if number < 1: raise argparse.ArgumentTypeError('Must be positive')
    return number


def original_only_value(value):
    key, separator, reason = value.partition('=')
    try:
        if not separator:
            raise ValueError('Expected sha256:<64 lowercase hex>=REASON')
        validate_original_only({key: reason}, {key: None})
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc
    return key, reason


@contextmanager
def work_lock(work_dir):
    work_dir = Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    with (work_dir / '.ingest.lock').open('a') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError('Work directory is locked by another ingestion process') from exc
        try:
            yield
        finally:
            fcntl.flock(stream, fcntl.LOCK_UN)


def parser():
    cli = argparse.ArgumentParser(description='Index explicitly supplied civic archives; never download source documents.')
    commands = cli.add_subparsers(dest='phase', required=True)
    for phase in ['prepare', 'encode', 'index', 'ingest']:
        command = commands.add_parser(phase, help={'prepare':'extract/chunk sources without Manticore writes',
          'encode':'embed a prepared corpus with resumable local caches',
          'index':'upload/verify/publish an encoded snapshot', 'ingest':'run prepare, encode and index'}[phase])
        command.add_argument('--work-dir', type=Path, required=True, help='Private runtime directory; contains original-derived text, vectors and reports')
        if phase in ('prepare','ingest'):
            command.add_argument('--legistar-db', type=Path, action='append', default=[])
            command.add_argument('--civicclerk-db', type=Path, action='append', default=[])
            command.add_argument('--socrata-archive', type=Path, action='append', default=[], help='Native archive root with data.sqlite and transport/state.sqlite')
            command.add_argument('--county-documents-db', type=Path, action='append', default=[], help='Native documents.sqlite, including registered byte-verified PDF candidates')
            command.add_argument('--documents', type=Path, action='append', default=[], help='Original file or originals-only directory; do not point at mixed analysis/code trees')
            command.add_argument('--path-map', type=path_map, action='append', default=[])
            command.add_argument('--workers', type=positive, default=4)
            command.add_argument('--original-only', type=original_only_value, action='append', default=[],
                                 help='Retain exact original without search text: sha256:<64 lowercase hex>=REASON; repeatable, explicit approval only')
        if phase in ('index','ingest'):
            command.add_argument('--url', default=os.environ.get('MANTICORE_URL', 'http://127.0.0.1:9308'))
            command.add_argument('--table', default='atx_documents')
            command.add_argument('--query-model', default=QUERY_MODEL)
        if phase != 'prepare':
            command.add_argument('--batch-size', type=positive, default=128)
        if phase in ('encode','ingest'):
            command.add_argument('--device', choices=['auto','cpu','mps','cuda'], default='auto')
        if phase != 'index':
            command.add_argument('--encoder-model', default=ENCODER_MODEL)
            command.add_argument('--encoder-revision', default=ENCODER_REVISION)
    return cli


def collect(args):
    from .sources import (
        read_civicclerk,
        read_county_documents,
        read_documents,
        read_legistar,
        read_socrata_archive,
    )
    return itertools.chain(
        *(read_legistar(p.expanduser(), args.path_map) for p in args.legistar_db),
        *(read_civicclerk(p.expanduser(), args.path_map) for p in args.civicclerk_db),
        *(read_socrata_archive(p.expanduser()) for p in args.socrata_archive),
        *(read_county_documents(p.expanduser()) for p in args.county_documents_db),
        *(read_documents(p.expanduser()) for p in args.documents))


def main(argv=None):
    cli = parser()
    args = cli.parse_args(argv)
    if args.phase in ('prepare','ingest') and not (args.legistar_db or args.civicclerk_db or args.documents or args.socrata_archive or args.county_documents_db):
        cli.error('Supply at least one explicit archive or --documents source')
    try:
        if args.phase != 'index':
            validate_revision(args.encoder_revision)
        if args.phase in ('index','ingest'):
            checked_alias(args.table)
    except ValueError as exc:
        cli.error(str(exc))
    work = args.work_dir.expanduser().resolve()
    records = None
    if args.phase in ('prepare', 'ingest'):
        try:
            validate_source_paths(work, [*args.documents, *args.legistar_db, *args.civicclerk_db, *args.socrata_archive, *args.county_documents_db])
            records = list(collect(args))
            validate_source_paths(work, (r.path for r in records))
            if len(dict(args.original_only)) != len(args.original_only):
                raise ValueError('Duplicate original-only file ID')
            if args.original_only:
                validate_original_only(dict(args.original_only), _group_records(records)[0])
        except ValueError as exc:
            cli.error(str(exc))
    # Keep model downloads/acceleration caches under the private work directory.
    for name, value in {'HF_HOME':work/'models','HF_XET_CACHE':work/'models/xet',
                        'TORCH_HOME':work/'models/torch'}.items():
        os.environ[name] = str(value)
    os.environ['TOKENIZERS_PARALLELISM'] = 'false'
    os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
    report = {'run_id': str(uuid.uuid4()), 'phase': args.phase,
              'started_at': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'status': 'running'}
    try:
        with work_lock(work):
            runs = work / 'runs'
            runs.mkdir(exist_ok=True)
            run_path = runs / (report['run_id'] + '.json')
            write_json(run_path, report)
            try:
                result = {}
                if args.phase in ('prepare','ingest'):
                    tokenizer = load_tokenizer(work, args.encoder_model, args.encoder_revision)
                    result = prepare(records, work, tokenizer, workers=args.workers,
                                     original_only=dict(args.original_only),
                                     model_identity={'model': args.encoder_model,
                                                     'revision': args.encoder_revision})
                if args.phase in ('encode','ingest'):
                    result = encode_corpus(work, model=args.encoder_model, revision=args.encoder_revision,
                                           device=args.device, batch_size=args.batch_size)
                if args.phase in ('index','ingest'):
                    result = index_corpus(work, args.url, table=args.table, query_model=args.query_model,
                                          batch_size=args.batch_size)
                report.update(status='succeeded', result=result)
            except Exception as exc:
                report.update(status='failed', error=f'{type(exc).__name__}: {exc}')
                raise
            finally:
                report['finished_at'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
                write_json(run_path, report)
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(f'Ingestion failed: {type(exc).__name__}: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
