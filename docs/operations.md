# CalCalc operations

This page covers running CalCalc on the Windows PC. It describes what exists so far;
later milestones add database, backup and Hermes details.

## Settings

Settings live in `appsettings.json` in the install folder. Environment variables
(for example `Storage__DataFolder`) and user secrets override them.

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

Keep the backup folder on a different disk or a synced folder if you can.

## Port

Change `Kestrel:Endpoints:Http:Url` to use another port. Keep `127.0.0.1` unless the
app must be reached from other machines; access from the phone goes through the
user's own access path (for example Tailscale). There is no login in stage 1, so do not
expose the port to the internet.

## Logs

Logs are written to `<DataFolder>\logs\calcalc-<yyyyMMdd>.log`, one file per day,
kept for 7 days. They do not contain food names, search text, photos or prompts at
Information level.

## Install as a Windows service

Publish the app (see `README.md`) to an install folder, for example `D:\CalCalc\app`,
and set absolute folders in its `appsettings.json`. Then run in an elevated PowerShell:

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
with `curl http://127.0.0.1:5180/api/health`.

To update: `Stop-Service CalCalc`, publish over the install folder, `Start-Service CalCalc`.

## Restore a backup

1. Stop the service (`Stop-Service CalCalc`).
2. Delete `calcalc.db-wal` and `calcalc.db-shm` in the data folder.
3. Copy the backup over `calcalc.db`.
4. For a pre-migration backup (`calcalc-premigrate-...db`), also reinstall the build
   named in the file name.
5. Start the service (`Start-Service CalCalc`).
