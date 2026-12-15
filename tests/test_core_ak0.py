"""Core & schema verification tests for CalCalc AK0/0.21 kernel and AK0/0.3 service."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / 'tools' / 'ak0'
CORE_SOURCE = ROOT / 'src' / 'CalCalc.Core' / 'calcalc_core.ak0'
BACKEND_DIR = ROOT / 'src' / 'CalCalc.Backend'
BACKEND_SOURCE = BACKEND_DIR / 'calcalc_backend.ak0'
SCHEMA_DDL = BACKEND_DIR / 'schema.sql'
EXPECTED_SCHEMA_FINGERPRINT = 'c8f2cd7cd24688cc27c0ca7f9b53237ac559faddd25cac0d30c0facef77a7fa0'


class Ak0CoreAndSchemaTests(unittest.TestCase):
    def test_core_module_checks_cleanly(self) -> None:
        res = subprocess.run(
            [sys.executable, '-B', str(TOOLS / 'ak0.py'), 'check', str(CORE_SOURCE)],
            capture_output=True,
            text=True,
            encoding='utf-8',
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        data = json.loads(res.stdout)
        self.assertTrue(data['ok'])
        self.assertEqual(data['language'], 'AK0/0.21')
        self.assertIn('for_entry', data['functions'])
        self.assertIn('goal_balance', data['functions'])

    def test_wasm_export_matches_core_source(self) -> None:
        res = subprocess.run(
            [sys.executable, '-B', str(TOOLS / 'build_core.py'), '--wasm'],
            capture_output=True,
            text=True,
            encoding='utf-8',
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        gen = ROOT / 'web' / 'src' / 'core' / 'generated'
        self.assertTrue((gen / 'calcalcCore.wasm').exists())
        self.assertTrue((gen / 'calcalcCore.g.ts').exists())
        self.assertGreater((gen / 'calcalcCore.wasm').stat().st_size, 1024)

    def test_backend_shares_single_core_and_exact_prod_schema_fingerprint(self) -> None:
        # Ensure single source of truth: no duplicate calcalc_core.ak0 under CalCalc.Backend.
        self.assertFalse((BACKEND_DIR / 'calcalc_core.ak0').exists())

        res = subprocess.run(
            [
                sys.executable, '-B', str(TOOLS / 'ak0.py'),
                'check', str(BACKEND_SOURCE),
                '--import-dir', str(BACKEND_DIR),
                '--import-dir', str(CORE_SOURCE.parent),
                '--schema-ddl', str(SCHEMA_DDL),
            ],
            capture_output=True,
            text=True,
            encoding='utf-8',
        )
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        data = json.loads(res.stdout)
        self.assertTrue(data['ok'])
        self.assertEqual(data['language'], 'AK0/0.3')
        self.assertTrue(data['schema_verified'])
        self.assertTrue(data['dqs_zero_verified'])
        self.assertEqual(data['schema_fingerprint'], EXPECTED_SCHEMA_FINGERPRINT)
        core_sha = hashlib.sha256(CORE_SOURCE.read_bytes()).hexdigest()
        self.assertEqual(data['imports']['calcalc_core'], core_sha)
        self.assertEqual(len(data['routes']), 34)

    def test_init_db_reproduces_exact_prod_schema_fingerprint(self) -> None:
        sys.path.insert(0, str(TOOLS))
        import init_db

        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / 'fresh.db'
            init_db.initialize_database(
                db_path,
                username='owner',
                password='CorrectHorseBatteryStaple1!',
                iterations=100_000,
            )
            con = sqlite3.connect(str(db_path))
            try:
                user_row = con.execute(
                    'SELECT Id, Username, NormalizedUsername, IsAdmin, IsEnabled, PasswordHash FROM Users'
                ).fetchone()
                self.assertEqual(user_row[0], init_db.LEGACY_OWNER_ID)
                self.assertEqual(user_row[1], 'owner')
                self.assertEqual(user_row[2], 'OWNER')
                self.assertEqual(user_row[3], 1)
                self.assertEqual(user_row[4], 1)
                self.assertIsNotNone(user_row[5])
            finally:
                con.close()

            res = subprocess.run(
                [
                    sys.executable, '-B', str(TOOLS / 'ak0.py'),
                    'check', str(BACKEND_SOURCE),
                    '--import-dir', str(BACKEND_DIR),
                    '--import-dir', str(CORE_SOURCE.parent),
                    '--verify-db', str(db_path),
                ],
                capture_output=True,
                text=True,
                encoding='utf-8',
            )
            self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
            data = json.loads(res.stdout)
            self.assertEqual(data['schema_fingerprint'], EXPECTED_SCHEMA_FINGERPRINT)


if __name__ == '__main__':
    unittest.main()
