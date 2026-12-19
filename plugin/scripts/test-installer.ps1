[CmdletBinding()]
param([switch]$Offline)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$installer = Join-Path $PSScriptRoot 'install-or-update.ps1'
if (-not (Test-Path -LiteralPath $installer)) { throw 'Missing installer' }
$shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$original = $env:LOCALAPPDATA
$oldCache = $env:npm_config_cache
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('codex-wechat-test-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($testRoot)
function Test-InstallerRun([switch]$Failure, [switch]$Restore) {
    $options = @('-NoLaunch','-NoShortcut')
    if ($Offline) { $options += '-Offline' }
    if ($Restore) { $options += '-RestorePrevious' }
    $result = & $shell -NoProfile -ExecutionPolicy Bypass -File $installer @options
    if (($LASTEXITCODE -ne 0) -ne [bool]$Failure) { throw ('Unexpected installer result ' + $result) }
}
try {
    $env:npm_config_cache = (& npm.cmd config get cache).Trim()
    $env:LOCALAPPDATA = Join-Path $testRoot '本地 数据'
    $private = Join-Path $env:LOCALAPPDATA 'Codex-Wechat-Plugin'
    $app = Join-Path $env:LOCALAPPDATA 'Codex-Wechat-App'
    $current = Join-Path $app 'current'
    $state = Join-Path $private 'state'
    $null = [IO.Directory]::CreateDirectory($state)
    $config = Join-Path $private 'config.json'
    $sample = @{stateDir=$state; sentinel='keep'} | ConvertTo-Json
    [IO.File]::WriteAllText($config,$sample)
    $runtime = Join-Path $state 'runtime.json'
    [IO.File]::WriteAllText($runtime,(@{pid=$PID} | ConvertTo-Json))
    Test-InstallerRun -Failure
    if (Test-Path -LiteralPath $current) { throw 'A running receiver was overwritten' }
    Remove-Item -LiteralPath $runtime
    $null = [IO.Directory]::CreateDirectory($current)
    $unknown = Join-Path $current 'unrelated.txt'
    [IO.File]::WriteAllText($unknown,'keep')
    Test-InstallerRun -Failure
    if ([IO.File]::ReadAllText($unknown) -ne 'keep') { throw 'Unknown folder touched' }
    Remove-Item -LiteralPath $unknown
    [IO.Directory]::Delete($current)
    Test-InstallerRun
    foreach ($name in @('Start-Shared.cmd','plugin\host\main.mjs','plugin\scripts\desktop-shim.cs','plugin\node_modules\qrcode\package.json','plugin\vendor\dsh-wechat\lib\ilink\media.js')) {
        if (-not (Test-Path -LiteralPath (Join-Path $current $name) -PathType Leaf)) { throw ('Missing ' + $name) }
    }
    if (Test-Path -LiteralPath (Join-Path $current '.git')) { throw 'Included repository metadata' }
    $fixture = Join-Path $current 'old-build.txt'
    [IO.File]::WriteAllText($fixture,'old')
    Test-InstallerRun
    if (Test-Path -LiteralPath $fixture) { throw 'Upgrade mixed different builds' }
    $backup = Get-ChildItem -LiteralPath $app -Directory -Filter 'backup-*' | Select-Object -First 1
    $entry = Join-Path $backup.FullName 'Start-Shared.cmd'
    $bytes = [IO.File]::ReadAllBytes($entry)
    Remove-Item -LiteralPath $entry
    Test-InstallerRun -Restore -Failure
    if (Test-Path -LiteralPath $fixture) { throw 'Incomplete backup replaced the active program' }
    [IO.File]::WriteAllBytes($entry,$bytes)
    Test-InstallerRun -Restore
    if ([IO.File]::ReadAllText($fixture) -ne 'old') { throw 'Previous build not restored' }
    if ([IO.File]::ReadAllText($config) -cne $sample) { throw 'Configuration changed' }
    if (@(Get-ChildItem -LiteralPath $state -Force).Count) { throw 'State changed' }
    'PASS: busy and unmanaged paths refused, clean install, upgrade, rollback, private data preserved.'
} finally {
    $env:LOCALAPPDATA = $original
    $env:npm_config_cache = $oldCache
    $resolved = (Resolve-Path -LiteralPath $testRoot).ProviderPath
    if ($resolved -eq $testRoot -and [IO.Path]::GetFileName($resolved) -match '^codex-wechat-test-[a-f0-9]{32}$' -and
        [IO.Path]::GetDirectoryName($resolved) -eq [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
