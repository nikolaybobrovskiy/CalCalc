"""Load the embedded pure-safe-Rust Decimal96 runtime source.

Works identically from a source checkout and from a packaged `.pyz` zipapp.
"""

import hashlib
from pathlib import Path
from zipfile import ZipFile

RUNTIME_RELPATH = "runtime/decimal96.rs"


def _load_bytes() -> bytes:
    loader = globals().get("__loader__")
    if loader is not None:
        # zipimporter (when running from ak0.pyz) exposes `archive` and `get_data`.
        archive = getattr(loader, "archive", None)
        if archive:
            with ZipFile(archive, "r") as zf:
                return zf.read(RUNTIME_RELPATH)
    path = Path(__file__).resolve().parent / RUNTIME_RELPATH
    return path.read_bytes()


def rust_source() -> str:
    """Return the self-contained safe Rust `pub mod decimal96 { ... }` module."""
    return _load_bytes().decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")


def rust_source_sha256() -> str:
    """Return the SHA-256 hex digest of the runtime/decimal96.rs UTF-8 bytes."""
    return hashlib.sha256(_load_bytes()).hexdigest()
