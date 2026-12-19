<#
.SYNOPSIS
Prepare, launch, inspect, or deactivate the private desktop shared-backend launcher.
.DESCRIPTION
prepare builds a versioned shim without starting the desktop or registering MCP.
start requires the desktop to be closed and sets CODEX_CLI_PATH only in the new
child process. It uses the normal desktop profile and does not alter shortcuts.
install-tools registers the prepared MCP command using native Codex. remove-tools
removes only the unchanged entry installed by this launcher. A private backup is
retained for inspection; it is never copied over later user edits. restore removes
owned tools and disables the launcher. enable-bridge selects this desktop's
stable runtime directory in an existing private host configuration. disable-bridge
restores only the two owned configuration fields. Stop the host before changing
these settings. restore disables bridge sharing before removing tools. Start the
host and desktop separately; close and reopen the desktop yourself.
#>
[CmdletBinding()]
param(
    [Parameter(Position=0)][ValidateSet('prepare','start','status','restore','install-tools','remove-tools','enable-bridge','disable-bridge')][string]$Action = 'status',
    [string]$ConfigPath,
    [string]$CodexHome,
    [string]$PrivateDir = (Join-Path $env:LOCALAPPDATA 'Codex-Wechat-Desktop'),
    [string]$DesktopPath,
    [string]$UserDataPath,
    [string]$NativeCodexPath,
    [string]$NodePath,
    [string]$ProxyPath,
    [string]$McpPath,
    [string]$WebRuntimeFile = (Join-Path $env:LOCALAPPDATA 'Codex-Wechat-Plugin\state\runtime.json')
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5 initializes PSScriptRoot after binding -File parameters.
if (-not $ProxyPath) { $ProxyPath = Join-Path $PSScriptRoot '..\host\desktop-proxy.mjs' }
if (-not $McpPath) { $McpPath = Join-Path $PSScriptRoot '..\host\desktop-mcp-stdio.mjs' }
. (Join-Path $PSScriptRoot 'helpers.ps1')
function FullPath([string]$Value) {
    if ($Value -notmatch '^(?:[a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)') { throw 'An absolute path is required.' }
    return [IO.Path]::GetFullPath($Value)
}
function NoLinks([string]$Value) {
    $cursor = $Value
    while ($cursor) {
        if ((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Linked private paths are not supported.' }
        $parent = [IO.Directory]::GetParent($cursor)
        $cursor = if ($parent) { $parent.FullName } else { $null }
    }
}
function ExistingFile([string]$Value) {
    $full = FullPath $Value
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw 'A configured executable or source file is missing; run prepare with current paths.' }
    return $full
}
$private = FullPath $PrivateDir
NoLinks $private
$manifestFile = Join-Path $private 'desktop-manifest.json'
$ownerFile = Join-Path $private '.codex-wechat-desktop'
$toolsFile = Join-Path $private 'desktop-tools.json'
$bridgeFile = Join-Path $private 'desktop-bridge.json'
function WritePrivateJson([string]$Destination, $Data) {
    NoLinks $Destination
    $temp = Join-Path (Split-Path -Parent $Destination) ('desktop-write-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, ($Data | ConvertTo-Json -Depth 100), (New-Object Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $Destination) { [IO.File]::Replace($temp, $Destination, [NullString]::Value) }
        else { [IO.File]::Move($temp, $Destination) }
    } finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
}
function BridgeFields($Data) {
    $fields=[ordered]@{}
    foreach ($key in @('desktopRuntimeDir','desktopRuntimePath')) {
        $property=$Data.PSObject.Properties[$key]
        $fields[$key]=[ordered]@{present=($null -ne $property);value=$(if ($property) {$property.Value} else {$null})}
    }
    return [pscustomobject]$fields
}
function ManageBridge([bool]$Enable) {
    NoLinks $bridgeFile
    $record=if (Test-Path -LiteralPath $bridgeFile) {Read-PluginJson $bridgeFile} else {$null}
    if ($record -and ($record.owner -ne 'codex-wechat-desktop-v1' -or $record.version -ne 1)) {throw 'Unrecognized bridge ownership record.'}
    if (-not $Enable -and -not $record) {return 'bridge-disabled'}
    $file=if ($ConfigPath) {FullPath $ConfigPath} elseif ($record) {FullPath $record.configPath} else {FullPath (Get-PluginDefaultConfig)}
    NoLinks $file
    if ($record -and $record.configPath -ine $file) {throw 'Bridge ownership belongs to a different configuration; disable it there first.'}
    $directory=Split-Path -Parent $file
    if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or
        -not (Test-PluginStateMarker $directory) -or -not (Get-Acl -LiteralPath $directory).AreAccessRulesProtected) {throw 'An existing private host configuration is required; install the host first.'}
    $original=[IO.File]::ReadAllText($file)
    $data=Read-PluginJson $file
    $state=FullPath $data.stateDir
    $runtime=Get-PluginRuntime $state
    if ($runtime) {
        $processInfo=Get-CimInstance Win32_Process -Filter ('ProcessId=' + [long]$runtime.pid) -ErrorAction Stop
        $main=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\host\main.mjs'))
        if (Test-PluginProcess $processInfo (Get-PluginNode) $main $file) {throw 'Stop the running bridge host before changing desktop sharing; it will not be stopped automatically.'}
    }
    $current=BridgeFields $data
    if ($record -and $record.state -eq 'enabled') {
        if (($current | ConvertTo-Json -Depth 100 -Compress) -cne ($record.installed | ConvertTo-Json -Depth 100 -Compress)) {throw 'Owned bridge fields changed; user edits were preserved.'}
        if ($Enable) {
            if ($data.desktopRuntimeDir -cne $manifest.stateDir) {throw 'Prepared desktop directory changed; disable bridge before enabling again.'}
            return 'bridge-enabled'
        }
    } elseif ($record -and $record.state -eq 'pending') {throw 'Bridge update is unconfirmed; inspect the private recovery record before retrying.'}
    elseif (-not $Enable) {return 'bridge-disabled'}
    if ($Enable) {
        $data | Add-Member -NotePropertyName desktopRuntimeDir -NotePropertyValue (FullPath $manifest.stateDir) -Force
        $data.PSObject.Properties.Remove('desktopRuntimePath')
        $record=[pscustomobject]@{version=1;owner='codex-wechat-desktop-v1';configPath=$file;state='pending';prior=$current;installed=(BridgeFields $data)}
        WritePrivateJson $bridgeFile $record
    } else {
        foreach ($key in @('desktopRuntimeDir','desktopRuntimePath')) {
            $data.PSObject.Properties.Remove($key)
            if ($record.prior.$key.present) {$data | Add-Member -NotePropertyName $key -NotePropertyValue $record.prior.$key.value}
        }
    }
    if ([IO.File]::ReadAllText($file) -cne $original) {throw 'Host configuration changed during the operation; no settings were overwritten.'}
    WritePrivateJson $file $data
    $record.state=if ($Enable) {'enabled'} else {'disabled'}
    WritePrivateJson $bridgeFile $record
    return $(if ($Enable) {'bridge-enabled'} else {'bridge-disabled'})
}
function InvokeNativeMcp([string[]]$Arguments, [string]$Profile) {
    $info = New-Object Diagnostics.ProcessStartInfo((ExistingFile $manifest.nativeCodexPath))
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.Arguments = ($Arguments | ForEach-Object { ConvertTo-PluginArgument $_ }) -join ' '
    $info.EnvironmentVariables['CODEX_HOME'] = $Profile
    $process = [Diagnostics.Process]::Start($info)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(30000)) {
            # Only terminate the exact child we created, never a name/PID search.
            if (-not $process.HasExited) { $process.Kill() }
            if (-not $process.WaitForExit(5000)) { throw 'Native MCP command timed out and could not be stopped; do not retry until that command has exited.' }
            throw 'Native MCP command timed out and was stopped; inspect the private ownership record before retrying.'
        }
        if (-not $stdout.Wait(5000) -or -not $stderr.Wait(5000)) {throw 'Native MCP output did not close; operation remains unconfirmed. Inspect the private recovery record.'}
        $output = $stdout.GetAwaiter().GetResult()
        $null = $stderr.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) { throw 'Native MCP command failed. Configuration and private recovery records were retained; no backup was restored over user settings.' }
        return $output
    } finally { $process.Dispose() }
}
function ReadToolsRecord {
    NoLinks $toolsFile
    if (-not (Test-Path -LiteralPath $toolsFile)) { return $null }
    $record = Read-PluginJson $toolsFile
    if ($record.owner -ne 'codex-wechat-desktop-v1' -or $record.version -ne 1) { throw 'Unrecognized tools ownership record.' }
    return $record
}
function WriteToolsRecord($Record) {
    NoLinks $toolsFile
    $temp = Join-Path $private ('tools-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    [IO.File]::WriteAllText($temp, ($Record | ConvertTo-Json -Depth 30), (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $toolsFile) { [IO.File]::Replace($temp, $toolsFile, [NullString]::Value) }
    else { [IO.File]::Move($temp, $toolsFile) }
}
function GetToolEntry([string]$Profile) {
    $entries = InvokeNativeMcp @('mcp','list','--json') $Profile | ConvertFrom-Json
    $matches = @($entries | Where-Object { $_ -and $_.name -ceq 'codex_wechat_desktop' })
    if ($matches.Count -gt 1) { throw 'Ambiguous desktop MCP entries; no changes made.' }
    if ($matches.Count -eq 0) { return $null }
    return (InvokeNativeMcp @('mcp','get','codex_wechat_desktop','--json') $Profile | ConvertFrom-Json)
}
function ManageTools([bool]$Install) {
    $record = ReadToolsRecord
    $profile = if ($CodexHome) { FullPath $CodexHome } elseif ($record) { FullPath $record.codexHome } elseif ($env:CODEX_HOME) { FullPath $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
    NoLinks $profile
    $config = Join-Path $profile 'config.toml'
    NoLinks $config
    if ($record -and $record.codexHome -ine $profile) { throw 'Tools are owned in a different Codex home; remove them there first.' }
    $entry = GetToolEntry $profile
    if ($entry) {
        if (-not $record -or $record.state -ne 'installed') { throw 'A foreign or unconfirmed codex_wechat_desktop entry exists; it will not be overwritten.' }
        if (($entry | ConvertTo-Json -Depth 30 -Compress) -cne $record.entryJson) { throw 'The owned MCP entry has changed; user edits were preserved. Resolve the entry manually before retrying.' }
        if ($Install) {
            if (($manifest.mcpCommand.arguments | ConvertTo-Json -Compress) -cne $record.commandJson) { throw 'Prepared command changed; remove-tools before installing the replacement.' }
            return 'tools-installed'
        }
        $null = InvokeNativeMcp @('mcp','remove','codex_wechat_desktop') $profile
        if (GetToolEntry $profile) { throw 'MCP removal could not be verified; ownership record retained.' }
        $record.state = 'removed'; WriteToolsRecord $record
        $manifest.mcpCommand.executed = $false; WriteManifest $manifest
        return 'tools-removed'
    }
    if (-not $Install) { return 'tools-absent' }
    # Each attempt gets a unique private backup; never reuse or overwrite a backup.
    $backup = Join-Path $private ('config-before-tools-' + [Guid]::NewGuid().ToString('N') + '.bak')
    $existed = Test-Path -LiteralPath $config
    if ($existed) { [IO.File]::Copy($config, $backup, $false) }
    $record = [pscustomobject]@{ version=1; owner='codex-wechat-desktop-v1'; codexHome=$profile; state='pending'; configExisted=$existed; backupPath=$(if ($existed) {$backup} else {$null}); commandJson=($manifest.mcpCommand.arguments | ConvertTo-Json -Compress); entryJson=$null }
    WriteToolsRecord $record
    $null = InvokeNativeMcp $manifest.mcpCommand.arguments $profile
    $entry = GetToolEntry $profile
    if (-not $entry -or $entry.transport.command -cne $manifest.mcpCommand.arguments[4] -or
        ($entry.transport.args | ConvertTo-Json -Compress) -cne ($manifest.mcpCommand.arguments[5..7] | ConvertTo-Json -Compress)) { throw 'Installed MCP command could not be verified; private backup retained for inspection.' }
    $record.entryJson = $entry | ConvertTo-Json -Depth 30 -Compress
    $record.state = 'installed'; WriteToolsRecord $record
    $manifest.mcpCommand.executed = $true; WriteManifest $manifest
    return 'tools-installed'
}
function Assert-LauncherOwner {
    NoLinks $ownerFile
    if (-not (Test-Path -LiteralPath $ownerFile -PathType Leaf) -or [IO.File]::ReadAllText($ownerFile) -cne 'codex-wechat-desktop-v1') { throw 'This is not an owned desktop launcher directory.' }
}
function ReadManifest {
    NoLinks $manifestFile
    Assert-LauncherOwner
    $data = Read-PluginJson $manifestFile
    if ($data.version -ne 1 -or $data.owner -ne 'codex-wechat-desktop-v1') { throw 'Unsupported desktop manifest.' }
    return $data
}
function WriteManifest($Data) {
    NoLinks $manifestFile
    $temporary = Join-Path $private ('manifest-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temporary, ($Data | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $manifestFile) { [IO.File]::Replace($temporary, $manifestFile, [NullString]::Value) }
        else { [IO.File]::Move($temporary, $manifestFile) }
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary } }
}
function GetOwnedProcess($Data) {
    if (-not $Data.launch) { return $null }
    try {
        # PowerShell 7 may deserialize ISO timestamps as DateTime; Windows
        # PowerShell leaves them as strings. Compare exact UTC ticks in either case.
        $recordedStart = $Data.launch.startTimeUtc
        $recordedTicks = if ($recordedStart -is [DateTime]) {
            $recordedStart.ToUniversalTime().Ticks
        } elseif ($recordedStart -is [DateTimeOffset]) {
            $recordedStart.UtcDateTime.Ticks
        } else {
            [DateTimeOffset]::ParseExact([string]$recordedStart, 'o', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None).UtcDateTime.Ticks
        }
        $candidate = [Diagnostics.Process]::GetProcessById([int]$Data.launch.processId)
        if (-not $candidate.HasExited -and $candidate.MainModule.FileName -eq $Data.desktopPath -and
            $candidate.StartTime.ToUniversalTime().Ticks -eq $recordedTicks) { return $candidate }
        $candidate.Dispose()
    } catch { }
    return $null
}
function FindDesktops($Data) {
    $name = [IO.Path]::GetFileName($Data.desktopPath).Replace("'", "''")
    # Include other installed versions with the same executable name. Launching
    # into an existing Electron singleton would silently discard our environment.
    return @(Get-CimInstance Win32_Process -Filter "Name='$name'" -ErrorAction Stop)
}
if ($Action -eq 'prepare') {
    if (-not $DesktopPath -or -not $NativeCodexPath) {
        $package = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
        if (-not $package) { throw 'Codex desktop package was not found; provide DesktopPath and NativeCodexPath explicitly.' }
        if (-not $DesktopPath) { $DesktopPath = Join-Path $package.InstallLocation 'app\ChatGPT.exe' }
        if (-not $NativeCodexPath) { $NativeCodexPath = Join-Path $package.InstallLocation 'app\resources\codex.exe' }
    }
    $desktop = ExistingFile $DesktopPath
    $native = ExistingFile $NativeCodexPath
    if (-not $NodePath) { $NodePath = Get-PluginNode }
    $nodeExe = ExistingFile $NodePath
    $proxy = ExistingFile $ProxyPath
    $mcp = ExistingFile $McpPath
    $webRuntime = FullPath $WebRuntimeFile
    foreach ($exe in @($desktop, $native, $nodeExe)) { if ([IO.Path]::GetExtension($exe) -ne '.exe') { throw 'Desktop, native Codex, and Node must be Windows executables.' } }
    if ((Test-Path -LiteralPath $private) -and (Get-ChildItem -LiteralPath $private -Force | Select-Object -First 1)) {
        if (Test-Path -LiteralPath $manifestFile) {
            $previous = ReadManifest
            $existing = GetOwnedProcess $previous
            if ($existing) { $existing.Dispose(); throw 'Please close the desktop before preparing a replacement launcher.' }
        } else {
            # An interrupted first build may have created state but no usable manifest yet.
            Assert-LauncherOwner
            if (-not (Test-PluginStateMarker $private)) { throw 'Missing launcher private state marker.' }
            foreach ($entry in Get-ChildItem -LiteralPath $private -Force) {
                if ($entry.FullName -eq $ownerFile -or $entry.Name -eq '.codex-wechat-state') { continue }
                NoLinks $entry.FullName
                if (-not $entry.PSIsContainer -or $entry.Name -notmatch '^(desktop-state|build-[0-9]{14}-[a-f0-9]{32})$') {
                    throw 'Unexpected files in unfinished launcher directory. Original files preserved.'
                }
            }
        }
    }
    Protect-PluginDirectory $private @((Split-Path -Parent $desktop), (Split-Path -Parent $native), (Split-Path -Parent $nodeExe), (Split-Path -Parent $proxy), (Split-Path -Parent $mcp))
    if (-not (Test-Path -LiteralPath $ownerFile)) { [IO.File]::WriteAllText($ownerFile, 'codex-wechat-desktop-v1') }
    $state = Join-Path $private 'desktop-state'
    Protect-PluginDirectory $state
    $build = Join-Path $private ('build-' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmss') + '-' + [Guid]::NewGuid().ToString('N'))
    $shim = & (Join-Path $PSScriptRoot 'build-desktop-shim.ps1') -NativeCodexPath $native -NodePath $nodeExe -ProxyPath $proxy -StateDir $state -OutputDir $build -DesktopPath $desktop
    $manifest = [ordered]@{
        version = 1; owner = 'codex-wechat-desktop-v1'; enabled = $true
        desktopPath = $desktop; nativeCodexPath = $native; nodePath = $nodeExe; proxyPath = $proxy
        stateDir = $state; shimPath = $shim; preparedAtUtc = [DateTime]::UtcNow.ToString('o')
        originalLaunch = @{ executable = $desktop; arguments = @(); normalProfile = $true }
        mcpCommand = @{ executable = $native; arguments = @('mcp','add','codex_wechat_desktop','--',$nodeExe,$mcp,'--runtime-file',$webRuntime); executed = $false }
        launch = $null
    }
    WriteManifest $manifest
    [pscustomobject]@{ status = 'prepared'; manifestPath = $manifestFile; shimPath = $shim; mcpCommand = $manifest.mcpCommand }
    return
}
if (-not (Test-Path -LiteralPath $manifestFile)) {
    if ($Action -eq 'status') { [pscustomobject]@{ status = 'not-prepared'; manifestPath = $manifestFile }; return }
    throw 'Run prepare before using this desktop launcher.'
}
$manifest = ReadManifest
if ($Action -in @('enable-bridge','disable-bridge')) {
    $result=ManageBridge ($Action -eq 'enable-bridge')
    [pscustomobject]@{status=$result;message='Host configuration updated. Start the host separately; launch the desktop separately with start.'}
    return
}
if ($Action -in @('install-tools','remove-tools')) {
    $result = ManageTools ($Action -eq 'install-tools')
    [pscustomobject]@{ status = $result; message = 'Reopen Codex to refresh MCP tools. Private recovery records are retained.' }
    return
}
if ($Action -eq 'restore') {
    $bridgeResult=ManageBridge $false
    try { if (Test-Path -LiteralPath $toolsFile) { $null = ManageTools $false } }
    catch {throw ('Bridge configuration is disabled. MCP cleanup did not finish; launcher state was retained. ' + $_.Exception.Message)}
    $manifest.enabled = $false
    WriteManifest $manifest
    [pscustomobject]@{ status = 'restored'; originalExecutable = $manifest.originalLaunch.executable; message = 'Launcher disabled and unchanged owned MCP tools removed. Close the desktop yourself and reopen it from its original shortcut. Existing processes were not changed.' }
    return
}
$owned = GetOwnedProcess $manifest
if ($Action -eq 'status') {
    $state = if (-not $manifest.enabled) { 'restored' } elseif ($owned) { 'launched' } elseif (@(FindDesktops $manifest).Count -gt 0) { 'unproxied-running' } else { 'prepared' }
    [pscustomobject]@{ status = $state; processId = $(if ($owned) { $owned.Id } else { $null }); backendReady = $false; manifestPath = $manifestFile }
    if ($owned) { $owned.Dispose() }
    return
}
if (-not $manifest.enabled) { if ($owned) { $owned.Dispose() }; throw 'Launcher was restored; run prepare to enable it again.' }
if ($owned) {
    [pscustomobject]@{ status = 'launched'; processId = $owned.Id; backendReady = $false }
    $owned.Dispose(); return
}
if (@(FindDesktops $manifest).Count -gt 0) { throw 'Please close the currently running desktop, then reopen it with this launcher. An existing desktop cannot receive the new backend setting.' }
$desktop = ExistingFile $manifest.desktopPath
$shim = ExistingFile $manifest.shimPath
if (-not $shim.StartsWith($private.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Shim is outside the private launcher directory.' }
NoLinks $shim
$sidecar = Join-Path (Split-Path -Parent $shim) 'desktop-shim.private.json'
NoLinks $sidecar
$settings = Read-PluginJson $sidecar
foreach ($field in @('nativeCodexPath','nodePath','proxyPath','stateDir')) {
    if ($settings.$field -cne $manifest.$field) { throw 'Shim configuration differs from prepared manifest; run prepare again.' }
}
foreach ($field in @('nativeCodexPath','nodePath','proxyPath')) { $null = ExistingFile $manifest.$field }
$start = New-Object Diagnostics.ProcessStartInfo($desktop)
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.WorkingDirectory = Split-Path -Parent $desktop
$start.EnvironmentVariables['CODEX_CLI_PATH'] = $shim
$start.EnvironmentVariables.Remove('CODEX_WECHAT_DESKTOP_USER_DATA')
if (-not $UserDataPath) { $UserDataPath = $env:CODEX_ELECTRON_USER_DATA_PATH }
if ($UserDataPath) {
    $profile = FullPath $UserDataPath
    NoLinks $profile
    if (-not (Test-Path -LiteralPath $profile -PathType Container)) { throw 'Desktop profile directory must already exist.' }
    $start.EnvironmentVariables['CODEX_ELECTRON_USER_DATA_PATH'] = $profile
    # The desktop consumes/removes its own environment key before spawning Codex.
    $start.EnvironmentVariables['CODEX_WECHAT_DESKTOP_USER_DATA'] = $profile
    $start.Arguments = '"--user-data-dir=' + $profile.TrimEnd('\') + '"'
}
$child = [Diagnostics.Process]::Start($start)
try {
    $manifest.launch = [pscustomobject]@{ processId = $child.Id; startTimeUtc = $child.StartTime.ToUniversalTime().ToString('o') }
    WriteManifest $manifest
    [pscustomobject]@{ status = 'launched'; processId = $child.Id; backendReady = $false; message = 'Desktop process launched; backend/UI readiness still requires verification.' }
} finally { $child.Dispose() }
