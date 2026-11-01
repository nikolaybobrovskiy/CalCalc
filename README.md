# CalCalc

CalCalc is a personal calorie and macro log. One ASP.NET Core process
(`src/CalCalc.Server`) serves a Vue 3 PWA and a JSON API over a SQLite file.
The design is in [docs/designs/calcalc.md](docs/designs/calcalc.md).

## Prerequisites

- .NET 10 SDK (pinned in `global.json`)
- Node.js LTS with npm (for the front end in `web/`, added in a later milestone)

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
`curl http://127.0.0.1:5180/api/health`.

Front end (once `web/` exists), with the Vite dev server proxying `/api` to the server:

```
cd web
npm run dev
```

## Tests

```
dotnet build CalCalc.slnx
dotnet test CalCalc.slnx
```

Once `web/` exists, also run in `web/`: `npm ci`, `npm run build`, `npm test`, `npm run lint`.

## Publish

```
dotnet publish src/CalCalc.Server -c Release -o <install folder>
```

Publishing first builds the front end into `wwwroot` (`npm ci` and `npm run build` in
`web/`). To build the front end with a normal build, add `-p:BuildWeb=true`.

## Operations

Installing as a Windows service, settings, logs and restoring backups are described in
[docs/operations.md](docs/operations.md).
