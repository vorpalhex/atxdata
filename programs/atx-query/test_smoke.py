"""Opt-in Docker smoke test. Uses only a unique disposable project and volume."""
import json
import os
from pathlib import Path
import subprocess
import unittest
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parent


class ManticoreSmokeTest(unittest.TestCase):
    def test_search_health_limits_and_restart_persistence(self):
        self.assertTrue((ROOT / 'compose.yaml').is_file(), 'Missing Manticore Compose service')
        project = 'atx-query-test-' + uuid.uuid4().hex[:12]
        env = {**os.environ, 'MANTICORE_HTTP_PORT': '0',
               'MANTICORE_MEMORY': '1g', 'MANTICORE_CPUS': '1'}
        base = ['docker', 'compose', '--project-name', project,
                '--file', str(ROOT / 'compose.yaml')]

        def compose(*args):
            return subprocess.check_output(base + list(args), cwd=ROOT, env=env, text=True).strip()

        config = json.loads(compose('config', '--format', 'json'))
        self.assertEqual(set(config['services']), {'manticore'})
        service = config['services']['manticore']
        self.assertIn('@sha256:', service['image'])
        self.assertEqual(service['ports'][0]['host_ip'], '127.0.0.1')
        self.assertNotIn('container_name', service)
        try:
            compose('up', '--detach', '--wait', '--wait-timeout', '90')
            cid = compose('ps', '--quiet', 'manticore')
            info = json.loads(subprocess.check_output(['docker', 'inspect', cid], text=True))[0]
            self.assertEqual(info['State']['Health']['Status'], 'healthy')
            self.assertEqual(info['HostConfig']['Memory'], 1024 ** 3)
            self.assertEqual(info['HostConfig']['MemorySwap'], 1024 ** 3)
            self.assertEqual(info['HostConfig']['NanoCpus'], 10 ** 9)
            mounts = {m['Destination']: m for m in info['Mounts']}
            self.assertFalse(mounts['/etc/atx-query/manticore.conf']['RW'])
            self.assertEqual(mounts['/var/lib/manticore']['Type'], 'volume')
            port = compose('port', 'manticore', '9308').rsplit(':', 1)[1]

            def sql(query):
                request = urllib.request.Request(
                    f'http://127.0.0.1:{port}/sql?mode=raw',
                    data=query.encode(), headers={'Content-Type': 'text/plain'})
                with urllib.request.urlopen(request, timeout=10) as response:
                    parts = json.load(response)
                self.assertTrue(all(not part.get('error') for part in parts), parts)
                return parts[0].get('data', [])

            self.assertEqual(sql('SHOW TABLES'), [])
            sql("CREATE TABLE smoke (body text, vec float_vector knn_type='hnsw' "
                "knn_dims='4' hnsw_similarity='cosine')")
            sql("INSERT INTO smoke(id,body,vec) VALUES "
                "(1,'Austin budget grants',(1,0,0,0)),(2,'street repairs',(0,1,0,0))")
            sql('FLUSH RAMCHUNK smoke')
            self.assertEqual(sql("SELECT id FROM smoke WHERE MATCH('budget')")[0]['id'], 1)
            self.assertEqual(sql('SELECT id FROM smoke WHERE knn(vec,(1,0,0,0)) LIMIT 1')[0]['id'], 1)
            for operation in [('restart', 'manticore'),
                              ('up', '--detach', '--force-recreate')]:
                compose(*operation)
                compose('up', '--detach', '--wait', '--wait-timeout', '90')
                # A port-0 binding can change on restart/recreation.
                port = compose('port', 'manticore', '9308').rsplit(':', 1)[1]
                self.assertEqual(sql('SELECT count(*) AS n FROM smoke')[0]['n'], 2)
                self.assertEqual(sql('SELECT id FROM smoke WHERE knn(vec,(1,0,0,0)) LIMIT 1')[0]['id'], 1)
            print('Verified: SQL health, lexical/vector search, 1 GiB/1 CPU limits, restart/recreation persistence.')
        finally:
            # Never operate on the default project or an existing operator volume.
            compose('down', '--volumes', '--timeout', '30')


if __name__ == '__main__':
    unittest.main()
