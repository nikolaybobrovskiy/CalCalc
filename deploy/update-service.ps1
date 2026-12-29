# Swaps the CalCalc Windows service to the AK0/0.3 build in I:\progs\CalCalc\staging.
# Preserves host.prod.json, data, backups and any existing AK0_SESSION_KEY_HEX so signed-in
# users stay authenticated across updates. Run elevated:
#   powershell -ExecutionPolicy Bypass -File deploy\update-service.ps1
param(
    [string]$StagingDir = 'I:\progs\CalCalc\staging',
    [string]$AppDir = 'I:\progs\CalCalc\app',
    [string]$DataDir = 'I:\progs\CalCalc\data',
    [string]$Bind = '127.0.0.1:5181',
    [string]$HermesEnv = 'C:\Users\donni\AppData\Local\hermes\.env'
)

$ErrorActionPreference = 'Stop'
$name = 'CalCalc'
if (-not (Test-Path (Join-Path $StagingDir 'calcalc_backend.exe'))) {
    throw "No AK0 backend build found in $StagingDir"
}
if (-not (Test-Path (Join-Path $StagingDir 'wwwroot\index.html'))) {
    throw "No web bundle (wwwroot\index.html) found in $StagingDir"
}

function Read-EnvValue([string]$keyName) {
    if (-not (Test-Path $HermesEnv)) { return $null }
    $line = Get-Content $HermesEnv | Where-Object { $_ -match "^$keyName=" } | Select-Object -First 1
    if (-not $line) { return $null }
    ($line -replace "^$keyName=", '').Trim().Trim('"')
}

function Get-OrCreateSessionKey([string]$regPath) {
    if (Test-Path $regPath) {
        $existing = (Get-ItemProperty -Path $regPath -Name Environment -ErrorAction SilentlyContinue).Environment
        if ($existing) {
            $entry = $existing | Where-Object { $_ -match '^AK0_SESSION_KEY_HEX=[0-9a-fA-F]{64,}$' } | Select-Object -First 1
            if ($entry) { return ($entry -replace '^AK0_SESSION_KEY_HEX=', '') }
        }
    }
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
}

$svc = Get-Service $name -ErrorAction SilentlyContinue
if (-not $svc) { throw "Windows service '$name' is not installed. Run deploy\install-service.ps1 first." }

if ($svc.Status -ne 'Stopped') {
    Stop-Service $name
    (Get-Service $name).WaitForStatus('Stopped', '00:00:30')
}

$exe     = Join-Path $AppDir 'calcalc_backend.exe'
$hostCfg = Join-Path $AppDir 'host.prod.json'
$dbPath  = Join-Path $DataDir 'calcalc.db'
$logDir  = Join-Path $DataDir 'logs'

Copy-Item (Join-Path $StagingDir 'calcalc_backend.exe') $exe -Force
robocopy (Join-Path $StagingDir 'wwwroot') (Join-Path $AppDir 'wwwroot') /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy wwwroot failed with code $LASTEXITCODE" }

if (-not (Test-Path $hostCfg)) {
    $example = Join-Path $StagingDir 'host.prod.json.example'
    if (-not (Test-Path $example)) { $example = Join-Path $PSScriptRoot 'host.prod.json.example' }
    Copy-Item $example $hostCfg
}

$scBinPath = if ($PSVersionTable.PSVersion.Major -lt 7) { "\`"$exe\`" --service" } else { "`"$exe`" --service" }
sc.exe config $name binPath= $scBinPath start= auto | Out-Null
if ($LASTEXITCODE -ne 0) { throw "sc.exe config failed with exit code $LASTEXITCODE" }

$reg = "HKLM:\SYSTEM\CurrentControlSet\Services\$name"
$sessionKey = Get-OrCreateSessionKey $reg
$hermesKey  = Read-EnvValue 'API_SERVER_KEY'
$mcpToken   = Read-EnvValue 'CALCALC_MCP_TOKEN'
# Preserve only a separately provisioned service key, never the installing user's key.
$openAiEntry = (Get-ItemProperty -Path $reg -Name Environment -ErrorAction SilentlyContinue).Environment |
    Where-Object { $_ -match '^OPENAI_API_KEY=.+' } | Select-Object -First 1

$envLines = @(
    "AK0_SERVICE_NAME=$name",
    "AK0_BIND=$Bind",
    "AK0_DB_PATH=$dbPath",
    "AK0_HOST_CONFIG=$hostCfg",
    "AK0_LOG_DIR=$logDir",
    "AK0_SESSION_KEY_HEX=$sessionKey"
)
if ($hermesKey) { $envLines += "AK0_HERMES_KEY=$hermesKey" }
if ($mcpToken)  { $envLines += "AK0_MCP_TOKEN=$mcpToken" }
if ($openAiEntry) { $envLines += $openAiEntry }

New-ItemProperty -Path $reg -Name Environment -PropertyType MultiString -Force -Value $envLines | Out-Null
Remove-Variable sessionKey, hermesKey, mcpToken, openAiEntry, envLines

Start-Service $name
Start-Sleep -Seconds 3
Get-Service $name | Format-Table Status, Name
(Invoke-WebRequest -UseBasicParsing "http://$Bind/api/health").Content
