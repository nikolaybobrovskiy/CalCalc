# CalCalc

CalCalc is a multi-user calorie and macro log with private diaries and a shared
food/manufacturer/portion catalogue. Administrators create accounts; there is no
public registration. One ASP.NET Core process
(`src/CalCalc.Server`) serves a Vue 3 PWA and a JSON API over a SQLite file.
AI photo recognition, estimates by name and voice entry are available to all enabled
users through one shared Hermes account. CalCalc logins and stored diaries stay separate,
but the upstream agent's tools are shared, not isolated per user. See the AI trust boundary in
[operations](docs/operations.md#label-photos-hermes).
The design is in [docs/designs/calcalc.md](docs/designs/calcalc.md).

The interface supports English and Russian. The header menu's **Language** selector
defaults to **Automatic (browser)**, choosing the first supported browser language
(English otherwise). An explicit language choice is remembered on this device,
including after sign-out; selecting Automatic clears that override. Dates and voice
recognition follow the selected language. Food names and other user content are not translated.

## Prerequisites

- .NET 10 SDK (pinned in `global.json`)
- Node.js 26 (LTS) with npm, for the front end in `web/`

Restore the local tools once (`dotnet-ef` for migrations):

```
dotnet tool restore
```

## Run for development

Server, with the development settings (data in `data/` next to the built app):

```
dotnet run --project src/CalCalc.Server -e ASPNETCORE_ENVIRONMENT=Development
```

It listens on `http://127.0.0.1:5180`; check it with
`curl http://127.0.0.1:5180/api/health` (the basic health endpoint is public).

Before first sign-in, supply `Auth__BootstrapUsername` and `Auth__BootstrapPassword`
(or development user secrets `Auth:BootstrapUsername` / `Auth:BootstrapPassword`).
The password must be 12–128 characters; usernames are case-insensitive, at most 64
characters. Startup initializes the fixed legacy owner once; there is no default
password. **Remove both bootstrap settings after successful sign-in and restart.**
Create other accounts in Admin. Existing server diary data belongs to the legacy
owner. See [operations](docs/operations.md#users-and-first-administrator) before
upgrading an existing database, exposing HTTPS through a proxy, or enabling MCP.

Front end, with the Vite dev server proxying `/api` to the server (run `npm ci` once first):

```
cd web
npm run dev
```

## Tests

```
dotnet build CalCalc.slnx
dotnet test CalCalc.slnx
```

The backend integration suite uses real cookie authentication, scratch SQLite
migrations/backups, and fake Hermes/Open Food Facts HTTP handlers; it never calls
those live services. Set `TMPDIR` to an owned scratch directory when overriding the
host's temporary-file location.

Front end, in `web/`: `npm ci`, `npm run build`, `npm test`, `npm run lint`.

## Publish

```
dotnet publish src/CalCalc.Server -c Release -o <install folder>
```

Publishing first builds the front end into `wwwroot` (`npm ci` and `npm run build` in
`web/`). To build the front end with a normal build, add `-p:BuildWeb=true`.

## Operations

Installing as a Windows service, settings, logs and restoring backups are described in
[docs/operations.md](docs/operations.md).
