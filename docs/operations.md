# CalCalc operations

This page covers running the standalone AK0/0.3 CalCalc server (`calcalc_backend.exe`) on Windows:
configuration (`host.prod.json`), environment variables, estimates via OpenAI, label photos & voice entry through Hermes,
the native Windows service, rotating logs, verified SQLite backups, and restoring a backup.

## Configuration & environment variables

Non-secret host settings live in a JSON host profile (see `deploy/host.prod.json.example` and
`src/CalCalc.Backend/host.prod.json`). Secrets are injected exclusively through environment
variables — never commit keys or tokens into JSON files.

| Variable | Default | Meaning |
|---|---|---|
| `AK0_DB_PATH` | `service.db` | Path to `calcalc.db` (must match the compiled `schema_fingerprint`) |
| `AK0_HOST_CONFIG` | unset | Path to `host.prod.json` (or `host.json` for local development) |
| `AK0_BIND` | `127.0.0.1:8080` | TCP bind address and port (production uses `127.0.0.1:5181`) |
| `AK0_SESSION_KEY_HEX` | required when cookie auth enabled | At least 32 cryptographically random bytes in hex for HMAC-SHA256 cookie signing; persist across restarts |
| `AK0_HERMES_KEY` | unset | Bearer token for Hermes upstream (`upstreams.hermes.bearer_env`) |
| `OPENAI_API_KEY` | unset | Server-only API key for the optional quick-entry calculator (`upstreams.openai.bearer_env`) |
| `AK0_MCP_TOKEN` | unset | Bearer token enabling stateless `POST /mcp` and voice entry (`bearer_token.token_env`) |
| `AK0_LOG_DIR` | optional | Early log folder used before `host.prod.json` is parsed (recommended for Windows Service troubleshooting) |
| `AK0_SERVICE_NAME` | `calcalc_backend` | Windows Service name (set to `CalCalc` in service environment) |

Relative paths in `host.prod.json` (such as `static_spa.root: "wwwroot"`) resolve against the
executable's directory when running as a Windows Service (because Windows starts services in
`C:\Windows\System32`), or against the current working directory in console mode. Keep `data/`
and `backups/` outside the install folder using absolute paths.

## Database schema & initialization

At startup `calcalc_backend.exe` verifies that `calcalc.db` matches the exact compiled SQLite
`schema_fingerprint` (`c8f2cd7cd24688cc27c0ca7f9b53237ac559faddd25cac0d30c0facef77a7fa0`) and
canonical timestamp invariants. It does not run automatic schema migrations at runtime.

- **Existing production database:** Stop the previous server first, take a consistent backup
  (including committed WAL), and point `AK0_DB_PATH` at `calcalc.db`. Existing ASP.NET Core
  Identity v3 password hashes interoperate seamlessly; browser session cookies do not (users
  simply sign in once after cutover).
- **Fresh database:** Initialize from `src/CalCalc.Backend/schema.sql` using `tools/ak0/init_db.py`:

```powershell
$env:CALCALC_INIT_PASSWORD = '<12-128 char password>'
python -B tools/ak0/init_db.py I:\progs\CalCalc\data\calcalc.db --username <admin> --password-env CALCALC_INIT_PASSWORD
Remove-Item Env:CALCALC_INIT_PASSWORD
```

## Users, passwords & sessions

Foods, manufacturers and portions are a **shared catalogue**: every enabled user can edit them.
Favourites and usage counters (`FoodUserStates`), diary entries (`Entries`), calorie goals, and
sync receipts (`SyncOps`) are private to each user. There is no public registration or password
recovery endpoint; administrators create and manage accounts in Admin.

- **Passwords:** Stored in ASP.NET Core Identity v3 format (`PBKDF2-HMAC-SHA512`).
  `host.prod.json` hashes new/reset passwords at **210,000 iterations** (existing hashes verify
  at their stored cost).
- **Cookies:** `CalCalc.Auth`, `HttpOnly`, `SameSite=Strict`, HMAC-SHA256 signed with
  `AK0_SESSION_KEY_HEX`, 30-day sliding lifetime (renewed after half-lifetime). Every request
  verifies the user's `SecurityStamp`, `IsEnabled` flag, and non-null `PasswordHash` against
  SQLite.
- **`cookie.secure_only`:** `host.prod.json` sets `"secure_only": true` so sessions can only be
  established over HTTPS (including trusted loopback `X-Forwarded-Proto: https`, e.g. Tailscale
  Serve). If you also need direct plain-HTTP sign-in on `http://127.0.0.1:5181`, set
  `"secure_only": false` (matching `.NET` `SameAsRequest`).
- **Logout & revocation:** `POST /api/auth/logout` clears the browser cookie without rotating
  `SecurityStamp`. To revoke all sessions for a user immediately, reset their password or disable
  the account; rotating `AK0_SESSION_KEY_HEX` and restarting invalidates all active cookies.
- **Login throttling:** In-memory 5-minute fixed windows allow at most 5 attempts per normalized
  username, 20 per peer IP (`client_ip()`, not `X-Forwarded-For`), and 200 globally (bounded to
  4096 buckets, fail-closed `429` with `Retry-After: 300` *before* account lookup and PBKDF2).
  Successful login refunds its own slot.

### HTTP API contract (version 7)

- `GET /api/health` is public (returns status and feature flags; AI flags are `true` for
  authenticated enabled users when configured).
- All other `/api/*` endpoints require `X-CalCalc-Api: 7` (mismatch returns `409` with
  `{"reload": true}`).
- Unsafe `/api/*` methods require `X-CalCalc-Request: 1` and same-origin `Origin` / Fetch Metadata.
- Protected data & admin endpoints (plus `/api/health/hermes`) require the session cookie and
  `X-CalCalc-User: <id from /api/auth/me>` (mismatch returns `409` `user_changed`).
- `POST /mcp` uses `Authorization: Bearer <AK0_MCP_TOKEN>` (constant-time check), independent of
  browser cookies and `SecurityStamp`.

## HTTPS reverse proxy (Tailscale Serve / local proxy)

Bind only to loopback (`127.0.0.1:5181`) and terminate TLS at a local proxy on the same host
(such as Tailscale Serve):

- Preserve the external `Host` header (including any non-default port) for origin checks.
- Strip client-supplied `X-Forwarded-Proto` and overwrite with `https` on the TLS listener.
- Pass SSE responses (`POST /mcp`) without buffering.
- Apply per-client edge rate limiting at the proxy, since loopback connections share the peer-IP
  login throttle bucket (20 / 300 s).

## Label photos, estimates by name & voice entry (Hermes)

**All enabled users share one Hermes account.** Configure `upstreams.hermes` (`enabled: true`,
`base_url`, `timeout_ms: 60000`, `max_timeout_ms: 120000`, `bearer_env: "AK0_HERMES_KEY"`,
`concurrency_gate: 1`, `gated_methods: ["POST"]`) and `strings` (`provider`, `model`, optional
`reasoningEffort`) in `host.prod.json`, and inject `AK0_HERMES_KEY` in the service environment.

- `GET /api/health/hermes` probes `{base_url}/v1/models` (3 s timeout, requires enabled signed-in user).
- `POST /api/recognitions` (multipart photo, `maxImageBytes: 2000000`),
  `POST /api/recognitions/by-name`, and `POST /api/recognitions/entry-text` (`entryTextTimeoutMs: 120000`)
  share a single POST concurrency gate (`429 busy` while another request is running, even if the caller disconnects).
- Voice entry also requires `AK0_MCP_TOKEN` and the CalCalc MCP server registered in Hermes:

```yaml
mcp_servers:
  calcalc:
    url: http://127.0.0.1:5181/mcp
    headers:
      Authorization: "Bearer <CALCALC_MCP_TOKEN>"
```

`POST /mcp` is stateless (single SSE event per JSON-RPC call, `202` for notifications) and maps
strictly to the enabled legacy owner (`4ca1ca1c-0000-4000-8000-000000000001`). It exposes read-only
`search_foods` and `recent_entries`.

## Quick-entry calculator (OpenAI)

This integration is **off by default** and independent of Hermes. To enable it:

1. In the active host profile, copy `upstreams.openai` from `deploy/host.prod.json.example`
   if upgrading an older profile, then set `upstreams.openai.enabled` to `true`. Keep
   `base_url` at `https://api.openai.com` and `bearer_env` at `OPENAI_API_KEY`. Do not replace
   other upstreams or overwrite the production profile. The optional `strings.quickMealModel`
   and `strings.quickMealReasoningEffort` settings default to `gpt-6.3-astra` and `high`.
2. Supply `OPENAI_API_KEY` in the backend process environment. For the Windows service,
   add a separate `OPENAI_API_KEY=…` entry to its existing `Environment` multi-string under
   `HKLM\SYSTEM\CurrentControlSet\Services\CalCalc`, preserving the other entries. Restrict
   access to service secrets. Install and update scripts preserve this entry; they do not
   import a key from Hermes or the installer’s shell. Never put it in JSON or the web bundle.
3. Restart the backend for changes to take effect. Without the configuration or key the
   calculator reports that it is unavailable; entering and saving values manually still works.

All enabled, signed-in users share the API billing account. Only a calculator tap sends the
trimmed description (up to 200 UTF-16 units) via `POST /api/recognitions/quick-meal` to the
backend. The backend makes one direct `POST /v1/responses` with `store: false`, no tools,
no history, no catalogue and no fallback. The supplied profile allows one in-flight estimate
with a 120 s timeout. Cancelling discards the result; it may not stop an already billed call.

CalCalc validates each consumed portion, sums the unrounded nutrients and rounds the totals
once to one decimal. A vague meal returns `422` with a clarification, never partial totals.
The form shows the assumed portions and lets the user correct the estimates. Only **Save**
writes a normal quick entry with its note and totals. No catalogue items are created.

## Barcodes and Open Food Facts

Configured under `upstreams.openFoodFacts` in `host.prod.json` (`https://world.openfoodfacts.org`,
8 s timeout, rolling 10 calls / 60 s rate limit, no automatic redirect following). Customize
`headers.User-Agent` with your contact email, or set `"enabled": false` for offline deployments.

## Native Windows Service

`calcalc_backend.exe` implements the Windows Service Control Manager (SCM) protocol natively (no
.NET hosting and no NSSM wrapper). It detects SCM automatically when launched by `services.exe`
(or explicitly with `--service`), sets its working directory to the install folder, transitions
`START_PENDING` -> `RUNNING` -> `STOP_PENDING` -> `STOPPED`, and shuts down Axum and SQLite
gracefully on `Stop-Service` / system shutdown. Use `--console` for interactive terminal runs.

### First-time install / cutover from .NET

1. Stop the old service and take an independent verified backup of `I:\progs\CalCalc\data\calcalc.db`.
2. Build and stage the AK0/0.3 binary and Vue/WASM bundle (non-elevated):

```powershell
.\UpdateProd.ps1 -StageOnly
```

3. Copy/cutover and update the Windows Service (elevated PowerShell):

```powershell
powershell -ExecutionPolicy Bypass -File deploy\update-service.ps1
```

(Or for a brand-new installation where the `CalCalc` service does not exist yet, run
`deploy\install-service.ps1` elevated.)

`deploy\update-service.ps1` preserves `I:\progs\CalCalc\app\host.prod.json`, `data/`, `backups/`,
and any existing `AK0_SESSION_KEY_HEX` in the service registry environment.

## Logs

Daily rotating UTF-8 log files are written to `logging.folder` (default production:
`I:\progs\CalCalc\data\logs\calcalc-YYYYMMDD.log`, keeping 7 days). Setting `AK0_LOG_DIR` in the
service environment ensures startup/configuration errors before `host.prod.json` is loaded are
also captured on disk.

## Backups & restore

Configured under `backup` in `host.prod.json` (`folder`, `prefix: "calcalc"`, `interval_seconds: 86400`,
`keep: 30`). Each snapshot uses SQLite `VACUUM INTO` to a private temporary file, verifies
`PRAGMA integrity_check == ok`, syncs to disk, and publishes atomically without ever overwriting
an existing file.

To restore a backup:

1. `Stop-Service CalCalc`
2. Remove `calcalc.db-wal` and `calcalc.db-shm` in `I:\progs\CalCalc\data`.
3. Copy the verified backup file over `I:\progs\CalCalc\data\calcalc.db`.
4. `Start-Service CalCalc` and verify `http://127.0.0.1:5181/api/health`.
5. Open the app on each synced device so devices ahead of the restored `ChangeSeq` receive a clean `reset` pull.
