import httpx
import pytest
from atx_query.manticore import Manticore, checked_alias, validate_alias_owner


def test_sql_errors_in_http_200_are_not_success():
    transport=httpx.MockTransport(lambda r:httpx.Response(200,json=[{'error':'bad schema'}]))
    with Manticore('http://example.invalid',transport=transport) as client:
        with pytest.raises(RuntimeError,match='bad schema'): client.sql('SHOW TABLES')


def test_bulk_partial_or_skipped_responses_fail():
    for response in [{'errors':True,'error':'bad vector'},
                     {'errors':False,'skipped_lines':1,'items':[{}]}]:
        transport=httpx.MockTransport(lambda r:httpx.Response(200,json=response))
        with Manticore('http://example.invalid',transport=transport) as client:
            with pytest.raises(RuntimeError):client.bulk([{'replace':{}}])


@pytest.mark.parametrize('name',['a; DROP TABLE data','../data','', 'X'*70, '_hidden'])
def test_untrusted_table_identifiers_are_rejected(name):
    with pytest.raises(ValueError):checked_alias(name)


@pytest.mark.parametrize('url',['file:example-data','http://user:secret@example.org','http://example.org/ignored-path','http://example.org?token=x'])
def test_backend_origin_cannot_silently_drop_paths_or_credentials(url):
    with pytest.raises(ValueError,match='origin'):
        Manticore(url)



def test_alias_cannot_replace_unowned_or_plain_table():
    validate_alias_owner("CREATE TABLE docs type='distributed' local='atxq_docs_123abc'",'docs')
    validate_alias_owner("CREATE TABLE agent_docs type='distributed' local='atxq_agent_docs_123abc'",'agent_docs')
    for schema in ["CREATE TABLE docs(body text)",
                   "CREATE TABLE docs type='distributed' local='unrelated'",
                   "CREATE TABLE docs type='distributed' local='atxq_docs_x' agent='remote'"]:
        with pytest.raises(ValueError):validate_alias_owner(schema,'docs')
