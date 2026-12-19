Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'desktop.ps1'
if (-not (Test-Path -LiteralPath $launcher)) { throw 'FAIL: desktop launcher missing' }
function Assert($value, $message) { if (-not $value) { throw "FAIL: $message" } }
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('codex-launch-test-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixtureRoot) | Out-Null
$fixtureProcesses = @()
try {
    $source = Join-Path $fixtureRoot 'desktop.cs'
    @'
using System;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;
class DesktopFixture {
    static void Main(string[] args) {
        string exe = System.Reflection.Assembly.GetExecutingAssembly().Location;
        File.WriteAllText(exe + ".json", new JavaScriptSerializer().Serialize(new { cli = Environment.GetEnvironmentVariable("CODEX_CLI_PATH"), profile = Environment.GetEnvironmentVariable("CODEX_WECHAT_DESKTOP_USER_DATA"), electronProfile = Environment.GetEnvironmentVariable("CODEX_ELECTRON_USER_DATA_PATH"), args = args }));
        while (!File.Exists(exe + ".stop")) Thread.Sleep(25);
    }
}
'@ | Set-Content -LiteralPath $source -Encoding UTF8
    $app = Join-Path $fixtureRoot ('fixture-' + [Guid]::NewGuid().ToString('N') + '.exe')
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $compiler /nologo /target:winexe /reference:System.Web.Extensions.dll "/out:$app" $source
    Assert ($LASTEXITCODE -eq 0) 'fixture compiles'
    $native = Join-Path $fixtureRoot 'native.exe'; Copy-Item -LiteralPath $app -Destination $native
    $node = Join-Path $fixtureRoot 'node.exe'; Copy-Item -LiteralPath $app -Destination $node
    $proxy = Join-Path $fixtureRoot 'proxy.mjs'; [IO.File]::WriteAllText($proxy, '// fixture')
    $mcp = Join-Path $fixtureRoot 'desktop-mcp-stdio.mjs'; [IO.File]::WriteAllText($mcp, '// fixture')
    $runtime = Join-Path $fixtureRoot 'web runtime.json'
    $defaultPrivate = Join-Path $fixtureRoot 'default paths desktop'
    $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    & $windowsPowerShell -NoProfile -ExecutionPolicy Bypass -File $launcher prepare -PrivateDir $defaultPrivate -DesktopPath $app -NativeCodexPath $native -NodePath $node -WebRuntimeFile $runtime | Out-Null
    Assert ($LASTEXITCODE -eq 0) 'Windows PowerShell -File resolves default proxy and MCP paths'
    $defaultManifest = Get-Content -LiteralPath (Join-Path $defaultPrivate 'desktop-manifest.json') -Raw | ConvertFrom-Json
    Assert ($defaultManifest.proxyPath -eq [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\host\desktop-proxy.mjs'))) 'default proxy uses script location'
    Assert ($defaultManifest.mcpCommand.arguments[5] -eq [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\host\desktop-mcp-stdio.mjs'))) 'default MCP uses script location'
    Assert (-not (Test-Path -LiteralPath ($app + '.json'))) 'default prepare never launches desktop'
    $private = Join-Path $fixtureRoot 'private desktop'
    $options = @{ PrivateDir = $private; DesktopPath = $app; NativeCodexPath = $native; NodePath = $node; ProxyPath = $proxy; McpPath = $mcp; WebRuntimeFile = $runtime }
    $occupied = Join-Path $fixtureRoot 'unowned'
    [IO.Directory]::CreateDirectory($occupied) | Out-Null
    [IO.File]::WriteAllText((Join-Path $occupied 'keep.txt'), 'keep')
    $invalidOptions = $options.Clone(); $invalidOptions.PrivateDir = $occupied
    $refused = $false
    try { & $launcher prepare @invalidOptions | Out-Null } catch { $refused = $true }
    Assert $refused 'prepare refuses an unowned occupied directory'
    Assert ([IO.File]::ReadAllText((Join-Path $occupied 'keep.txt')) -eq 'keep') 'unowned files unchanged'
    $beforeProcess = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'Process')
    $beforeUser = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'User')
    $beforeMachine = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'Machine')
    # A failed first shim compilation can leave the marker and state without a manifest.
    . (Join-Path $PSScriptRoot 'helpers.ps1')
    Protect-PluginDirectory $private
    Protect-PluginDirectory (Join-Path $private 'desktop-state')
    [IO.File]::WriteAllText((Join-Path $private '.codex-wechat-desktop'), 'codex-wechat-desktop-v1')
    $prepared = & $launcher prepare @options
    Assert ($prepared.status -eq 'prepared') 'prepare retries an owned, incomplete first build'
    $manifestFile = Join-Path $private 'desktop-manifest.json'
    $manifest = Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert ($manifest.desktopPath -eq $app -and $manifest.nativeCodexPath -eq $native -and $manifest.nodePath -eq $node -and $manifest.proxyPath -eq $proxy) 'exact executable/source paths recorded'
    Assert ($manifest.mcpCommand.executable -eq $native -and $manifest.mcpCommand.arguments[4] -eq $node -and $manifest.mcpCommand.arguments[5] -eq $mcp -and $manifest.mcpCommand.arguments[7] -eq $runtime) 'MCP command is prepared exactly'
    Assert (-not (Test-Path -LiteralPath ($app + '.json'))) 'prepare never starts desktop'
    $start = New-Object Diagnostics.ProcessStartInfo($app)
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.EnvironmentVariables.Remove('CODEX_CLI_PATH')
    $unproxied = [Diagnostics.Process]::Start($start); $fixtureProcesses += $unproxied
    $refused = $false
    try { & $launcher start -PrivateDir $private | Out-Null } catch { $refused = $_.Exception.Message -match 'close.*reopen' }
    Assert $refused 'start refuses running unproxied app with close/reopen guidance'
    Assert (-not $unproxied.HasExited) 'unproxied desktop was not killed'
    [IO.File]::WriteAllText(($app + '.stop'), '')
    Assert ($unproxied.WaitForExit(5000)) 'fixture stops itself'
    Remove-Item -LiteralPath ($app + '.stop'), ($app + '.json')
    $sidecarFile = Join-Path (Split-Path -Parent $manifest.shimPath) 'desktop-shim.private.json'
    $originalSidecar = [IO.File]::ReadAllText($sidecarFile)
    $changedSidecar = $originalSidecar | ConvertFrom-Json
    $changedSidecar.nodePath = $native
    [IO.File]::WriteAllText($sidecarFile, ($changedSidecar | ConvertTo-Json))
    $refused = $false
    try { & $launcher start -PrivateDir $private | Out-Null } catch { $refused = $_.Exception.Message -match 'differs' }
    Assert $refused 'start refuses sidecar drift'
    [IO.File]::WriteAllText($sidecarFile, $originalSidecar)
    $started = & $launcher start -PrivateDir $private
    $launched = [Diagnostics.Process]::GetProcessById($started.processId); $fixtureProcesses += $launched
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    while (-not (Test-Path -LiteralPath ($app + '.json')) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 25 }
    $observed = Get-Content -LiteralPath ($app + '.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert ($observed.cli -eq $manifest.shimPath) 'child alone receives shim override'
    Assert ($observed.args.Count -eq 0) 'normal desktop profile: no isolated userdata arguments'
    Assert ((& $launcher status -PrivateDir $private).status -eq 'launched') 'status identifies owned live launch without claiming readiness'
    Assert ((& $launcher start -PrivateDir $private).processId -eq $started.processId) 'start is idempotent for own live launch'
    $refused = $false
    try { & $launcher prepare @options | Out-Null } catch { $refused = $_.Exception.Message -match 'close the desktop' }
    Assert $refused 'prepare refuses the live owned process after manifest JSON roundtrip'
    $originalManifest = [IO.File]::ReadAllText($manifestFile)
    $differentLaunch = $originalManifest | ConvertFrom-Json
    $differentLaunch.launch.startTimeUtc = $launched.StartTime.ToUniversalTime().AddTicks(1).ToString('o')
    [IO.File]::WriteAllText($manifestFile, ($differentLaunch | ConvertTo-Json -Depth 8))
    Assert ((& $launcher status -PrivateDir $private).status -eq 'unproxied-running') 'a one-tick timestamp mismatch cannot claim ownership'
    [IO.File]::WriteAllText($manifestFile, $originalManifest)
    Assert ((& $launcher status -PrivateDir $private).status -eq 'launched') 'restored exact timestamp identifies the live process'
    $userFile = Join-Path $private 'user-note.txt'; [IO.File]::WriteAllText($userFile, 'preserve')
    Assert ((& $launcher restore -PrivateDir $private).status -eq 'restored') 'restore deactivates manifest'
    Assert (-not $launched.HasExited) 'restore leaves running app untouched'
    Assert ([IO.File]::ReadAllText($userFile) -eq 'preserve') 'restore preserves unrelated user files'
    $refused = $false
    try { & $launcher start -PrivateDir $private | Out-Null } catch { $refused = $_.Exception.Message -match 'prepare' }
    Assert $refused 'restored launch needs explicit prepare'
    [IO.File]::WriteAllText(($app + '.stop'), '')
    Assert ($launched.WaitForExit(5000)) 'launched fixture stops itself'
    $reprepared = & $launcher prepare @options
    Assert ($reprepared.shimPath -ne $manifest.shimPath) 'prepare creates a new versioned shim'
    Assert (Test-Path -LiteralPath $manifest.shimPath) 'prepare retains previous build for inspection'
    Assert ([IO.File]::ReadAllText($userFile) -eq 'preserve') 'reprepare preserves unrelated user files'
    Assert ([Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'Process') -ceq $beforeProcess) 'process environment unchanged'
    Assert ([Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'User') -ceq $beforeUser) 'user environment unchanged'
    Assert ([Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'Machine') -ceq $beforeMachine) 'machine environment unchanged'
    Remove-Item -LiteralPath ($app + '.stop'), ($app + '.json')
    $profile = Join-Path $fixtureRoot 'custom desktop profile'
    [IO.Directory]::CreateDirectory($profile) | Out-Null
    $custom = & $launcher start -PrivateDir $private -UserDataPath $profile
    $customProcess = [Diagnostics.Process]::GetProcessById($custom.processId); $fixtureProcesses += $customProcess
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    while (-not (Test-Path -LiteralPath ($app + '.json')) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 25 }
    $observed = Get-Content -LiteralPath ($app + '.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert ($observed.args.Count -eq 1 -and $observed.args[0] -ceq ('--user-data-dir=' + $profile)) 'custom profile targets exact Electron instance'
    Assert ($observed.profile -ceq $profile -and $observed.electronProfile -ceq $profile) 'profile metadata survives desktop filtering of its own environment key'
    'PASS: isolated prepare/start/status/restore; exact paths, live process refusal, child-only environment, ownership, and normal-profile arguments.'
} catch {
    Write-Host $_.Exception.Message
    throw
} finally {
    if ($fixtureProcesses.Count -gt 0) {
        [IO.File]::WriteAllText(($app + '.stop'), '')
        foreach ($fixtureProcess in $fixtureProcesses) { if (-not $fixtureProcess.HasExited) { $null = $fixtureProcess.WaitForExit(5000) }; $fixtureProcess.Dispose() }
        foreach ($item in @(Get-CimInstance Win32_Process -Filter ("Name='" + [IO.Path]::GetFileName($app) + "'"))) {
            if ($item.ExecutablePath -eq $app) {
                try { $left = [Diagnostics.Process]::GetProcessById($item.ProcessId); $null = $left.WaitForExit(5000); $left.Dispose() } catch [ArgumentException] { }
            }
        }
    }
    $resolved = [IO.Path]::GetFullPath($fixtureRoot)
    $parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($parent, [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($resolved) -notmatch '^codex-launch-test-[0-9a-f]{32}$') { throw 'Unsafe fixture cleanup path' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
