# CalCalc operations

This page covers running CalCalc on the Windows PC: settings, label photos through
Hermes, the Windows service, logs, backups and restoring a backup.

## Settings

Settings live in `appsettings.json` in the install folder. Environment variables
(for example `Storage__DataFolder`) override them. User secrets are read only in
development (`dotnet run`), not by the installed service.

| Setting | Default | Meaning |
|---|---|---|
| `Kestrel:Endpoints:Http:Url` | `http://127.0.0.1:5180` | Address and port the server listens on |
| `Storage:DataFolder` | `data` | Folder for `calcalc.db` and the `logs` folder |
| `Backup:Folder` | `backups` | Folder for database backup copies |
| `Backup:Keep` | `30` | Number of daily backup copies kept |
| `Serilog:MinimumLevel` | `Information` | Log levels |
| `Hermes:BaseUrl`, `Hermes:ApiKey`, `Hermes:Provider`, `Hermes:Model` | empty | Label photos through Hermes; see [Label photos (Hermes)](#label-photos-hermes) |
| `Mcp:Token` | empty | Legacy-owner read-only MCP credential; see [Voice entry](#voice-entry) |
| `Auth:BootstrapUsername`, `Auth:BootstrapPassword` | empty | One-time legacy-owner initialization; remove both after setup |
| `OpenFoodFacts:Enabled`, `OpenFoodFacts:ContactEmail` | `true`, empty | Barcode lookup in Open Food Facts; see [Barcodes and Open Food Facts](#barcodes-and-open-food-facts) |

A relative `Storage:DataFolder` or `Backup:Folder` is resolved against the install
folder, not the working directory (a Windows service starts in `System32`). For the
installed service use absolute paths, for example:

```json
{
  "Kestrel": { "Endpoints": { "Http": { "Url": "http://127.0.0.1:5180" } } },
  "Storage": { "DataFolder": "D:\\CalCalc\\data" },
  "Backup": { "Folder": "D:\\CalCalc\\backups", "Keep": 30 }
}
```

Keep the data and backup folders outside the install folder, so that publishing a new
build never touches them. Keep the backup folder on a different disk or a synced
folder if you can.

## Users and first administrator

Foods, manufacturers and portions are a **shared catalogue**: every enabled user can
edit them. Favourites and usage counters (use count, last used) are **per user**: they
rank only that user's search, and one user's toggles and logging never change another's.
Entries (including
quick-entry notes, daily totals and deleted-entry tombstones) and sync-operation
receipts are private to their user. An administrator manages accounts, not another
user's diary; the ordinary data API always uses the signed-in user's identity.
There is no public registration or password-recovery endpoint.

On a new database or a single-user upgrade, migrations create the fixed legacy owner
`4ca1ca1c-0000-4000-8000-000000000001`. All existing entries, including deleted entries,
and existing operation receipts belong to that owner, as do the favourites and usage counters
that foods carried before they became per user (the `PerUserFoodState` migration); every
other account starts with no favourites and no usage. It is an administrator, but
has **no usable password** until initialized. The placeholder username is not a login.

1. Before starting the upgraded service, provide `Auth__BootstrapUsername` and
   `Auth__BootstrapPassword` to its environment (or the equivalent configuration
   keys). Use your deployment's protected secret mechanism, not a committed config
   file. For development only, `dotnet user-secrets` is also supported.
2. Choose a username of 1–64 non-control characters (trimmed, case-insensitive and
   unique) and a password of 12–128 characters. Do not reuse an example password.
3. Start the app. Migration/backup runs first, then bootstrap initializes the owner
   if its password hash is still null. Invalid/missing bootstrap values leave login
   disabled and emit a warning; no default password is installed.
4. Sign in and confirm the legacy diary is present. Remove **both** bootstrap values
   from the service's environment/configuration (and development user secrets, if
   used), then restart. Existing credentials remain unchanged. Bootstrap is not a
   password-reset mechanism and cannot overwrite an initialized account.
5. Use the Admin screen to create additional users and assign initial passwords;
   send those passwords out of band. Administrators can rename users, change roles,
   disable/enable accounts and reset passwords. The final enabled administrator
   cannot be disabled or demoted, including concurrent attempts.

Passwords are stored as ASP.NET Core password hashes, not plaintext. Cookies are
HttpOnly, SameSite=Strict, persistent (they survive browser restarts) and valid for
30 days from sign-in. Sliding renewal follows the ASP.NET Core policy: a request made
after more than half of the lifetime (15 days) has passed issues a fresh 30-day
cookie; earlier requests do not re-issue it, so a session idle for 30 days after
its last renewal (at most 30 days after the last request) expires and
must sign in again. The security stamp, disabled-account and password checks run on
every request, so a password reset or disable invalidates a cookie immediately, not
at expiry. Cookies are Secure on HTTPS (including trusted forwarded HTTPS below). Password resets,
disable/enable, role changes and renames invalidate existing cookies on their next
request. A disabled account cannot log in or use a token mapped to it. Protect the
SQLite database and backups: they contain private diaries and password hashes.
Persist and protect the service account's ASP.NET Core Data Protection key storage
if login cookies must survive reinstall/restart; losing the keys requires sign-in
again, not a database reset.

Login failures return generic `401` responses for unknown, disabled, uninitialized
and wrong-password accounts. In-memory five-minute budgets allow at most 5 failed
(or in-flight) attempts per normalized username, 20 per peer IP, and 200 globally;
successful attempts refund their slot. A denied attempt returns `429` with
`Retry-After: 300`. State is bounded to 4096 keys and expires; it resets on process
restart and is not a distributed or persistent lockout. A loopback proxy shares the
peer-IP budget across its users: the app does not trust arbitrary client-supplied
`X-Forwarded-For`. Apply independent edge abuse protection for an exposed deployment.

### HTTP API contract (version 7)

- `GET /api/auth/me`: `200` with `{id, username, isAdmin, isEnabled, isLegacyOwner}`
  or `401`. `POST /api/auth/login` accepts `{username,password}` and returns the same
  user plus a cookie. `POST /api/auth/logout` returns `204` and clears the cookie.
- Every unsafe `/api` request (including login/logout) needs `X-CalCalc-Request: 1`.
  Data requests, including admin and `/api/health/hermes`, additionally require the
  cookie and `X-CalCalc-User: <id from /api/auth/me>`, on reads as well as writes.
  A missing/mismatched identity header returns `409` with category `user_changed`;
  stop the old account's sync work and recheck the session. Auth endpoints themselves
  do not require the identity header. There is no CORS permission for other sites;
  mismatched Origin and cross-site Fetch Metadata are rejected.
- `GET /api/admin/users`, `POST /api/admin/users` (`{username,password,isAdmin}`),
  `PUT /api/admin/users/{id}` (`{username,isAdmin,isEnabled}`), and
  `POST /api/admin/users/{id}/password` (`{password}`) require an administrator.
  They return `200`, `201`, `200`, and `204` respectively on success.
- `GET /api/health` is public and contains status/feature flags, not diary data.
  AI flags are true for enabled, authenticated accounts when Hermes is configured.
  `/api/health/hermes` uses the shared connection and requires an enabled account.
  `/mcp` uses its separate Bearer credential, never browser identity headers.
- Send `X-CalCalc-Api: 7` for version checking. A mismatched version returns `409`
  with `reload`; update/reload the client before retrying. Do not retry an old
  account's waiting writes under a different account.

## Port

Change `Kestrel:Endpoints:Http:Url` to use another port. Keep `127.0.0.1` unless the
app must be reached from other machines; access from the phone goes through the
user's own access path (for example Tailscale). Login is required for data APIs, but
keep the backend port private and use HTTPS for access from other machines.

The phone must open the app over HTTPS (for example a Tailscale Serve `https://` address).
Over plain `http://` to another machine the browser does not install the app or run the
service worker.

### HTTPS reverse proxy (including Tailscale Serve/Funnel)

The app processes `X-Forwarded-Proto` **before** authentication and origin checks,
with a one-hop limit and the framework's default trusted loopback proxies/networks
(`127.0.0.0/8` and `::1`). Non-loopback peers cannot spoof the effective HTTPS
scheme. `X-Forwarded-Host` and `X-Forwarded-For` are not accepted by this middleware.
The local TLS-terminating proxy must preserve the external `Host`, overwrite/strip
untrusted incoming forwarded-proto headers, and send `X-Forwarded-Proto: https`.
Then browser Origin matches the external HTTPS origin and login gets a Secure
cookie, even though the proxy-to-Kestrel hop is HTTP. Direct localhost HTTP remains
usable for development. Do not enable the broad
`ASPNETCORE_FORWARDEDHEADERS_ENABLED` switch or clear trusted proxy lists. A remote
proxy topology needs a deliberately reviewed explicit trust configuration; it is
not automatically trusted by this build. Validate a real HTTPS login and write at
the deployment's public address after upgrade; no production deployment was
performed as part of the implementation.

## Offline use

Each device keeps its own copy of the data in the browser (IndexedDB): all foods,
manufacturers and portions, and the entries of the last 30 days. Screens read and write
this copy, so logging works without a connection. Changes wait on the device and are sent
when the server can be reached: when the app starts, when the connection comes back, when
the app comes to the front, after each change while online, every 60 s while changes wait,
and on "Sync now". Days older than 30 days load from the server and need a connection;
offline they show "Not available offline".

**Loading the app offline needs a secure context.** The browser runs the service worker
that keeps the app itself (the app shell) only on `https://` pages or on
`http://localhost` / `http://127.0.0.1`. On the phone that means the Tailscale HTTPS
address (Tailscale Serve), for example `https://<pc-name>.<tailnet>.ts.net/`. Open the
app there while online, then close and reopen it (or reload it) once: the service worker
installs on the first load and serves the app from the next one. Add the app to the home
screen from that address. From then on it opens with no connection at all, and its data
comes from the device.

Over plain `http://` to the PC's LAN address (for example `http://192.168.1.10:5180`)
there is no service worker: the app does not open without a connection. IndexedDB and
the waiting changes still work while the page stays open, so a short loss of Wi-Fi does
not lose input, but a reload while offline shows the browser's error page. The changes
are still on the device and go out the next time the app is opened online. Each address
(HTTPS and HTTP, or two hostnames) has its own copy on the device, with its own waiting
changes; use one address per device.

**The status in the header** shows one of:

| Status | Meaning |
|---|---|
| Synced | Online, and every change on this device is on the server |
| N changes pending | Changes wait on this device; tap to sync now |
| Syncing… | A sync is running |
| Offline · N changes pending | The browser reports no connection; changes are kept on the device |
| Sync error | The last sync failed (for example the PC is off); tap to see the error and "Sync now". With changes waiting it reads "N changes pending · sync error", and a tap syncs now and shows the error. The app tries again after 2 s, 4 s, 8 s … up to every 60 s |
| N changes not accepted | The server refused a change; tap to see why |

An item with a waiting change has a ↻ mark in the day list and in search; one the server
did not accept has a red ! mark. The server refuses a change when it no longer fits the
data, for example an entry for a food that another device archived meanwhile, or a food
that uses a manufacturer archived elsewhere. Open the item (from its row, or "Fix" in the
status details) and either correct and save it, which replaces the refused change, or
tap "Discard change", which puts back the server's version. A change that was overwritten
by a newer change from another device is not an error: a message says so, and the newer
change stays.

To start a device over (for example after testing), clear the site data for the app's
address in the browser settings. Waiting changes on that device are lost, so check that
the status says "Synced" first.

## Label photos (Hermes)

**All enabled users share one Hermes account.** Authenticated members and administrators
can call `POST /api/recognitions`, `/api/recognitions/by-name` and
`/api/recognitions/entry-text` using the same configured credentials, provider and model.
They keep separate CalCalc logins and stored diaries; anonymous and disabled accounts
cannot use AI. Health flags expose available AI controls to enabled signed-in users.
Shared upstream tool access is intentional; see the trust boundary below.

The camera icon in the search field of the Add screen sends a photo of a food label to
Hermes, which reads the name, nutrition values, basis, portion weight and manufacturer.
The app then shows matching foods from the device and "Create new from label", which
opens the new-food form filled with the label's values. Nothing is saved until you
confirm and save as usual. Photos are not stored: the server holds each one in memory
for the call only.

### Settings

| Setting | Default | Meaning |
|---|---|---|
| `Hermes:BaseUrl` | empty | Address of the Hermes API server, for example `http://127.0.0.1:8642`; the app calls `{BaseUrl}/v1/chat/completions` and `{BaseUrl}/v1/models` |
| `Hermes:ApiKey` | empty | The Hermes API server key, sent as `Authorization: Bearer <key>` |
| `Hermes:Provider` | empty | The provider Hermes uses for the call (for example `openrouter`) |
| `Hermes:Model` | empty | The model Hermes uses; it must read images |
| `Hermes:ReasoningEffort` | empty | Optional reasoning effort for the call, for example `medium`; empty uses the Hermes default |
| `Hermes:TimeoutSeconds` | `60` | How long the app waits for an answer |
| `Hermes:EntryTextTimeoutSeconds` | `120` | How long the app waits for a voice entry answer; longer, because Hermes calls the CalCalc tools in several steps |
| `Hermes:MaxImageBytes` | `2000000` | Largest photo the server accepts; the phone always shrinks photos to at most 2 MB before sending, whatever this setting says |

Label photos are on only when `BaseUrl`, `ApiKey`, `Provider` and `Model` are all
set; otherwise the camera icon is hidden. If only some of them are set, or `BaseUrl`
is not an absolute `http://` or `https://` address, the server logs a warning at
startup and keeps label photos off. `GET /api/health` shows
`"recognitionEnabled": true` when they are on.

Keep the API key out of `appsettings.json`. For the installed service, set the
settings as system environment variables (elevated PowerShell), then restart the
service:

```powershell
[Environment]::SetEnvironmentVariable('Hermes__BaseUrl', 'http://127.0.0.1:8642', 'Machine')
[Environment]::SetEnvironmentVariable('Hermes__ApiKey', '<key>', 'Machine')
[Environment]::SetEnvironmentVariable('Hermes__Provider', '<provider>', 'Machine')
[Environment]::SetEnvironmentVariable('Hermes__Model', '<model>', 'Machine')
[Environment]::SetEnvironmentVariable('Hermes__ReasoningEffort', 'medium', 'Machine')
Restart-Service CalCalc
```

For development (`dotnet run`), use user secrets instead, from the repository root:

```
dotnet user-secrets set "Hermes:BaseUrl" "http://127.0.0.1:8642" --project src/CalCalc.Server
dotnet user-secrets set "Hermes:ApiKey" "<key>" --project src/CalCalc.Server
dotnet user-secrets set "Hermes:Provider" "<provider>" --project src/CalCalc.Server
dotnet user-secrets set "Hermes:Model" "<model>" --project src/CalCalc.Server
dotnet user-secrets set "Hermes:ReasoningEffort" "medium" --project src/CalCalc.Server
```

The configured Hermes agent and its tools are shared by all enabled users. This is
intended for trusted users: an upstream agent may access the original owner's MCP
history or other resources exposed by its tools. CalCalc's diary APIs, database queries
and device caches remain per-user, but they do not sandbox the upstream agent.
Prompt instructions and checked output fields do not provide tool isolation; supplying
empty `tools` or `toolsets` is not a verified security control. Do not claim private AI
execution or give this shared privileged agent to untrusted users. No separate Hermes
login or subscription is required for each CalCalc account.

### Health check

`GET /api/health/hermes` asks Hermes for `{BaseUrl}/v1/models` with the key, waiting
at most 3 s, and answers for example `{"enabled":true,"status":"ok","httpStatus":200}`:

| `status` | Meaning |
|---|---|
| `ok` | Hermes answered and accepted the key |
| `unauthorized` | Hermes answered 401 or 403: the key is wrong |
| `upstream_error` | Hermes answered with another error; see `httpStatus` |
| `unreachable` | No answer: Hermes is not running or `BaseUrl` is wrong |
| `timeout` | No answer within 3 s |
| `disabled` | The settings are not complete (`"enabled": false`) |

The check is for diagnosis only; it does not show or hide the camera icon.

### Errors

An error is shown on the Add screen with "Type it instead", which goes back to
search; nothing is saved. The server's error answer has a `category`, and its log
line has the same category with the correlation id and duration:

| Category | HTTP | Meaning |
|---|---|---|
| `unreadable` | 422 | Hermes could not read the nutrition values; take a sharper photo of the table |
| `timeout` | 504 | Hermes did not answer within `TimeoutSeconds`. The run may go on in Hermes until its own limits end it |
| `unreachable` | 502 | Hermes could not be reached; check that it runs and `BaseUrl` |
| `upstream_error` | 502 | Hermes answered with an error; a 401 (wrong key) is logged as an authentication problem |
| `invalid_response` | 502 | Hermes answered, but not with one complete JSON label reading (or values out of range) |
| `busy` | 429 | Another photo or estimate by name is running; wait for it to finish |
| `image_too_large` | 413 | The photo is over `MaxImageBytes` |
| `unsupported_image` | 415 | Not a JPEG, PNG or WebP image |
| `bad_request` | 400 | The upload was not a multipart form with the field `image` (for an estimate by name: no name, or a value too long) |
| `recognition_disabled` | 404 | The Hermes settings are not complete |
| `recognition_disabled` | 403 | The account is not enabled or initialized for AI access |

"Photo can't be used" comes from the app itself: the photo could not be opened, or
stayed over 2 MB after shrinking, so it was not sent.

The app finds matching foods on the device, by the label's name and manufacturer, so
it also sees foods that are not synced yet. The server's own answer lists its matches
too (for curl and tests); the app does not use them.

### Values by food name

The food form (food editor and the new-food form) has two buttons next to "per 100 g /
per portion" when label photos are on: the camera ("Get nutrition values from photo")
and ✨ ("Get nutrition values by food name"). The ✨ button sends the typed name and the
chosen manufacturer to `POST /api/recognitions/by-name`, and Hermes estimates typical
values with no photo (as sold in Russia for a Russian name; per 100 g, or per portion
for a dish eaten whole). It uses the same Hermes settings, the same one-at-a-time limit
as label photos (`429 busy` while a photo or another estimate runs) and the same error
categories above; a name too vague to estimate (for example "food") gives `unreadable`
with a reason, and a missing or too long name gives `400 bad_request`. The button is
disabled while the name is empty or the phone is offline. The filled values are marked
"AI estimate" and the food's source becomes `Estimate`; nothing is saved until you
check them and save. The server writes nothing, and its log line has only the
correlation id, duration and outcome, never the name.

### Voice entry

The day screen has a microphone button "Add by voice" next to "+ Add" and the quick
entry button. Tap it and say what you ate, for example "творог двести грамм и стакан
кефира"; the text shows while you speak. Stop (or a pause) ends the recording, and the
text can be corrected before Send. The app then syncs (so foods created on the phone
are on the server; if the sync fails it says so and still sends) and posts the text
with the viewed day to `POST /api/recognitions/entry-text`. Hermes finds your foods
through the shared `search_foods` MCP tool and answers with entries; the server checks every
food against the database and converts the amounts. The add screen then opens with the
result: one food opens the usual amount form, filled; several open a list where each
row can be changed, removed or given another of your foods, then "Save all". A food
that is not among your foods shows "not in your foods" and is never saved; voice entry
never creates a food, manufacturer or quick entry. Millilitres are counted as grams
("ml counted as g"). Nothing is saved until you save, and Cancel drops everything.

For “same as yesterday” the server embeds only the authenticated caller's food-entry
history: the preceding seven days, at most 200 entries, excluding tombstones and
quick-entry notes. This remains true when all accounts use the shared Hermes connection.
The prompt asks Hermes not to call `recent_entries`, but that is an instruction, not
a privacy control; the upstream agent's tool access remains shared as described above.

Requirements:

- **Browser.** Speech recognition is the browser's own: Safari on the iPhone (also in
  the installed app) or Chrome on the desktop. It needs a connection and a page served
  over HTTPS (the Tailscale Funnel address) or `localhost`. Safari asks for microphone
  and speech recognition permission the first time; if they were refused, allow them in
  Settings → Safari (or for the site) and try again. The button is hidden in a browser
  without speech recognition and disabled while offline.
- **Server.** The Hermes settings above, and `Mcp:Token`. `GET /api/health` shows
  `"voiceEntryEnabled": true` when both are set; without the token the button is
  hidden and the endpoint answers `404 recognition_disabled`.
- **Hermes.** The CalCalc MCP server registered on the Hermes API server (below).

It uses the same one-at-a-time limit as label photos (`429 busy`) and the error
categories above; `invalid_response` means the answer was not a usable list of
entries, and `timeout` comes after `Hermes:EntryTextTimeoutSeconds`. An empty text, or
one over 1000 characters, gives `400 bad_request`. The server writes nothing, and its
log line has only the correlation id, duration, outcome and the numbers of matched and
not-found foods, never the text or food names.

#### MCP endpoint

CalCalc serves a read-only MCP endpoint (streamable HTTP) at `/mcp` on its own port. It
is off, answering `404`, until `Mcp:Token` is set; then every request needs
`Authorization: Bearer <token>`, and a missing or wrong token gets `401`. The token is
compared in constant time and never logged. Because the Funnel address also reaches
`/mcp`, use a long random token. This is a **legacy-owner credential**, not a
per-user integration: it maps only to the initialized, enabled fixed owner above.
An uninitialized or disabled owner causes `401`, even with the correct token.
A browser cookie cannot select or change this identity. It has two tools:

| Tool | Arguments | Answer |
|---|---|---|
| `search_foods` | `query`, `limit` (1–20, default 10) | Shared foods that are not archived, ordered by names that start with the query, then by name: the MCP token acts for no user, so no user's favourites or usage rank the result: uid, name, manufacturer, basis, kcal/protein/fat/carbs, standard portion grams, barcode |
| `recent_entries` | `from`, `to` (`yyyy-MM-dd`, at most 7 days; a longer range is cut to the 7 days ending on `to`) | Only the fixed legacy owner's food entries in the range: date, logged time (UTC), food uid and name, grams or portion fraction, kcal |

Both only read. Their log lines hold the tool name, duration and number of results,
never the query or names.

Set the token like the Hermes key, as a system environment variable for the service
(elevated PowerShell), then restart it:

```powershell
[Environment]::SetEnvironmentVariable('Mcp__Token', '<long random token>', 'Machine')
Restart-Service CalCalc
```

For development: `dotnet user-secrets set "Mcp:Token" "<token>" --project src/CalCalc.Server`.

#### Registering the tools in Hermes

Add the server to the `mcp_servers` section of the Hermes config used by the Hermes API
server (the same profile `Hermes:BaseUrl` points at), with the same token, then restart
Hermes. For the installed service on port 5181:

```yaml
mcp_servers:
  calcalc:
    url: http://127.0.0.1:5181/mcp
    headers:
      Authorization: "Bearer <Mcp:Token value>"
```

Hermes lists the tools as `mcp__calcalc__search_foods` and
`mcp__calcalc__recent_entries`. Sessions of the Hermes API server get MCP tools, either
directly or, when Hermes keeps its tool list short, through its `tool_search` and
`tool_call` tools; the voice entry prompt works both ways.

## Barcodes and Open Food Facts

A food can carry the barcode printed on its package (EAN-13, EAN-8, UPC-A or UPC-E; a
UPC-A code is stored as 13 digits with a leading `0`). Two foods that are not archived
can't have the same barcode. Scanning a code, or typing its digits in the search field,
finds the user's own food first; when there is none, the app can ask Open Food Facts
through the server (`GET /api/barcodes/{barcode}/openfoodfacts`). A product found there
only fills the new-food form; nothing is saved until you check the values and save.

### Settings

| Setting | Default | Meaning |
|---|---|---|
| `OpenFoodFacts:Enabled` | `true` | Set to `false` to turn the lookup off |
| `OpenFoodFacts:BaseUrl` | `https://world.openfoodfacts.org` | Open Food Facts address; the server calls `{BaseUrl}/api/v2/product/{barcode}` |
| `OpenFoodFacts:ContactEmail` | empty | Your contact, sent in the `User-Agent` as `CalCalc/<version> (<contact>)` |
| `OpenFoodFacts:TimeoutSeconds` | `8` | How long the server waits for Open Food Facts |

Open Food Facts needs no key, but it asks every app to name itself and give a contact in
the `User-Agent`, and it may block requests without one. Without `ContactEmail` the server
sends `CalCalc/<version> (personal food log)` and logs a warning at startup. Keep the
address out of the repository: set it as an environment variable for the service, then
restart it (elevated PowerShell):

```powershell
[Environment]::SetEnvironmentVariable('OpenFoodFacts__ContactEmail', '<your e-mail>', 'Machine')
Restart-Service CalCalc
```

For development, use user secrets from the repository root:

```
dotnet user-secrets set "OpenFoodFacts:ContactEmail" "<your e-mail>" --project src/CalCalc.Server
```

A `BaseUrl` that is not an absolute `http://` or `https://` address, or a
`TimeoutSeconds` that is not above zero, turns the lookup off with a warning at startup.
`GET /api/health` shows `"openFoodFactsEnabled": true` when the lookup is on. To turn it
off, set `OpenFoodFacts__Enabled` to `false` and restart; own-food barcode lookups keep
working.

The only thing sent to Open Food Facts is the barcode. The lookup writes nothing to the
database, and its log line has only the correlation id, the duration and the category,
not the barcode or the product.

### Rate limits

Open Food Facts allows 15 product reads per minute from one IP address, and going over
can get the address banned. The server makes at most 10 calls in any 60 seconds (counted
over the last 60 seconds, not per clock minute); one more answers `rate_limited` without
calling Open Food Facts. Typing digits in the search never calls Open Food Facts by
itself; only the explicit lookup does.

### Errors

| Category | HTTP | Meaning |
|---|---|---|
| — | 400 | The code is not a valid barcode (an error on `barcode`); nothing is sent |
| `not_found` | 404 | Open Food Facts doesn't have the product; create the food by hand |
| `disabled` | 404 | The lookup is turned off (`Enabled` is false or the settings aren't usable) |
| `rate_limited` | 429 | Over the server's own limit of 10 per minute, or Open Food Facts answered 429; try again in a minute |
| `unreachable` | 502 | Open Food Facts could not be reached (no internet, DNS) |
| `upstream_error` | 502 | Open Food Facts answered with another error |
| `invalid_response` | 502 | Open Food Facts answered, but not with JSON |
| `timeout` | 504 | No answer within `TimeoutSeconds` |

A found product answers `200` with a proposal: name, manufacturer (the first brand) and
the values per 100 g. Open Food Facts gives drinks per 100 ml; CalCalc stores per 100 g
only, so when the product's unit is millilitres or unknown the values are left empty and
the form asks for them from the package.

## Logs

Logs are written to `<DataFolder>\logs\calcalc-<yyyyMMdd>.log`, one file per day,
kept for 7 days; with the example settings above that is `D:\CalCalc\data\logs`.
They do not contain food names, search text, photos or prompts at Information level.

## Install as a Windows service

Publish the app to an install folder, for example `D:\CalCalc\app`. Run this from the
repository root:

```
dotnet publish src/CalCalc.Server -c Release -o D:\CalCalc\app
```

The install folder then holds `CalCalc.Server.exe`, `appsettings.json` and the
`wwwroot` folder with the front end. Set absolute folders in its `appsettings.json`.
Then run in an elevated PowerShell:

```powershell
New-Service -Name CalCalc -DisplayName "CalCalc" `
  -BinaryPathName '"D:\CalCalc\app\CalCalc.Server.exe"' `
  -StartupType Automatic
Start-Service CalCalc
```

The same with `sc.exe`, in an elevated Command Prompt (cmd.exe, not PowerShell):

```cmd
sc.exe create CalCalc binPath= "\"D:\CalCalc\app\CalCalc.Server.exe\"" start= auto
sc.exe start CalCalc
```

The service account must be able to write to the data and backup folders. Check it
with `curl http://127.0.0.1:5180/api/health`; a working server answers
`{"status":"ok","apiVersion":7,"database":"ok","recognitionEnabled":false,"openFoodFactsEnabled":true,"voiceEntryEnabled":false}`
(`true` once the Hermes settings are filled).

Other service commands (elevated PowerShell):

```powershell
Get-Service CalCalc        # state
Stop-Service CalCalc
Restart-Service CalCalc
Remove-Service CalCalc     # PowerShell 7; in Windows PowerShell use: sc.exe delete CalCalc
```

To update: `Stop-Service CalCalc`, publish over the install folder,
`Start-Service CalCalc`. The app does not check for a new version on its own: after
the next load (reload or reopen it once) it shows a "New version available" banner
with a Reload button. The banner is hidden while a form has unsaved changes.

### Running without a service

Outside a service the app reads `appsettings.json` and `wwwroot` from the working
directory, so start it from the install folder:

```powershell
cd D:\CalCalc\app
.\CalCalc.Server.exe
```

For a scheduled task at logon, set "Start in" to the install folder.

## Backups

Backups are verified SQLite copies written to `Backup:Folder`:

- `calcalc-<yyyyMMddTHHmmssZ>.db` (UTC time): at startup when the newest one is
  missing or older than 24 hours, then every 24 hours. Only the newest `Backup:Keep`
  copies are kept.
- `calcalc-premigrate-<time>-v<api version>-<build>.db`: written before a new build
  changes an existing database at startup. These are never deleted automatically;
  delete old ones by hand.

A failed daily backup is logged and the app keeps running. A failed pre-migration
backup stops the app before the database is changed.

## Restore a backup

1. Stop the service (`Stop-Service CalCalc`).
2. Delete `calcalc.db-wal` and `calcalc.db-shm` in the data folder.
3. Copy the backup over `calcalc.db`.
4. For a pre-migration backup (`calcalc-premigrate-...db`), also reinstall the build
   named in the file name.
5. Start the service (`Start-Service CalCalc`).

After a restore, a device that synced after the backup was made is ahead of the
database. Its next pull answers with `reset`, and the device reloads its copy from the
server; its own changes that have not been sent yet are still sent. The server can only
tell this while the device's sync position is ahead of the database, so after a restore
open the app on every device and let it sync before logging new changes elsewhere.
Changes that devices sent after the backup and that are no longer on any device are
lost with the restore.

## Sync data in the database

The offline sync (`/api/sync/pull` and `/api/sync/push`) keeps a few things in
`calcalc.db` next to the data:

- Deleted entries stay as tombstones (`Entries.DeletedAt` is set) so that every device
  learns of the delete. They are kept for good; they are small, and the app hides them
  everywhere else.
- `SyncOps` remembers the result of every applied push operation by `(UserId, OpId)`, so a
  device that sends the same operation again (for example after a lost answer) gets
  the same result and nothing changes twice. Rows are kept for good; a few dozen a
  day is a few thousand a year.
- `SyncCounters` holds the last change number. Database triggers keep it and the
  `ChangeSeq` columns up to date; do not edit these by hand.

The multi-user upgrade applies `Users`, `PrivateEntries`, `RestoreEntryTriggers`,
`PrivateSyncOps` and `PerUserFoodState` (food favourites and counters move to the
`FoodUserStates` table, keyed by user and food; two more sync triggers) after the earlier
migrations, with the usual verified
pre-migration backup. Active entries, deleted tombstones and operation results keep
their contents and are assigned to the fixed legacy owner. Change numbers and the
nine sync triggers are retained/restored, including the entry triggers SQLite loses
when rebuilding its table for a foreign key. Identical operation IDs from different
users are independent. The design-time EF factory uses an in-memory database and
does not start the host or open installed configuration.

Before upgrading, sync all legacy devices and retain the pre-migration backup.
Server migrations do not recover unsent edits left in an old browser database.
After upgrading, sign into the intended account and reload the version-7 client.
Never downgrade the schema in place: different users may now have the same OpId,
which cannot fit the old primary key. To roll back, stop the service and restore
both the pre-upgrade database and matching old application build. Restoring a
backup also restores its account/password/enablement state: recheck access and
rotate affected credentials as needed.
