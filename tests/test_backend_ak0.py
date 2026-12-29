"""End-to-end integration tests for the compiled standalone AK0/0.3 CalCalc backend."""

from __future__ import annotations

from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / 'tools' / 'ak0'
HOST_TEMPLATE = ROOT / 'src' / 'CalCalc.Backend' / 'host.json'
EXE_NAME = 'calcalc_backend.exe' if os.name == 'nt' else 'calcalc_backend'
BACKEND_BIN = ROOT / 'dist' / EXE_NAME
MINIMAL_PNG = (
    b'\x89PNG\r\n\x1a\n'
    b'\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde'
    b'\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0'
    b'\x00\x00\x00\x00IEND\xaeB`\x82'
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return int(s.getsockname()[1])


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _http(
    base_url: str,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes | dict | None = None,
    timeout: float = 10.0,
) -> tuple[int, dict[str, str], bytes]:
    hdrs = dict(headers or {})
    raw: bytes | None
    if isinstance(body, dict):
        raw = json.dumps(body).encode('utf-8')
        hdrs.setdefault('Content-Type', 'application/json')
    else:
        raw = body
    req = urllib.request.Request(f'{base_url}{path}', data=raw, method=method, headers=hdrs)
    try:
        with _OPENER.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as err:
        with err:
            return err.code, dict(err.headers.items()), err.read()


def _extract_cookie(headers: dict[str, str], name: str = 'CalCalc.Auth') -> str:
    for k, v in headers.items():
        if k.lower() == 'set-cookie' and v.startswith(f'{name}='):
            return v.split(';', 1)[0]
    return ''


class _StubState:
    def __init__(self) -> None:
        self.voice_food_uid: str = ''
        self.hermes_calls: list[str] = []
        self.off_calls: list[str] = []
        self.openai_key = secrets.token_hex(24)
        self.openai_calls: list[dict] = []
        self.openai_reply: tuple[int, dict] = (500, {})


def _start_stub_server(state: _StubState) -> tuple[ThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            return

        def do_GET(self) -> None:
            path_only = self.path.split('?', 1)[0]
            if path_only == '/v1/models':
                state.hermes_calls.append(self.path)
                self._json(200, {'data': [{'id': 'test-model'}]})
            elif path_only.startswith('/api/v2/product/'):
                state.off_calls.append(self.path)
                barcode = path_only.rsplit('/', 1)[-1]
                if barcode == '4600000000015':
                    self._json(200, {
                        'status': 1,
                        'product': {
                            'product_name': 'Stub Kefir 1%',
                            'brands': 'VkusVill',
                            'product_quantity_unit': 'g',
                            'nutriments': {
                                'energy-kcal_100g': 40,
                                'proteins_100g': 3.0,
                                'fat_100g': 1.0,
                                'carbohydrates_100g': 4.5,
                            },
                        },
                    })
                else:
                    self._json(404, {'status': 0})
            else:
                self._json(404, {'error': 'unknown'})

        def do_POST(self) -> None:
            length = int(self.headers.get('Content-Length', '0'))
            raw = self.rfile.read(length) if length else b''
            if self.path == '/v1/responses':
                state.openai_calls.append(json.loads(raw))
                if self.headers.get('Authorization') != f'Bearer {state.openai_key}':
                    self._json(401, {})
                else:
                    self._json(*state.openai_reply)
            elif self.path == '/v1/chat/completions':
                state.hermes_calls.append(self.path)
                payload = json.loads(raw.decode('utf-8'))
                msgs = json.dumps(payload.get('messages', []), ensure_ascii=False)
                if 'foodUid' in msgs or 'spokenName' in msgs:
                    content = json.dumps({
                        'items': [{
                            'spokenName': 'Stub Oats',
                            'foodUid': state.voice_food_uid,
                            'amount': 80,
                            'unit': 'g',
                        }],
                    })
                else:
                    content = json.dumps({
                        'kind': 'label',
                        'name': 'AI Greek Yogurt',
                        'basis': 'Per100g',
                        'kcal': 66,
                        'protein': 8.0,
                        'fat': 2.0,
                        'carbs': 4.0,
                        'portionGrams': 150,
                        'manufacturer': 'TestDairy',
                        'composition': None,
                    })
                self._json(200, {
                    'choices': [{'finish_reason': 'stop', 'message': {'content': content}}],
                })
            else:
                self._json(404, {'error': 'unknown'})

        def _json(self, code: int, body: dict) -> None:
            data = json.dumps(body).encode('utf-8')
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    srv = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f'http://127.0.0.1:{port}'


class CalCalcBackendIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if not BACKEND_BIN.exists():
            res = subprocess.run(
                [sys.executable, '-B', str(TOOLS / 'build_backend.py')],
                capture_output=True,
                text=True,
                encoding='utf-8',
            )
            if res.returncode != 0:
                raise RuntimeError(f'Failed to build calcalc_backend:\n{res.stdout}\n{res.stderr}')

        cls.tmp = tempfile.TemporaryDirectory()
        cls.tmp_path = Path(cls.tmp.name)
        cls.db_path = cls.tmp_path / 'calcalc.db'
        cls.log_dir = cls.tmp_path / 'logs'
        cls.backup_dir = cls.tmp_path / 'backups'
        cls.spa_dir = cls.tmp_path / 'wwwroot'
        cls.spa_dir.mkdir(parents=True)
        (cls.spa_dir / 'index.html').write_text('<!doctype html><html><body>CalCalc SPA</body></html>', encoding='utf-8')

        sys.path.insert(0, str(TOOLS))
        import init_db

        cls.owner_user = 'admin_owner'
        cls.owner_pass = 'AdminOwnerPassword123!'
        init_db.initialize_database(
            cls.db_path,
            username=cls.owner_user,
            password=cls.owner_pass,
            iterations=100_000,
        )

        cls.stub_state = _StubState()
        cls.stub_srv, cls.stub_url = _start_stub_server(cls.stub_state)

        profile = json.loads(HOST_TEMPLATE.read_text(encoding='utf-8'))
        profile['upstreams']['openFoodFacts']['base_url'] = cls.stub_url
        profile['upstreams']['hermes']['enabled'] = True
        profile['upstreams']['hermes']['base_url'] = cls.stub_url
        profile['upstreams']['openai'].update(enabled=True, base_url=cls.stub_url, timeout_ms=5000)
        profile['strings'].update(provider='stub', model='stub-model', reasoningEffort='')
        profile['static_spa'] = {'root': str(cls.spa_dir), 'exclude': ['/api', '/mcp']}
        profile['backup'] = {
            'folder': str(cls.backup_dir),
            'prefix': 'calcalc',
            'interval_seconds': 3600,
            'keep': 5,
        }
        profile['logging'] = {
            'folder': str(cls.log_dir),
            'prefix': 'calcalc',
            'keep_days': 7,
        }
        cls.host_cfg = cls.tmp_path / 'host.test.json'
        cls.host_cfg.write_text(json.dumps(profile, indent=2), encoding='utf-8')

        cls.port = _free_port()
        cls.base_url = f'http://127.0.0.1:{cls.port}'
        cls.mcp_token = secrets.token_hex(24)

        env = os.environ.copy()
        env.update({
            'AK0_DB_PATH': str(cls.db_path),
            'AK0_HOST_CONFIG': str(cls.host_cfg),
            'AK0_BIND': f'127.0.0.1:{cls.port}',
            'AK0_SESSION_KEY_HEX': secrets.token_hex(32),
            'AK0_HERMES_KEY': 'stub-hermes-secret',
            'OPENAI_API_KEY': cls.stub_state.openai_key,
            'AK0_MCP_TOKEN': cls.mcp_token,
            'AK0_LOG_DIR': str(cls.log_dir),
        })
        cls.proc = subprocess.Popen(
            [str(BACKEND_BIN), '--console'],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        deadline = time.time() + 15.0
        while time.time() < deadline:
            if cls.proc.poll() is not None:
                out, err = cls.proc.communicate()
                raise RuntimeError(f'Backend exited prematurely: {err.decode("utf-8", "replace")}')
            try:
                code, _, _ = _http(cls.base_url, 'GET', '/api/health', timeout=1.0)
                if code == 200:
                    break
            except Exception:
                time.sleep(0.1)
        else:
            cls.proc.terminate()
            raise RuntimeError('Backend did not become healthy within 15s')

    @classmethod
    def tearDownClass(cls) -> None:
        if hasattr(cls, 'proc') and cls.proc.poll() is None:
            cls.proc.terminate()
            try:
                cls.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cls.proc.kill()
        if hasattr(cls, 'stub_srv'):
            cls.stub_srv.shutdown()
            cls.stub_srv.server_close()
        if hasattr(cls, 'tmp'):
            cls.tmp.cleanup()

    def _login(self, username: str, password: str) -> tuple[str, dict]:
        code, hdrs, raw = _http(
            self.base_url,
            'POST',
            '/api/auth/login',
            headers={
                'X-CalCalc-Api': '7',
                'X-CalCalc-Request': '1',
                'Origin': self.base_url,
            },
            body={'username': username, 'password': password},
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        cookie = _extract_cookie(hdrs)
        self.assertTrue(cookie.startswith('CalCalc.Auth='))
        return cookie, json.loads(raw)

    def _auth_headers(self, cookie: str, user_id: str, *, unsafe: bool = False) -> dict[str, str]:
        h = {
            'Cookie': cookie,
            'X-CalCalc-Api': '7',
            'X-CalCalc-User': user_id,
            'Origin': self.base_url,
        }
        if unsafe:
            h['X-CalCalc-Request'] = '1'
        return h

    def test_01_health_spa_logging_and_backup(self) -> None:
        code, _, raw = _http(self.base_url, 'GET', '/api/health')
        self.assertEqual(code, 200)
        health = json.loads(raw)
        self.assertEqual(health['status'], 'ok')
        self.assertEqual(health['apiVersion'], 7)
        self.assertEqual(health['database'], 'ok')
        self.assertFalse(health['recognitionEnabled'])
        self.assertFalse(health['voiceEntryEnabled'])

        # SPA root and client-side route serve index.html; /api and traversal stay 404
        code, _, body = _http(self.base_url, 'GET', '/')
        self.assertEqual(code, 200)
        self.assertIn(b'CalCalc SPA', body)
        code, _, body = _http(self.base_url, 'GET', '/day/2026-12-15')
        self.assertEqual(code, 200)
        self.assertIn(b'CalCalc SPA', body)
        # Unauthenticated /api/* never falls back to index.html (rejected with 401 before routing)
        code, _, body = _http(self.base_url, 'GET', '/api/does-not-exist', headers={'X-CalCalc-Api': '7'})
        self.assertEqual(code, 401)
        self.assertNotIn(b'CalCalc SPA', body)

        # Rotating daily log file written
        log_files = list(self.log_dir.glob('calcalc-*.log'))
        self.assertTrue(log_files, 'Expected rotating log file in logs/')
        self.assertIn('listening on', log_files[0].read_text(encoding='utf-8'))

        # Background verified backup snapshot created shortly after startup
        deadline = time.time() + 5.0
        snaps: list[Path] = []
        while time.time() < deadline:
            snaps = list(self.backup_dir.glob('calcalc-*.db'))
            if snaps:
                break
            time.sleep(0.1)
        self.assertTrue(snaps, 'Expected verified startup backup snapshot')
        con = sqlite3.connect(f'file:{snaps[0].as_posix()}?mode=ro', uri=True)
        try:
            self.assertEqual(con.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        finally:
            con.close()

    def test_02_auth_security_guards_and_admin_isolation(self) -> None:
        cookie, me = self._login(self.owner_user, self.owner_pass)
        owner_id = me['id']
        self.assertTrue(me['isAdmin'])
        self.assertTrue(me['isLegacyOwner'])

        # Authenticated /api/health reveals enabled AI flags
        code, _, raw = _http(self.base_url, 'GET', '/api/health', headers={'Cookie': cookie})
        self.assertEqual(code, 200)
        health = json.loads(raw)
        self.assertTrue(health['recognitionEnabled'])
        self.assertTrue(health['voiceEntryEnabled'])
        self.assertTrue(health['openFoodFactsEnabled'])

        # Wrong API version -> 409 reload
        code, _, raw = _http(
            self.base_url, 'GET', '/api/auth/me',
            headers={'Cookie': cookie, 'X-CalCalc-Api': '6'},
        )
        self.assertEqual(code, 409)
        self.assertEqual(json.loads(raw), {'reload': True})

        # Missing X-CalCalc-User on protected data route -> 409 user_changed
        code, _, raw = _http(
            self.base_url, 'GET', '/api/manufacturers',
            headers={'Cookie': cookie, 'X-CalCalc-Api': '7'},
        )
        self.assertEqual(code, 409)
        self.assertEqual(json.loads(raw)['category'], 'user_changed')

        # Cross-origin unsafe request -> 403
        code, _, _ = _http(
            self.base_url, 'POST', '/api/manufacturers',
            headers={
                'Cookie': cookie,
                'X-CalCalc-Api': '7',
                'X-CalCalc-User': owner_id,
                'X-CalCalc-Request': '1',
                'Origin': 'https://evil.example',
            },
            body={'name': 'EvilCo'},
        )
        self.assertEqual(code, 403)

        # Admin creates a regular user
        code, _, raw = _http(
            self.base_url, 'POST', '/api/admin/users',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body={'username': 'alice', 'password': 'AliceStrongPassword1!', 'isAdmin': False},
        )
        self.assertEqual(code, 201, msg=raw.decode('utf-8', 'replace'))
        alice = json.loads(raw)
        alice_id = alice['id']

        alice_cookie, alice_me = self._login('alice', 'AliceStrongPassword1!')
        self.assertEqual(alice_me['id'], alice_id)
        self.assertFalse(alice_me['isAdmin'])

        # Non-admin blocked from /api/admin/users
        code, _, _ = _http(
            self.base_url, 'GET', '/api/admin/users',
            headers=self._auth_headers(alice_cookie, alice_id),
        )
        self.assertEqual(code, 403)

        # Password reset revokes Alice's existing session cookie immediately
        code, _, _ = _http(
            self.base_url, 'POST', f'/api/admin/users/{alice_id}/password',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body={'password': 'AliceNewPassword999!'},
        )
        self.assertEqual(code, 204)
        code, _, _ = _http(
            self.base_url, 'GET', '/api/auth/me',
            headers={'Cookie': alice_cookie, 'X-CalCalc-Api': '7'},
        )
        self.assertEqual(code, 401)

        # Login throttling: 5 bad attempts -> 6th returns 429 with Retry-After: 300
        for _ in range(5):
            code, _, _ = _http(
                self.base_url, 'POST', '/api/auth/login',
                headers={'X-CalCalc-Api': '7', 'X-CalCalc-Request': '1', 'Origin': self.base_url},
                body={'username': 'throttled_user', 'password': 'wrongpassword123'},
            )
            self.assertEqual(code, 401)
        code, hdrs, _ = _http(
            self.base_url, 'POST', '/api/auth/login',
            headers={'X-CalCalc-Api': '7', 'X-CalCalc-Request': '1', 'Origin': self.base_url},
            body={'username': 'throttled_user', 'password': 'wrongpassword123'},
        )
        self.assertEqual(code, 429)
        self.assertEqual(hdrs.get('retry-after') or hdrs.get('Retry-After'), '300')

    def test_03_domain_crud_goals_sync_ai_and_mcp(self) -> None:
        cookie, me = self._login(self.owner_user, self.owner_pass)
        owner_id = me['id']

        # 1. Manufacturer + Food + Favorite
        code, _, raw = _http(
            self.base_url, 'POST', '/api/manufacturers',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body={'name': 'Nordic Oats'},
        )
        self.assertEqual(code, 201, msg=raw.decode('utf-8', 'replace'))
        maker_id = json.loads(raw)['id']

        code, _, raw = _http(
            self.base_url, 'POST', '/api/foods',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body={
                'name': 'Stub Oats',
                'manufacturerId': maker_id,
                'basis': 'Per100g',
                'kcal': 350,
                'protein': 12.5,
                'fat': 6.0,
                'carbs': 60.0,
                'standardPortionGrams': 50,
                'isFavorite': False,
                'source': 'Manual',
                'portions': [{'name': 'bowl', 'grams': 50}],
                'barcode': '4600000000015',
            },
        )
        self.assertEqual(code, 201, msg=raw.decode('utf-8', 'replace'))
        food = json.loads(raw)
        food_id = food['id']

        # Read the generated Food Uid from SQLite for voice entry stub matching
        con = sqlite3.connect(f'file:{self.db_path.as_posix()}?mode=ro', uri=True)
        try:
            self.stub_state.voice_food_uid = con.execute(
                'SELECT Uid FROM Foods WHERE Id = ?', (food_id,)
            ).fetchone()[0]
        finally:
            con.close()

        code, _, _ = _http(
            self.base_url, 'POST', f'/api/foods/{food_id}/favorite',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
        )
        self.assertEqual(code, 204)

        # 2. Weekly per-weekday calorie goal + Entry + Day balance calculation (calcalc_core.ak0)
        code, _, raw = _http(
            self.base_url, 'PUT', '/api/calorie-goal',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body={
                'startDate': '2026-12-14',
                'days': {
                    'monday': 2000,
                    'tuesday': 2200,
                    'wednesday': 2000,
                    'thursday': 2000,
                    'friday': 2100,
                    'saturday': 2300,
                    'sunday': 2100,
                },
            },
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        self.assertEqual(json.loads(raw)['goal']['weeklyKcal'], 14700)

        entry_id = str(uuid.uuid4())
        code, _, raw = _http(
            self.base_url, 'POST', '/api/entries',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body={'id': entry_id, 'date': '2026-12-15', 'foodId': food_id, 'grams': 100},
        )
        self.assertEqual(code, 201, msg=raw.decode('utf-8', 'replace'))
        entry = json.loads(raw)
        self.assertEqual(entry['kcal'], 350)

        code, _, raw = _http(
            self.base_url, 'GET', '/api/days/2026-12-15',
            headers=self._auth_headers(cookie, owner_id),
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        day = json.loads(raw)
        self.assertEqual(day['totals']['kcal'], 350)
        # Mon (2000) + Tue (2200) = 4200 planned, 350 actual -> delta = -3850
        self.assertEqual(day['calorieGoal']['plannedKcal'], 4200)
        self.assertEqual(day['calorieGoal']['actualKcal'], 350)
        self.assertEqual(day['calorieGoal']['deltaKcal'], -3850)

        # 3. Offline Sync push (idempotent replay) + pull
        op_id = str(uuid.uuid4())
        m_uid = str(uuid.uuid4())
        push_body = {
            'ops': [{
                'opId': op_id,
                'type': 'UpsertManufacturer',
                'editedAt': '2026-12-15T12:00:00Z',
                'manufacturer': {'uid': m_uid, 'name': 'Synced Brand', 'isArchived': False},
            }],
        }
        code1, _, raw1 = _http(
            self.base_url, 'POST', '/api/sync/push',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body=push_body,
        )
        self.assertEqual(code1, 200, msg=raw1.decode('utf-8', 'replace'))
        self.assertEqual(json.loads(raw1)['results'][0]['status'], 'Applied')

        # Exact replay returns cached idempotent result
        code2, _, raw2 = _http(
            self.base_url, 'POST', '/api/sync/push',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body=push_body,
        )
        self.assertEqual(code2, 200)
        self.assertEqual(json.loads(raw2)['results'][0]['status'], 'Applied')

        code, _, raw = _http(
            self.base_url, 'GET', '/api/sync/pull?since=0&entriesFrom=2026-12-01&limit=100',
            headers=self._auth_headers(cookie, owner_id),
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        pulled = json.loads(raw)
        self.assertTrue(any(m['name'] == 'Synced Brand' for m in pulled['manufacturers']))
        self.assertEqual(pulled['goal']['startDate'], '2026-12-14')
        self.assertEqual(pulled['goal']['days']['tuesday'], 2200)
        self.assertEqual(pulled['kcalBeforeWindow'], 0)

        # An idle pull still carries the plan and an exclusive, moving history cutoff.
        for start, expected in [('2026-12-15', 0), ('2026-12-16', 350)]:
            code, _, raw = _http(
                self.base_url, 'GET', f"/api/sync/pull?since={pulled['cursor']}&entriesFrom={start}",
                headers=self._auth_headers(cookie, owner_id),
            )
            self.assertEqual(code, 200)
            page = json.loads(raw)
            self.assertEqual(page['entries'], [])
            self.assertEqual(page['goal'], pulled['goal'])
            self.assertEqual(page['kcalBeforeWindow'], expected)

        # Authenticated unknown /api/* returns 404 JSON problem (not SPA index.html)
        code, _, body = _http(
            self.base_url, 'GET', '/api/does-not-exist',
            headers=self._auth_headers(cookie, owner_id),
        )
        self.assertEqual(code, 404)
        self.assertNotIn(b'CalCalc SPA', body)

        # 4. OpenFoodFacts + Hermes health + by-name + multipart photo + entry-text
        code, _, raw = _http(
            self.base_url, 'GET', '/api/barcodes/4600000000015/openfoodfacts',
            headers=self._auth_headers(cookie, owner_id),
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        off = json.loads(raw)
        self.assertEqual(off['proposal']['name'], 'Stub Kefir 1%')
        self.assertEqual(off['proposal']['kcal'], 40)

        code, _, raw = _http(
            self.base_url, 'GET', '/api/health/hermes',
            headers=self._auth_headers(cookie, owner_id),
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        self.assertEqual(json.loads(raw)['status'], 'ok')

        code, _, raw = _http(
            self.base_url, 'POST', '/api/recognitions/by-name',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body={'name': 'Greek Yogurt'},
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        self.assertEqual(json.loads(raw)['proposal']['name'], 'AI Greek Yogurt')

        boundary = '----CalCalcTestBoundary'
        mp_body = (
            f'--{boundary}\r\n'
            f'Content-Disposition: form-data; name="image"; filename="label.png"\r\n'
            f'Content-Type: image/png\r\n\r\n'
        ).encode('ascii') + MINIMAL_PNG + f'\r\n--{boundary}--\r\n'.encode('ascii')
        mp_headers = self._auth_headers(cookie, owner_id, unsafe=True)
        mp_headers['Content-Type'] = f'multipart/form-data; boundary={boundary}'
        code, _, raw = _http(self.base_url, 'POST', '/api/recognitions', headers=mp_headers, body=mp_body)
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        self.assertEqual(json.loads(raw)['proposal']['name'], 'AI Greek Yogurt')

        code, _, raw = _http(
            self.base_url, 'POST', '/api/recognitions/entry-text',
            headers=self._auth_headers(cookie, owner_id, unsafe=True),
            body={'text': '80g oats', 'date': '2026-12-15'},
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        voice_resp = json.loads(raw)
        self.assertEqual(len(voice_resp['items']), 1)
        self.assertEqual(voice_resp['items'][0]['foodUid'].lower(), self.stub_state.voice_food_uid.lower())
        self.assertEqual(voice_resp['items'][0]['grams'], 80)
        self.assertEqual(voice_resp['items'][0]['totals']['kcal'], 280)

        # 5. Stateless POST /mcp (Bearer auth + tools/list + search_foods + recent_entries)
        code, _, _ = _http(
            self.base_url, 'POST', '/mcp',
            headers={'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'},
            body={'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'},
        )
        self.assertEqual(code, 401)

        mcp_hdrs = {
            'Authorization': f'Bearer {self.mcp_token}',
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
        }
        code, _, raw = _http(
            self.base_url, 'POST', '/mcp', headers=mcp_hdrs,
            body={
                'jsonrpc': '2.0', 'id': 2, 'method': 'tools/call',
                'params': {'name': 'search_foods', 'arguments': {'query': 'Oats', 'limit': 5}},
            },
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        text = raw.decode('utf-8')
        self.assertIn('data: ', text)
        sse_json = json.loads(text.split('data: ', 1)[1].strip())
        self.assertIn('Stub Oats', sse_json['result']['content'][0]['text'])

        code, _, raw = _http(
            self.base_url, 'POST', '/mcp', headers=mcp_hdrs,
            body={
                'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call',
                'params': {'name': 'recent_entries', 'arguments': {'from': '2026-12-15', 'to': '2026-12-15'}},
            },
        )
        self.assertEqual(code, 200, msg=raw.decode('utf-8', 'replace'))
        sse_json = json.loads(raw.decode('utf-8').split('data: ', 1)[1].strip())
        self.assertIn('Stub Oats', sse_json['result']['content'][0]['text'])


    def test_quick_meal_estimates_whole_portions_without_writes(self) -> None:
        cookie, me = self._login(self.owner_user, self.owner_pass)
        description = 'Два яйца и "яблоко"'
        items = [
            dict(name='Яйца', grams=100, kcal=157.24, protein=12.64, fat=10.5, carbs=1.1),
            dict(name='Яблоко', grams=160, kcal=82.41, protein=1.71, fat=0.3, carbs=18.2),
        ]
        proposal = dict(items=items, assumptions='Яйца без масла.', reason='')
        self.stub_state.openai_reply = (200, _response(proposal))
        before = len(self.stub_state.openai_calls), len(self.stub_state.hermes_calls)
        with closing(sqlite3.connect(self.db_path)) as db:
            def counts():
                return db.execute('SELECT (SELECT count(*) FROM Entries), (SELECT count(*) FROM Foods), '
                                  '(SELECT count(*) FROM SyncOps)').fetchone()
            saved = counts()
            code, _, raw = _http(
                self.base_url, 'POST', '/api/recognitions/quick-meal',
                headers=self._auth_headers(cookie, me['id'], unsafe=True),
                body={'description': f'  {description}  '},
            )
            self.assertEqual(code, 200, raw)
            self.assertEqual(counts(), saved)
        result = json.loads(raw)
        self.assertEqual(result['totals'], dict(kcal=239.7, protein=14.4, fat=10.8, carbs=19.3))
        self.assertEqual(result['items'], items)
        self.assertEqual(result['assumptions'], proposal['assumptions'])
        self.assertEqual(len(self.stub_state.hermes_calls), before[1])
        self.assertEqual(len(self.stub_state.openai_calls), before[0] + 1)
        sent = self.stub_state.openai_calls[-1]
        self.assertEqual(sent['model'], 'gpt-6.3-astra')
        self.assertEqual(sent['reasoning'], {'effort': 'high'})
        self.assertEqual(sent['tools'], [])
        self.assertEqual(sent['tool_choice'], 'none')
        self.assertIs(sent['store'], False)
        self.assertEqual(json.loads(sent['input']), {'description': description})
        self.assertNotIn(description, sent['instructions'])
        self.assertIn('Russia', sent['instructions'])
        fmt = sent['text']['format']
        self.assertEqual(fmt['type'], 'json_schema')
        self.assertIs(fmt['strict'], True)
        for schema in (fmt['schema'], fmt['schema']['properties']['items']['items']):
            self.assertIs(schema['additionalProperties'], False)
            self.assertEqual(set(schema['properties']), set(schema['required']))

    def test_quick_meal_checks_input_before_inference(self) -> None:
        cookie, me = self._login(self.owner_user, self.owner_pass)
        headers = self._auth_headers(cookie, me['id'], unsafe=True)
        path = '/api/recognitions/quick-meal'
        before = len(self.stub_state.openai_calls)
        for key, status in (('Cookie', 401), ('X-CalCalc-Request', 403), ('X-CalCalc-User', 409)):
            missing = {k: v for k, v in headers.items() if k != key}
            code, _, _ = _http(self.base_url, 'POST', path, headers=missing, body={'description': 'Egg'})
            self.assertEqual(code, status, key)
        for body in ({}, {'description': '   '}, {'description': 42}, {'description': 'x' * 201},
                     {'description': '🍎' * 101}, b'{"description":"egg","description":"toast"}'):
            code, _, _ = _http(self.base_url, 'POST', path, headers={**headers, 'Content-Type': 'application/json'}, body=body)
            self.assertEqual(code, 400)
        self.assertEqual(len(self.stub_state.openai_calls), before)

    def test_quick_meal_checks_each_portion_and_explains_zero_calories(self) -> None:
        cookie, me = self._login(self.owner_user, self.owner_pass)
        headers = self._auth_headers(cookie, me['id'], unsafe=True)
        water = dict(name='Water', grams=250, kcal=0, protein=0, fat=0, carbs=0)
        oil = dict(name='Oil', grams=10, kcal=90, protein=0, fat=10, carbs=0)

        def estimate(items):
            self.stub_state.openai_reply = (200, _response(dict(items=items, assumptions='', reason='')))
            code, _, raw = _http(self.base_url, 'POST', '/api/recognitions/quick-meal', headers=headers,
                                 body={'description': ', '.join(i['name'] for i in items)})
            return code, json.loads(raw)

        for invalid in (dict(name='Chocolate', grams=25, kcal=490, protein=6, fat=30, carbs=50),
                        dict(oil, kcal=96), dict(oil, protein=1)):
            with self.subTest(item=invalid):
                # Another item's water must not compensate for impossible numbers.
                status, result = estimate([water, invalid])
                self.assertEqual(status, 502)
                self.assertEqual(result['category'], 'invalid_response')
                self.assertNotIn('totals', result)
        status, result = estimate([water])
        self.assertEqual(status, 422)
        self.assertEqual(result['category'], 'zero_calories')
        self.assertNotIn('totals', result)
        for macro in ('protein', 'fat', 'carbs'):
            for kcal in (0, 0.04):
                with self.subTest(macro=macro, kcal=kcal):
                    status, result = estimate([{**water, 'kcal': kcal, macro: 0.1}])
                    self.assertEqual((status, result['category']), (422, 'zero_calories'))
                    self.assertNotIn('totals', result)
            with self.subTest(over_limit=macro):
                status, result = estimate([{**water, macro: 0.1}] * 2)
                self.assertEqual((status, result['category']), (502, 'invalid_response'))
                self.assertNotIn('totals', result)
        status, result = estimate([dict(water, kcal=0.05, carbs=0.1)])
        self.assertEqual(status, 200)
        self.assertEqual(result['totals']['kcal'], 0.1)
        status, result = estimate([water, oil])
        self.assertEqual(status, 200)
        self.assertEqual(result['totals'], dict(kcal=90, protein=0, fat=10, carbs=0))

    def test_quick_meal_declines_and_bad_answers_do_not_fill_partially(self) -> None:
        cookie, me = self._login(self.owner_user, self.owner_pass)
        headers = self._auth_headers(cookie, me['id'], unsafe=True)

        def send(answer, status=200):
            self.stub_state.openai_reply = (status, answer)
            code, _, raw = _http(self.base_url, 'POST', '/api/recognitions/quick-meal', headers=headers,
                                 body={'description': 'Обед на работе'})
            self.assertNotIn(b'totals', raw)
            self.assertNotIn(b'PRIVATE_ERROR', raw)
            return code, json.loads(raw)

        reason = 'Что было на обед?'
        code, problem = send(_response(dict(items=[], assumptions='', reason=reason)))
        self.assertEqual((code, problem['category'], problem['reason']), (422, 'unreadable', reason))
        item = dict(name='Egg', grams=50, kcal=77, fat=5, protein=6, carbs=1)
        proposal = dict(items=[item], assumptions='', reason='')
        refused = _response(proposal)
        refused['output'][1]['content'] = [{'type': 'refusal', 'refusal': 'PRIVATE_ERROR'}]
        duplicate = _response(proposal)
        duplicate['output'].append(duplicate['output'][1])
        commentary = _response(proposal)
        commentary['output'][1]['phase'] = 'commentary'
        for answer in (refused, duplicate, {**_response(proposal), 'status': 'incomplete'},
                       _response({**proposal, 'items': []}), _response({**proposal, 'reason': reason}),
                       _response({**proposal, 'items': [item] * 21}),
                       _response({**proposal, 'items': [dict(item, kcal=0)]}),
                       _response({**proposal, 'items': [item, dict(item, kcal=10000)]}),
                       _response({**proposal, 'items': [item, dict(item, protein=1000)]})):
            code, problem = send(answer)
            self.assertEqual((code, problem['category']), (502, 'invalid_response'))
        for key, value in (('name', ' '), ('grams', 0), ('fat', -0.1), ('protein', '1'), ('carbs', None),
                           ('kcal', 10**32)):
            with self.subTest(key=key):
                code, problem = send(_response({**proposal, 'items': [item, {**item, key: value}]}))
                self.assertEqual((code, problem['category']), (502, 'invalid_response'))
        for status, expected in ((401, 502), (429, 429), (500, 502)):
            code, _ = send({'error': 'PRIVATE_ERROR'}, status)
            self.assertEqual(code, expected)
        for invalid in (commentary, _response({**proposal, 'items': [dict(item, basis='Per100g')]})):
            with self.subTest(invalid=invalid):
                code, problem = send(invalid)
                self.assertEqual((code, problem['category']), (502, 'invalid_response'))


def _response(proposal: dict) -> dict:
    return {'status': 'completed', 'error': None, 'incomplete_details': None, 'output': [
        {'type': 'reasoning', 'summary': []},
        {'type': 'message', 'role': 'assistant', 'status': 'completed', 'content': [
            {'type': 'output_text', 'text': json.dumps(proposal)},
        ]},
    ]}


if __name__ == '__main__':
    unittest.main()
