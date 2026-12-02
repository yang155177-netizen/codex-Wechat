Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$builder = Join-Path $PSScriptRoot 'build-desktop-shim.ps1'
if (-not (Test-Path -LiteralPath $builder)) { throw 'FAIL: desktop shim builder is missing' }
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('codex-shim-test-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($testRoot) | Out-Null
function Assert($condition, $message) { if (-not $condition) { throw "FAIL: $message" } }
function Quote([string]$value) {
    '"' + ([regex]::Replace(([regex]::Replace($value, '(\\*)"', '$1$1\"')), '(\\+)$', '$1$1')) + '"'
}
try {
    $source = Join-Path $testRoot 'fixture.cs'
    @'
using System;
using System.IO;
using System.Web.Script.Serialization;
class Fixture {
    static int Main(string[] args) {
        File.WriteAllText(Environment.GetEnvironmentVariable("SHIM_TEST_REPORT"), new JavaScriptSerializer().Serialize(new { args = args, exe = System.Reflection.Assembly.GetExecutingAssembly().Location, desktop = Environment.GetEnvironmentVariable("CODEX_WECHAT_DESKTOP_EXECUTABLE") }));
        if (Array.IndexOf(args, "--interactive") >= 0) {
            var input = Console.OpenStandardInput();
            var output = Console.OpenStandardOutput();
            var errors = Console.OpenStandardError();
            int value;
            while ((value = input.ReadByte()) >= 0) {
                File.AppendAllText(Environment.GetEnvironmentVariable("SHIM_TEST_REPORT") + ".received", "1");
                output.WriteByte((byte)value); output.Flush();
                errors.WriteByte((byte)value); errors.Flush();
            }
            return 37;
        }
        if (Array.IndexOf(args, "--exit-before-eof") < 0) Console.OpenStandardInput().CopyTo(Console.OpenStandardOutput());
        var error = Console.OpenStandardError();
        error.Write(new byte[] {255,0,128,13,10},0,5); error.Flush();
        return 37;
    }
}
'@ | Set-Content -LiteralPath $source -Encoding UTF8
    $native = Join-Path $testRoot 'native fixture.exe'
    $node = Join-Path $testRoot 'node fixture.exe'
    & $compiler /nologo /target:exe /reference:System.Web.Extensions.dll "/out:$native" $source
    Assert ($LASTEXITCODE -eq 0) 'fixture compiles'
    Copy-Item -LiteralPath $native -Destination $node
    $proxy = Join-Path $testRoot 'proxy script.mjs'
    [IO.File]::WriteAllText($proxy, '// harmless fixture')
    $state = Join-Path $testRoot 'private state'
    [IO.Directory]::CreateDirectory($state) | Out-Null
    $output = Join-Path $testRoot 'shim output'
    & $builder -NativeCodexPath $native -NodePath $node -ProxyPath $proxy -StateDir $state -OutputDir $output | Out-Null
    $shim = Join-Path $output 'codex-desktop-shim.exe'
    Assert (Test-Path -LiteralPath $shim) 'builder creates executable'
    # GUI subsystem avoids allocating a console even if the caller omitted CREATE_NO_WINDOW.
    $pe = [IO.File]::ReadAllBytes($shim)
    $header = [BitConverter]::ToInt32($pe, 60)
    Assert ([BitConverter]::ToUInt16($pe, $header + 24 + 68) -eq 2) 'shim uses Windows GUI subsystem'
    $weird = @('', 'space value', 'quote"value', 'tail\', 'two\\"quotes', ([string][char]0x6D4B + [char]0x8BD5))
    function Run-InteractiveCase([string]$executable, [string]$arguments) {
        $process = New-Object Diagnostics.Process
        $process.StartInfo.FileName = $executable
        $process.StartInfo.Arguments = $arguments
        $process.StartInfo.UseShellExecute = $false
        $process.StartInfo.CreateNoWindow = $true
        $process.StartInfo.RedirectStandardInput = $true
        $process.StartInfo.RedirectStandardOutput = $true
        $process.StartInfo.RedirectStandardError = $true
        $report = Join-Path $testRoot ([Guid]::NewGuid().ToString('N') + '.json')
        $process.StartInfo.EnvironmentVariables['SHIM_TEST_REPORT'] = $report
        try {
            Assert ($process.Start()) 'interactive fixture starts'
            foreach ($value in @(65, 0, 255, 10)) {
                $reply = New-Object byte[] 1
                $errorReply = New-Object byte[] 1
                $outRead = $process.StandardOutput.BaseStream.ReadAsync($reply, 0, 1)
                $errRead = $process.StandardError.BaseStream.ReadAsync($errorReply, 0, 1)
                $process.StandardInput.BaseStream.WriteByte([byte]$value)
                $process.StandardInput.BaseStream.Flush()
                $received = $outRead.Wait(3000)
                Assert $received ("interactive stdout reply arrives before stdin EOF; child received bytes: " + (Test-Path -LiteralPath ($report + '.received')))
                Assert ($errRead.Wait(3000)) 'interactive stderr reply arrives before stdin EOF'
                Assert ($outRead.Result -eq 1 -and $reply[0] -eq $value) 'interactive stdout byte preserved'
                Assert ($errRead.Result -eq 1 -and $errorReply[0] -eq $value) 'interactive stderr byte preserved'
                Assert (-not $process.HasExited) 'child stays alive for next exchange'
            }
            $process.StandardInput.Close()
            Assert ($process.WaitForExit(5000)) 'interactive child exits after EOF'
            Assert ($process.ExitCode -eq 37) 'interactive exit status preserved'
        } finally {
            if ($process.Id -and -not $process.HasExited) {
                $process.StandardInput.Close()
                if (-not $process.WaitForExit(3000)) { $process.Kill(); $process.WaitForExit() }
            }
            $process.Dispose()
        }
    }
    # Direct fixture is a control: no shim buffering is involved.
    Run-InteractiveCase $native '--interactive'
    Run-InteractiveCase $shim '--interactive'
    Run-InteractiveCase $shim 'app-server --interactive'
    function Run-Case([string[]]$arguments, [bool]$proxied, [bool]$earlyExit = $false) {
        $report = Join-Path $testRoot ([Guid]::NewGuid().ToString('N') + '.json')
        $process = New-Object Diagnostics.Process
        $process.StartInfo.FileName = $shim
        $process.StartInfo.Arguments = (($arguments | ForEach-Object { Quote $_ }) -join ' ')
        $process.StartInfo.UseShellExecute = $false
        $process.StartInfo.CreateNoWindow = $true
        $process.StartInfo.RedirectStandardInput = $true
        $process.StartInfo.RedirectStandardOutput = $true
        $process.StartInfo.RedirectStandardError = $true
        $process.StartInfo.EnvironmentVariables['SHIM_TEST_REPORT'] = $report
        $stdout = New-Object IO.MemoryStream
        $process.StartInfo.EnvironmentVariables['CODEX_WECHAT_DESKTOP_EXECUTABLE'] = 'inherited-untrusted.exe'
        $stderr = New-Object IO.MemoryStream
        try {
            Assert ($process.Start()) 'shim starts'
            $outTask = $process.StandardOutput.BaseStream.CopyToAsync($stdout)
            $errTask = $process.StandardError.BaseStream.CopyToAsync($stderr)
            $bytes = New-Object byte[] 65536
            for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = $i % 256 }
            if (-not $earlyExit) {
                $process.StandardInput.BaseStream.Write($bytes,0,$bytes.Length)
                $process.StandardInput.Close()
            }
            Assert ($process.WaitForExit(15000)) 'shim exits after stdin EOF'
            $outTask.Wait(); $errTask.Wait()
            Assert ($process.ExitCode -eq 37) 'child exit code preserved'
            $expectedBytes = if ($earlyExit) { '' } else { [Convert]::ToBase64String($bytes) }
            Assert ([Convert]::ToBase64String($stdout.ToArray()) -eq $expectedBytes) 'stdout raw bytes preserved'
            Assert ([Convert]::ToBase64String($stderr.ToArray()) -eq '/wCADQo=') 'stderr raw bytes preserved'
            $actual = Get-Content -LiteralPath $report -Raw -Encoding UTF8 | ConvertFrom-Json
            $expectedDesktop = if ($proxied) { $script:configuredDesktop } else { 'inherited-untrusted.exe' }
            Assert ($actual.desktop -eq $expectedDesktop) 'server launch metadata comes only from private configuration; passthrough preserves environment'
            $expected = if ($proxied) { @($proxy, '--native', $native, '--state-dir', $state, '--') + $arguments } else { $arguments }
            Assert ($actual.exe -eq $(if ($proxied) { $node } else { $native })) 'correct executable selected'
            Assert ($actual.args.Count -eq $expected.Count) 'argument count preserved'
            for ($i = 0; $i -lt $expected.Count; $i++) { Assert ($actual.args[$i] -ceq $expected[$i]) "argument $i preserved" }
        } finally {
            if ($process.Id -and -not $process.HasExited) { $process.Kill(); $process.WaitForExit() }
            $process.Dispose(); $stdout.Dispose(); $stderr.Dispose()
        }
    }
    $script:configuredDesktop = $null
    Run-Case (@('--version') + $weird) $false
    Run-Case @('app-server') $true
    $sidecar = Join-Path $output 'desktop-shim.private.json'
    $settings = Get-Content -LiteralPath $sidecar -Raw | ConvertFrom-Json
    $settings | Add-Member -NotePropertyName desktopPath -NotePropertyValue $native
    [IO.File]::WriteAllText($sidecar, ($settings | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
    $script:configuredDesktop = $native
    Run-Case (@('app-server', '--listen', 'stdio://') + $weird) $true
    Run-Case @('app-server', '--listen=stdio://') $true
    Run-Case @('app-server', '--listen', 'ws://127.0.0.1:4500') $false
    Run-Case @('app-server', '--listen=ws://127.0.0.1:4500') $false
    Run-Case @('app-server', '--listen') $false
    # Desktop startup reads one JSON document with stdin closed, before any RPC session.
    Run-Case @('app-server', '--print-startup-config', '--startup-client-info', '{"name":"codex_desktop"}') $false
    Run-Case @('app-server', '--print-startup-config', '--startup-sign-out') $false
    Run-Case @('-c', 'key="app-server"', 'app-server') $true
    foreach ($arg in @('--help', '-h', '--version', 'generate-ts', 'generate-json-schema', 'daemon', 'proxy')) {
        Run-Case @('app-server', $arg) $false
    }
    Run-Case @('exec', 'app-server') $false
    Run-Case @('--version', '--exit-before-eof') $false $true
    Run-Case @('app-server', '--exit-before-eof') $true $true
    foreach ($invalid in @(
        @{ NativeCodexPath = 'relative.exe'; NodePath = $node; ProxyPath = $proxy; StateDir = $state; OutputDir = (Join-Path $testRoot 'invalid relative') },
        @{ NativeCodexPath = $native; NodePath = $node; ProxyPath = (Join-Path $testRoot 'missing.mjs'); StateDir = $state; OutputDir = (Join-Path $testRoot 'invalid missing') },
        @{ NativeCodexPath = $native; NodePath = $node; ProxyPath = $proxy; StateDir = $state; OutputDir = 'relative-output' },
        @{ NativeCodexPath = $native; NodePath = $node; ProxyPath = $proxy; StateDir = $state; OutputDir = $testRoot }
    )) {
        $refused = $false
        try { & $builder @invalid | Out-Null } catch { $refused = $true }
        Assert $refused 'builder refuses invalid, missing, relative, or occupied paths'
    }
    $acl = Get-Acl -LiteralPath $output
    Assert $acl.AreAccessRulesProtected 'private directory disables inherited ACL rules'
    Assert (@($acl.Access).Count -eq 2) 'private directory allows only owner and SYSTEM'
    $sentinel = Join-Path $output 'unrelated.txt'
    [IO.File]::WriteAllText($sentinel, 'keep me')
    $refused = $false
    try { & $builder -NativeCodexPath $native -NodePath $node -ProxyPath $proxy -StateDir $state -OutputDir $output | Out-Null } catch { $refused = $true }
    Assert $refused 'builder refuses existing output'
    Assert ([IO.File]::ReadAllText($sentinel) -eq 'keep me') 'unrelated file preserved'
    'PASS: desktop shim routes native/proxy calls, preserves arguments/raw bytes/EOF/exit status, and refuses existing output.'
} finally {
    $resolved = [IO.Path]::GetFullPath($testRoot)
    $tempParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($tempParent, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($resolved) -notmatch '^codex-shim-test-[0-9a-f]{32}$') { throw 'Unsafe test cleanup path' }
    if (Test-Path -LiteralPath $resolved) { Remove-Item -LiteralPath $resolved -Recurse -Force }
}
