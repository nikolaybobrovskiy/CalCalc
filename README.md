# CalCalc

CalCalc is a multi-user calorie and macro log with private diaries and a shared
food/manufacturer/portion catalogue. Administrators create accounts; there is no
public registration. One native executable compiled from **AK0/0.3**
(`src/CalCalc.Backend/calcalc_backend.ak0`) serves a Vue 3 PWA and a JSON API over
a SQLite file. Shared domain rules (`src/CalCalc.Core/calcalc_core.ak0`) compile both
into the native server and into `#![no_std]` WebAssembly for offline client calculations.

AI photo recognition, estimates by name and voice entry are available to all enabled
users through one shared Hermes account. CalCalc logins and stored diaries stay separate,
but the upstream agent's tools are shared, not isolated per user. See the AI trust boundary in
[operations](docs/operations.md#label-photos-estimates-by-name--voice-entry-hermes).
The optional [quick-entry calculator](docs/operations.md#quick-entry-calculator-openai) sends only
the meal description to OpenAI through the backend, without Hermes or web search. Check or edit
the estimated totals and press Save to log the meal. Manual quick entry works without a key.
The design is in [docs/designs/calcalc.md](docs/designs/calcalc.md).

The interface supports English and Russian. The header menu's **Language** selector
defaults to **Automatic (browser)**, choosing the first supported browser language
(English otherwise). An explicit language choice is remembered on this device,
including after sign-out; selecting Automatic clears that override. Dates and voice
recognition follow the selected language. Food names and other user content are not translated.

## Prerequisites

- **Python 3.12+** (for the vendored AK0/0.3 compiler in `tools/ak0/`)
- **Rust toolchain (`cargo` / `rustc`)** with `wasm32-unknown-unknown` target (for the native backend and WASM core)
- **Node.js 26 (LTS)** with `npm` (for the front end in `web/`)

No .NET SDK or runtime is required.

## Repository layout

- `src/CalCalc.Core/calcalc_core.ak0` — canonical domain kernel (nutrition, macros, weekly goals), shared by both client WASM and backend
- `src/CalCalc.Backend/` — AK0/0.3 service (`calcalc_backend.ak0` + helper modules), canonical `schema.sql`, `host.json` (dev) and `host.prod.json` (prod template)
- `tools/ak0/` — vendored AK0/0.3 compiler, `runtime_v3` Rust runtime (with native Windows Service SCM & rotating file logging), `build_core.py`, `build_backend.py`, and `init_db.py`
- `web/` — Vue 3 + TypeScript + Vite PWA consuming the compiled WASM core
- `deploy/` — Windows Service install/update scripts and production host profile template
- `tests/` — AK0 core & backend end-to-end/security/sync/MCP test suites

## Build

Build both the native standalone backend (`dist/calcalc_backend.exe`) and the Vue 3 / WASM front end (`dist/wwwroot`):

```powershell
python -B tools/ak0/build_backend.py --with-web
```

`build_backend.py` verifies every SQL query and table against `src/CalCalc.Backend/schema.sql` under exact runtime SQLite (`DQS=0`), checks the canonical `schema_fingerprint`, and compiles `--release --offline --locked --no-default-features`.

## Run for development

1. Initialize a fresh local SQLite database with an administrator account:

```powershell
$env:CALCALC_INIT_PASSWORD = '<12-128 char password>'
python -B tools/ak0/init_db.py data/calcalc.db --username admin --password-env CALCALC_INIT_PASSWORD
Remove-Item Env:CALCALC_INIT_PASSWORD
```

2. Generate a local session signing key and start the backend on `http://127.0.0.1:5180`:

```powershell
$env:AK0_DB_PATH = (Resolve-Path data/calcalc.db).Path
$env:AK0_HOST_CONFIG = (Resolve-Path src/CalCalc.Backend/host.json).Path
$env:AK0_BIND = '127.0.0.1:5180'
$env:AK0_SESSION_KEY_HEX = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
.\dist\calcalc_backend.exe --console
```

Check health with `curl http://127.0.0.1:5180/api/health`.

3. Front end, with the Vite dev server proxying `/api` to `http://127.0.0.1:5180` (run `npm ci` once first):

```powershell
cd web
npm run dev
```

## Tests

```powershell
# Rust runtime tests (ak0_compat + ak0_runtime, including Windows Service SCM & logging)
cargo test --manifest-path tools/ak0/runtime_v3/Cargo.toml --offline --locked

# AK0 core + backend end-to-end, auth, CSRF/Origin, sync, Hermes/OFF stub & MCP suites
python -B -m unittest discover -s tests -v

# Front end (builds WASM core automatically via pre-scripts)
cd web
npm test
npm run lint
npm run build
```

## Staging & deployment

Stage a release build without touching a running service:

```powershell
.\UpdateProd.ps1 -StageOnly
```

Installing and updating the Windows service, configuring `host.prod.json`, secrets, logs,
and restoring backups are described in [docs/operations.md](docs/operations.md).
