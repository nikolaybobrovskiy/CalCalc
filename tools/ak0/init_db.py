"""Initialize a fresh CalCalc SQLite database from schema.sql with optional admin credentials."""

from __future__ import annotations

import argparse
import base64
import getpass
import hashlib
import os
from pathlib import Path
import secrets
import sqlite3
import struct
import sys
import uuid

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parents[1]
SCHEMA_DDL = ROOT / 'src' / 'CalCalc.Backend' / 'schema.sql'
LEGACY_OWNER_ID = '4CA1CA1C-0000-4000-8000-000000000001'
DEFAULT_ITERATIONS = 210_000


def hash_identity_v3_password(password: str, iterations: int = DEFAULT_ITERATIONS) -> str:
    """Encode a password in ASP.NET Core Identity v3 PBKDF2-HMAC-SHA512 format."""
    if not (12 <= len(password) <= 128):
        raise ValueError('Password must be 12-128 characters long')
    if not (100_000 <= iterations <= 2_000_000):
        raise ValueError('Iterations must be between 100000 and 2000000')
    salt = secrets.token_bytes(16)
    subkey = hashlib.pbkdf2_hmac('sha512', password.encode('utf-8'), salt, iterations, dklen=32)
    payload = b'\x01' + struct.pack('>III', 2, iterations, len(salt)) + salt + subkey
    return base64.b64encode(payload).decode('ascii')


def normalize_username(username: str) -> tuple[str, str]:
    trimmed = username.strip()
    if not (1 <= len(trimmed) <= 64) or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed):
        raise ValueError('Username must be 1-64 non-control characters')
    return trimmed, trimmed.upper()


def initialize_database(
    db_path: Path,
    *,
    username: str | None = None,
    password: str | None = None,
    iterations: int = DEFAULT_ITERATIONS,
    force: bool = False,
) -> None:
    if db_path.exists():
        if not force:
            raise FileExistsError(f'Database already exists: {db_path} (pass --force to recreate)')
        for suffix in ('', '-wal', '-shm'):
            p = Path(f'{db_path}{suffix}')
            if p.exists():
                p.unlink()

    db_path.parent.mkdir(parents=True, exist_ok=True)
    # Preserve exact CRLF/LF bytes inside sqlite_master SQL so schema_fingerprint matches production.
    ddl = SCHEMA_DDL.read_bytes().decode('utf-8-sig')

    if username is not None:
        clean_user, norm_user = normalize_username(username)
        if not password:
            raise ValueError('Password is required when --username is specified')
        pw_hash: str | None = hash_identity_v3_password(password, iterations=iterations)
    else:
        clean_user = '__uninitialized_legacy_owner__'
        norm_user = '__UNINITIALIZED_LEGACY_OWNER__'
        pw_hash = None

    con = sqlite3.connect(str(db_path))
    try:
        con.execute('PRAGMA foreign_keys=OFF;')
        con.executescript(ddl)
        con.execute('PRAGMA foreign_keys=ON;')
        con.execute('PRAGMA journal_mode=WAL;')
        con.execute('INSERT INTO SyncCounters (Id, Value) VALUES (1, 0);')
        con.execute(
            '''INSERT INTO Users
               (Id, Username, NormalizedUsername, PasswordHash, SecurityStamp, IsAdmin, IsEnabled)
               VALUES (?, ?, ?, ?, ?, 1, 1);''',
            (LEGACY_OWNER_ID, clean_user, norm_user, pw_hash, str(uuid.uuid4()).upper()),
        )
        con.commit()
    finally:
        con.close()


def main() -> None:
    parser = argparse.ArgumentParser(description='Create a fresh CalCalc SQLite database from schema.sql.')
    parser.add_argument('db_path', type=Path, help='Destination SQLite database file path')
    parser.add_argument('--username', help='Initial legacy-owner administrator username')
    parser.add_argument('--password-env', help='Read initial password from the named environment variable')
    parser.add_argument('--iterations', type=int, default=DEFAULT_ITERATIONS, help='PBKDF2-HMAC-SHA512 iterations (default: 210000)')
    parser.add_argument('--force', action='store_true', help='Overwrite an existing database file')
    args = parser.parse_args()

    password: str | None = None
    if args.username:
        if args.password_env:
            password = os.environ.get(args.password_env)
            if not password:
                sys.exit(f'Environment variable {args.password_env} is unset or empty')
        else:
            password = getpass.getpass('Initial administrator password (12-128 chars): ')

    initialize_database(
        args.db_path,
        username=args.username,
        password=password,
        iterations=args.iterations,
        force=args.force,
    )
    print(f'Initialized CalCalc database at {args.db_path}')


if __name__ == '__main__':
    main()
