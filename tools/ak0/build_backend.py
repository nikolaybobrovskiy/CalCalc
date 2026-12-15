"""Compile and build the standalone AK0/0.3 CalCalc backend (and optionally the Vue/WASM web bundle)."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parents[1]
CORE_DIR = ROOT / 'src' / 'CalCalc.Core'
BACKEND_DIR = ROOT / 'src' / 'CalCalc.Backend'
BACKEND_SOURCE = BACKEND_DIR / 'calcalc_backend.ak0'
SCHEMA_DDL = BACKEND_DIR / 'schema.sql'
RUNTIME_V3 = TOOLS / 'runtime_v3'
BUILD_CRATE = ROOT / 'build_out' / 'calcalc_backend'
DEFAULT_DIST = ROOT / 'dist'

# Exact SHA-256 fingerprint of the canonical CalCalc production SQLite schema (8 tables, indexes, 9 sync triggers).
EXPECTED_PROD_FINGERPRINT = 'c8f2cd7cd24688cc27c0ca7f9b53237ac559faddd25cac0d30c0facef77a7fa0'


def _exe(name: str) -> str:
    return f'{name}.exe' if os.name == 'nt' else name


def _run(cmd: list[str], *, cwd: Path | None = None, env: dict[str, str] | None = None, capture: bool = False) -> subprocess.CompletedProcess:
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        env=merged_env,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
        text=True,
        encoding='utf-8',
    )


def ensure_sql_verifier(offline: bool) -> Path:
    exe = RUNTIME_V3 / 'target' / 'release' / _exe('ak0_sql_verify')
    cmd = [
        'cargo', 'build',
        '--manifest-path', str(RUNTIME_V3 / 'Cargo.toml'),
        '--release', '--locked',
        '-p', 'ak0_sql_verify',
    ]
    if offline:
        cmd.append('--offline')
    res = _run(cmd, env={'CARGO_NET_OFFLINE': 'true'} if offline else None)
    if res.returncode != 0:
        sys.exit(res.returncode)
    if not exe.exists():
        sys.exit(f'AK0: missing verifier binary {exe}')
    return exe


def emit_service_crate(*, verify_db: Path | None, allow_schema_drift: bool) -> dict:
    cmd = [
        sys.executable, '-B', str(TOOLS / 'ak0.py'),
        'build', str(BACKEND_SOURCE),
        '--target', 'rust-service',
        '--import-dir', str(BACKEND_DIR),
        '--import-dir', str(CORE_DIR),
        '-o', str(BUILD_CRATE),
    ]
    if verify_db is not None:
        cmd.extend(['--verify-db', str(verify_db)])
    else:
        cmd.extend(['--schema-ddl', str(SCHEMA_DDL)])

    res = _run(cmd, capture=True)
    if res.returncode != 0:
        sys.stderr.write(res.stdout)
        sys.stderr.write(res.stderr)
        sys.exit(res.returncode)

    manifest = json.loads(res.stdout)
    if not (manifest.get('ok') and manifest.get('schema_verified') and manifest.get('dqs_zero_verified')):
        sys.exit(f'AK0: verification flags incomplete: {manifest}')

    fp = manifest.get('schema_fingerprint', '')
    if not fp:
        sys.exit('AK0: empty schema_fingerprint')
    if not allow_schema_drift and fp != EXPECTED_PROD_FINGERPRINT:
        sys.exit(
            f'AK0: schema_fingerprint mismatch!\n'
            f'  actual:   {fp}\n'
            f'  expected: {EXPECTED_PROD_FINGERPRINT}\n'
            f'Pass --allow-schema-drift only for intentional schema migrations.'
        )

    print(
        f"AK0: emitted {manifest['crate_name']} "
        f"({len(manifest.get('routes', []))} routes, "
        f"sqlite {manifest.get('sqlite_version')}, "
        f"schema_fingerprint={fp[:16]}...)"
    )
    return manifest


def build_rust_binary(*, debug: bool, offline: bool, test_auth: bool) -> Path:
    cargo_toml = BUILD_CRATE / 'Cargo.toml'
    cargo_lock = BUILD_CRATE / 'Cargo.lock'
    env = {'CARGO_NET_OFFLINE': 'true'} if offline else None

    if not cargo_lock.exists():
        gen = ['cargo', 'generate-lockfile', '--manifest-path', str(cargo_toml)]
        if offline:
            gen.append('--offline')
        res = _run(gen, env=env)
        if res.returncode != 0:
            sys.exit(res.returncode)

    cmd = [
        'cargo', 'build',
        '--manifest-path', str(cargo_toml),
        '--locked',
    ]
    if not debug:
        cmd.append('--release')
    if offline:
        cmd.append('--offline')
    if test_auth:
        cmd.extend(['--features', 'test-auth'])
    else:
        cmd.append('--no-default-features')

    res = _run(cmd, env=env)
    if res.returncode != 0:
        sys.exit(res.returncode)

    profile = 'debug' if debug else 'release'
    binary = BUILD_CRATE / 'target' / profile / _exe('calcalc_backend')
    if not binary.exists():
        sys.exit(f'AK0: expected binary not found at {binary}')
    return binary


def build_web(out_wwwroot: Path) -> None:
    web_dir = ROOT / 'web'
    npm = 'npm.cmd' if os.name == 'nt' else 'npm'
    if not (web_dir / 'node_modules').exists():
        res = _run([npm, 'ci'], cwd=web_dir)
        if res.returncode != 0:
            sys.exit(res.returncode)
    res = _run([npm, 'run', 'build'], cwd=web_dir)
    if res.returncode != 0:
        sys.exit(res.returncode)

    default_wwwroot = ROOT / 'dist' / 'wwwroot'
    if out_wwwroot.resolve() != default_wwwroot.resolve():
        if out_wwwroot.exists():
            shutil.rmtree(out_wwwroot)
        shutil.copytree(default_wwwroot, out_wwwroot)


def main() -> None:
    parser = argparse.ArgumentParser(description='Build standalone AK0/0.3 CalCalc backend.')
    parser.add_argument('--debug', action='store_true', help='Build debug binary instead of release')
    parser.add_argument('--online', action='store_true', help='Allow Cargo network access (default is offline)')
    parser.add_argument('--verify-db', type=Path, help='Verify against an existing SQLite DB instead of schema.sql')
    parser.add_argument('--allow-schema-drift', action='store_true', help='Allow a schema fingerprint different from the pinned prod fingerprint')
    parser.add_argument('--output-dir', '-o', type=Path, default=DEFAULT_DIST, help='Directory to copy built binary (default: dist/)')
    parser.add_argument('--with-web', action='store_true', help='Also build WASM core and Vue 3 SPA into <output-dir>/wwwroot')
    parser.add_argument('--check-only', action='store_true', help='Run ak0 check + SQL verification without compiling Rust')
    args = parser.parse_args()

    offline = not args.online
    ensure_sql_verifier(offline=offline)

    if args.check_only:
        cmd = [
            sys.executable, '-B', str(TOOLS / 'ak0.py'),
            'check', str(BACKEND_SOURCE),
            '--import-dir', str(BACKEND_DIR),
            '--import-dir', str(CORE_DIR),
        ]
        if args.verify_db:
            cmd.extend(['--verify-db', str(args.verify_db)])
        else:
            cmd.extend(['--schema-ddl', str(SCHEMA_DDL)])
        res = _run(cmd, capture=True)
        sys.stdout.write(res.stdout)
        sys.stderr.write(res.stderr)
        sys.exit(res.returncode)

    emit_service_crate(verify_db=args.verify_db, allow_schema_drift=args.allow_schema_drift)
    binary = build_rust_binary(debug=args.debug, offline=offline, test_auth=False)

    out_dir = args.output_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    target_bin = out_dir / binary.name
    shutil.copy2(binary, target_bin)
    print(f'AK0: built {target_bin} ({target_bin.stat().st_size:,} bytes)')

    if args.with_web:
        build_web(out_dir / 'wwwroot')
        print(f'AK0: web assets ready in {out_dir / "wwwroot"}')


if __name__ == '__main__':
    main()
