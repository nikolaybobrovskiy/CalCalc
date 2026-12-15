# Builds the Vue 3/WASM front end and standalone AK0/0.3 release backend, stages them,
# and (unless -StageOnly is passed) updates the CalCalc Windows service.
param(
    [switch]$StageOnly,
    [string]$StagingDir = 'I:\progs\CalCalc\staging',
    [string]$AppDir = 'I:\progs\CalCalc\app',
    [string]$DataDir = 'I:\progs\CalCalc\data',
    [string]$Bind = '127.0.0.1:5181'
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

python -B (Join-Path $root 'tools\ak0\build_backend.py') --with-web -o $StagingDir
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Copy-Item (Join-Path $root 'deploy\host.prod.json.example') (Join-Path $StagingDir 'host.prod.json.example') -Force

if ($StageOnly) {
    Write-Host "Staged AK0/0.3 build and wwwroot in $StagingDir (service not modified)."
    exit 0
}

& (Join-Path $root 'deploy\update-service.ps1') `
    -StagingDir $StagingDir `
    -AppDir $AppDir `
    -DataDir $DataDir `
    -Bind $Bind
