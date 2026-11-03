# CalCalc operations

This page covers running CalCalc stage 1 on the Windows PC: settings, the Windows
service, logs, backups and restoring a backup. Hermes settings for label photos
(stage 2) are added with that stage.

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

## Port

Change `Kestrel:Endpoints:Http:Url` to use another port. Keep `127.0.0.1` unless the
app must be reached from other machines; access from the phone goes through the
user's own access path (for example Tailscale). There is no login in stage 1, so do not
expose the port to the internet.

The phone must open the app over HTTPS (for example a Tailscale Serve `https://` address).
Over plain `http://` to another machine the browser does not install the app or run the
service worker.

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
`{"status":"ok","apiVersion":4,"database":"ok"}`.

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
- `SyncOps` remembers the result of every applied push operation by its id, so a
  device that sends the same operation again (for example after a lost answer) gets
  the same result and nothing changes twice. Rows are kept for good; a few dozen a
  day is a few thousand a year.
- `SyncCounters` holds the last change number. Database triggers keep it and the
  `ChangeSeq` columns up to date; do not edit these by hand.

Upgrading to this version runs the `OfflineSync` migration (with the usual
pre-migration backup): every existing food, manufacturer and portion gets a sync id,
and every food, manufacturer and entry gets a change number (a portion change gives
its food a new number).
