"""Export the pinned AK0 module once for all .NET configurations."""

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
CORE = TOOLS.parents[1] / 'src' / 'CalCalc.Core'
SOURCE = CORE / 'calcalc_core.ak0'
BUNDLE = CORE / 'obj' / 'ak0' / 'bundle'


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build():
    revision = digest(SOURCE)
    version = digest(TOOLS / 'VERSION.json')
    library = f'ak0_CalCalcCore_{revision[:16]}.dll'
    bindings = 'CalCalcCore.g.cs'
    stamp = 'build.sha256'

    def fingerprint(folder):
        return '\n'.join((revision, version, digest(folder / bindings), digest(folder / library)))

    try:
        if (BUNDLE / stamp).read_text() == fingerprint(BUNDLE):
            for stale in BUNDLE.glob('ak0_CalCalcCore_*.dll'):
                if stale.name != library:
                    stale.unlink()
            print(f'AK0: up to date ({library})')
            return
    except FileNotFoundError:
        pass

    BUNDLE.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUNDLE.parent) as temp:
        stage = Path(temp) / 'bundle'
        result = subprocess.run(
            [sys.executable, '-B', TOOLS / 'ak0.py', 'export', SOURCE,
             '--name', 'CalCalcCore', '-o', stage], stdout=subprocess.PIPE,
        )
        if result.returncode:
            sys.stdout.buffer.write(result.stdout)
            sys.exit(result.returncode)
        manifest = json.loads((stage / 'ak0.json').read_bytes())
        if (manifest['revision'] != revision or manifest['library'] != library
                or manifest['library_sha256'] != digest(stage / library)):
            sys.exit('AK0: unexpected export revision or library checksum')
        (stage / stamp).write_text(fingerprint(stage))
        # Never mix bindings and DLLs from different exports.
        if BUNDLE.exists():
            shutil.rmtree(BUNDLE)
        stage.rename(BUNDLE)
        print(f'AK0: exported {library}')


if __name__ == '__main__':
    build()
