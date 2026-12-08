"""Read-only Compose normalization checks; no daemon, build, pull or deployment."""
import json
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
command = [
    'docker', 'compose', '-f', str(root / 'compose.yaml'),
    '-f', str(root / 'deployment/compose.production.yaml'),
    '--env-file', str(root / 'deployment/production.env.example'),
    '--profile', 'https', 'config', '--format', 'json',
]
services = json.loads(subprocess.check_output(command, text=True))['services']
backend, frontend, ingress = (services[n] for n in ('manticore', 'mcp', 'caddy'))
assert int(backend['mem_limit']) == 2816 * 1024**2
assert float(backend['cpus']) == 2
for service in services.values():
    assert int(service['memswap_limit']) == int(service['mem_limit'])
for service in (backend, frontend):
    for port in service['ports']:
        assert port['host_ip'] == '127.0.0.1'
assert {(p['published'], p['host_ip']) for p in ingress['ports']} == {
    ('80', '0.0.0.0'), ('443', '0.0.0.0'),
}
assert 'build' not in frontend
assert frontend['deploy']['replicas'] == 1
assert frontend['environment']['MCP_ORIGINALS_ENABLED'] == '1'
assert frontend['environment']['MCP_PUBLIC_ALIASES'] == 'archive=legistar_documents'
assert '127.0.0.1' in frontend['environment']['MCP_ALLOWED_HOSTS'].split(',')
assert next(v for v in frontend['volumes'] if v['target'] == '/catalog')['read_only']
config = next(v for v in backend['volumes'] if v['target'] == '/etc/atx-query/manticore.conf')
assert config['source'] == str(root / 'deployment/manticore.production.conf')
assert config['read_only']
assert 'threads = 2' in Path(config['source']).read_text()
assert sum(int(s['mem_limit']) for s in services.values()) == 3200 * 1024**2
print('PASS: production profile normalizes with 3200 MiB container RAM ceilings;')
print('only Caddy is publicly bound; catalog is readonly; MCP has one admission authority.')
print('Parser/contract checks only, not cloud capacity, image or runtime acceptance.')
