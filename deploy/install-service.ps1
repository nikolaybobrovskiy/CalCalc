# Installs or reconfigures the CalCalc Windows service for the AK0/0.3 native backend.
# Run in an elevated PowerShell:
#   powershell -ExecutionPolicy Bypass -File deploy\install-service.ps1
# Hermes secrets come from its .env. Keep a separately provisioned OpenAI key in
# the service environment; never copy one from Hermes or the installing user.
param(
    [string]$AppDir = 'I:\progs\CalCalc\app',
    [string]$DataDir = 'I:\progs\CalCalc\data',
    [string]$Bind = '127.0.0.1:5181',
    [string]$HermesEnv = 'C:\Users\donni\AppData\Local\hermes\.env'
)

$ErrorActionPreference = 'Stop'
$name = 'CalCalc'
$exe  = Join-Path $AppDir 'calcalc_backend.exe'
$hostCfg = Join-Path $AppDir 'host.prod.json'
$dbPath  = Join-Path $DataDir 'calcalc.db'
$logDir  = Join-Path $DataDir 'logs'

if (-not (Test-Path $exe)) { throw "Backend binary not found: $exe" }
if (-not (Test-Path $dbPath)) { throw "SQLite database not found: $dbPath" }

if (-not (Test-Path $hostCfg)) {
    $template = Join-Path $PSScriptRoot 'host.prod.json.example'
    if (-not (Test-Path $template)) { throw "Missing $hostCfg and $template" }
    Copy-Item $template $hostCfg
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

$binPath = "`"$exe`" --service"
$scBinPath = if ($PSVersionTable.PSVersion.Major -lt 7) { "\`"$exe\`" --service" } else { $binPath }
if (Get-Service $name -ErrorAction SilentlyContinue) {
    Stop-Service $name -ErrorAction SilentlyContinue
    (Get-Service $name).WaitForStatus('Stopped', '00:00:30')
    sc.exe config $name binPath= $scBinPath start= auto | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "sc.exe config failed with exit code $LASTEXITCODE" }
} else {
    New-Service -Name $name -DisplayName 'CalCalc' -BinaryPathName $binPath -StartupType Automatic | Out-Null
}

# Restart after a crash: 1 min, 1 min, 5 min.
sc.exe failure $name reset= 86400 actions= restart/60000/restart/60000/restart/300000 | Out-Null

$reg = "HKLM:\SYSTEM\CurrentControlSet\Services\$name"
$sessionKey = Get-OrCreateSessionKey $reg
$hermesKey  = Read-EnvValue 'API_SERVER_KEY'
$mcpToken   = Read-EnvValue 'CALCALC_MCP_TOKEN'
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
Get-Service $name | Format-Table Status, Name, StartType
(Invoke-WebRequest -UseBasicParsing "http://$Bind/api/health").Content
