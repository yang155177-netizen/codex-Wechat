[CmdletBinding()]
param([switch]$NoLaunch, [switch]$NoShortcut, [switch]$Offline, [switch]$RestorePrevious)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'helpers.ps1')

# A stable program location keeps the desktop proxy and MCP command valid.
# No personal configuration, runtimes, uploads or arbitrary source files are copied.
$source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$homeDir = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Codex-Wechat-App'))
$current = Join-Path $homeDir 'current'
$markerName = '.codex-wechat-install'
$signature = 'codex-wechat-managed-v1'
$encoding = New-Object Text.UTF8Encoding($false)
$shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Assert-PlainPath([string]$Path) {
    $entry = Get-Item -Force -LiteralPath $Path
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '安装目录包含链接，请使用普通文件夹。' }
}
function Assert-ManagedBuild([string]$Folder) {
    Assert-PlainPath $homeDir
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Folder)) -ne $homeDir) { throw '安装目录越界。' }
    Assert-PlainPath $Folder
    $resolved = (Resolve-Path -LiteralPath $Folder).ProviderPath
    $marker = Join-Path $Folder $markerName
    if ($resolved -ne $Folder -or -not (Test-Path -LiteralPath $marker -PathType Leaf)) {
        throw '检测到非本程序管理的目录，已保留原文件。'
    }
    Assert-PlainPath $marker
    if ([IO.File]::ReadAllText($marker) -cne $signature) { throw '安装标记不匹配，已停止。' }
    $pkg = Read-PluginJson (Join-Path $Folder 'plugin\package.json')
    if ($pkg.name -ne 'codex-wechat-plugin') { throw '程序包身份不匹配。' }
    return [version]$pkg.version
}
function Rename-ManagedBuild([string]$From, [string]$To) {
    $null = Assert-ManagedBuild $From
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($To)) -ne $homeDir -or
        (Resolve-Path -LiteralPath $homeDir).ProviderPath -ne $homeDir -or (Test-Path -LiteralPath $To)) {
        throw '目标目录已存在或路径异常，未替换。'
    }
    [IO.Directory]::Move($From, $To)
}
function Assert-UpgradeIdle([switch]$Finish) {
    $cfg = Get-PluginDefaultConfig
    if (Test-Path -LiteralPath $cfg) {
        $settings = Read-PluginJson $cfg
        $path = Join-Path $settings.stateDir 'runtime.json'
        if (Test-Path -LiteralPath $path) {
            $runtime = Get-PluginRuntime $settings.stateDir
            if (-not $runtime) { throw '后台记录异常，请核实旧版安装和运行情况。' }
            $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [long]$runtime.pid)
            if ($process) {
                $main = Join-Path $current 'plugin\host\main.mjs'
                if ($NoLaunch -or -not (Test-PluginProcess $process $node $main $cfg)) {
                    throw '当前后台来自原安装或自定义目录，请按 README 的旧版迁移说明停止原后台。'
                }
                if ($Finish) {
                    $page = [uri](Get-PluginPageUrl $runtime)
                    $token = [uri]::UnescapeDataString(($page.Fragment.TrimStart('#') -replace '^token=',''))
                    try {
                        $response = Invoke-RestMethod -Uri ($page.GetLeftPart([UriPartial]::Authority) + '/api/prepare-update') -Method Post -Headers @{Authorization=('Bearer ' + $token)} -MaximumRedirection 0 -TimeoutSec 40
                        if (-not $response.ok) { throw 'not ready' }
                    } catch { throw '后台未确认空闲，请处理任务、审批和暂存附件后重试。没有强制停止进程。' }
                    for ($i=0;$i -lt 50;$i++) {
                        if (-not (Get-Process -Id $runtime.pid -ErrorAction SilentlyContinue)) { break }
                        Start-Sleep -Milliseconds 200
                    }
                    if (Get-Process -Id $runtime.pid -ErrorAction SilentlyContinue) { throw '后台仍在退出，请稍后重试。' }
                }
            }
        }
    }
    if (-not $NoLaunch) {
        if (-not (Get-PluginPackagedCli)) { throw '未发现 Codex 桌面应用。请先安装并登录，或按 README 使用独立模式。' }
        if (Get-Process -Name ChatGPT -ErrorAction SilentlyContinue) { throw '请正常退出 Codex 桌面后重试，当前窗口已保留。' }
        $manifest = Join-Path $env:LOCALAPPDATA 'Codex-Wechat-Desktop\desktop-manifest.json'
        if (Test-Path -LiteralPath $manifest) {
            $old = Read-PluginJson $manifest
            if ($old.enabled -and $old.proxyPath -ne (Join-Path $current 'plugin\host\desktop-proxy.mjs')) {
                throw '旧版共享入口仍在使用其他目录。请按 README 的旧版迁移说明恢复原入口后重试。'
            }
        }
    }
}
function New-StagedBuild {
    $stage = Join-Path $homeDir ('stage-' + [guid]::NewGuid().ToString('N'))
    $files = @(
        'LICENSE'
        'NOTICE.md'
        'README.md'
        'SECURITY.md'
        'Start-Shared.cmd'
        'docs\desktop-shared.md'
        'plugin\UPSTREAM_PATCHES.md'
        'plugin\host\approval-preview.mjs'
        'plugin\host\catalog.mjs'
        'plugin\host\child-threads.mjs'
        'plugin\host\codex-host.mjs'
        'plugin\host\config-reload.mjs'
        'plugin\host\context.mjs'
        'plugin\host\desktop-connection.mjs'
        'plugin\host\desktop-mcp-stdio.mjs'
        'plugin\host\desktop-mcp.mjs'
        'plugin\host\desktop-mux.mjs'
        'plugin\host\desktop-projects.mjs'
        'plugin\host\desktop-proxy.mjs'
        'plugin\host\desktop-rpc.mjs'
        'plugin\host\file-intent.mjs'
        'plugin\host\intent-router.mjs'
        'plugin\host\project-files.mjs'
        'plugin\host\wechat-files.mjs'
        'plugin\host\main.mjs'
        'plugin\host\mcp.mjs'
        'plugin\host\outbound-file.mjs'
        'plugin\host\plugin-scope.mjs'
        'plugin\host\plugin-transition.mjs'
        'plugin\host\private-state.mjs'
        'plugin\host\rpc.mjs'
        'plugin\host\selection.mjs'
        'plugin\host\tool-guidance.mjs'
        'plugin\host\web-ui.html'
        'plugin\host\web.mjs'
        'plugin\host\wechat-navigation.mjs'
        'plugin\host\wechat-permissions.mjs'
        'plugin\package-lock.json'
        'plugin\package.json'
        'plugin\scripts\build-desktop-shim.ps1'
        'plugin\scripts\desktop-shim.cs'
        'plugin\scripts\desktop.ps1'
        'plugin\scripts\helpers.ps1'
        'plugin\scripts\install-or-update.ps1'
        'plugin\scripts\manage.ps1'
        'plugin\scripts\open-page.ps1'
        'plugin\scripts\shared-start-helpers.ps1'
        'plugin\scripts\start-shared.ps1'
        'plugin\vendor\dsh-wechat\LICENSE'
        'plugin\vendor\dsh-wechat\lib\approval.js'
        'plugin\vendor\dsh-wechat\lib\bridge.js'
        'plugin\vendor\dsh-wechat\lib\channel.js'
        'plugin\vendor\dsh-wechat\lib\cli-flags.js'
        'plugin\vendor\dsh-wechat\lib\client.js'
        'plugin\vendor\dsh-wechat\lib\commands.js'
        'plugin\vendor\dsh-wechat\lib\config.js'
        'plugin\vendor\dsh-wechat\lib\errorspage.js'
        'plugin\vendor\dsh-wechat\lib\harness.js'
        'plugin\vendor\dsh-wechat\lib\ilink\api.js'
        'plugin\vendor\dsh-wechat\lib\ilink\crypto.js'
        'plugin\vendor\dsh-wechat\lib\ilink\media.js'
        'plugin\vendor\dsh-wechat\lib\index.js'
        'plugin\vendor\dsh-wechat\lib\log.js'
        'plugin\vendor\dsh-wechat\lib\login.js'
        'plugin\vendor\dsh-wechat\lib\onboarding.js'
        'plugin\vendor\dsh-wechat\lib\qr.js'
        'plugin\vendor\dsh-wechat\lib\qrstate.js'
        'plugin\vendor\dsh-wechat\lib\render.js'
        'plugin\vendor\dsh-wechat\lib\retry.js'
        'plugin\vendor\dsh-wechat\lib\store.js'
        'plugin\vendor\dsh-wechat\lib\tools.js'
        'plugin\vendor\dsh-wechat\lib\version.js'
        'plugin\vendor\dsh-wechat\lib\waits.js'
        'plugin\vendor\dsh-wechat\package.json'
    )
    foreach ($file in $files) {
        $inputFile = Join-Path $source $file
        Assert-PlainPath $inputFile
        $dest = Join-Path $stage $file
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
        [IO.File]::Copy($inputFile,$dest,$false)
    }
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $options = @('ci','--include=dev','--ignore-scripts','--no-fund','--no-audit')
    if ($Offline) { $options += '--offline' }
    Push-Location -LiteralPath (Join-Path $stage 'plugin')
    try {
        & $npm.Source @options | Out-Host
        if ($LASTEXITCODE -ne 0) { throw '依赖安装失败，请检查网络。原程序保留。' }
    } finally { Pop-Location }
    [IO.File]::WriteAllText((Join-Path $stage $markerName),$signature,$encoding)
    return $stage
}
function Assert-StartupFiles([string]$Folder) {
    foreach ($name in @('Start-Shared.cmd','plugin\scripts\start-shared.ps1','plugin\scripts\desktop.ps1',
        'plugin\scripts\manage.ps1','plugin\scripts\helpers.ps1','plugin\scripts\shared-start-helpers.ps1',
        'plugin\scripts\build-desktop-shim.ps1','plugin\scripts\desktop-shim.cs','plugin\host\main.mjs',
        'plugin\host\desktop-proxy.mjs','plugin\host\desktop-mcp-stdio.mjs','plugin\host\web-ui.html',
        'plugin\vendor\dsh-wechat\lib\index.js','plugin\node_modules\qrcode\package.json')) {
        $file = Join-Path $Folder $name
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw ('缺少启动文件，原程序保留。' + $name) }
        for ($p = $file; $p -ne $Folder; $p = [IO.Path]::GetDirectoryName($p)) { Assert-PlainPath $p }
    }
    Push-Location -LiteralPath (Join-Path $Folder 'plugin')
    try {
        & $node --input-type=module -e "await import('./host/main.mjs'); await import('./vendor/dsh-wechat/lib/index.js'); await import('qrcode')" | Out-Host
        if ($LASTEXITCODE -ne 0) { throw '模块检查失败，未替换当前程序。' }
    } finally { Pop-Location }
}
function Set-StartLink {
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    if (-not $desktop) { throw '未找到桌面目录。' }
    $link = Join-Path $desktop 'Codex-Wechat.lnk'
    $cmd = Join-Path $current 'Start-Shared.cmd'
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
    if (Test-Path -LiteralPath $link) {
        if ($shortcut.TargetPath -ne $cmd) { throw '已有同名快捷方式，已原样保留。' }
        return
    }
    $shortcut.TargetPath = $cmd
    $shortcut.WorkingDirectory = $current
    $shortcut.Save()
}

try {
    $node = Get-PluginNode
    Assert-UpgradeIdle
    $null = [IO.Directory]::CreateDirectory($homeDir)
    Assert-PlainPath $homeDir
    $lock = [IO.File]::Open((Join-Path $homeDir 'install.lock'),'OpenOrCreate','ReadWrite','None')
    try {
        $previous = $null
        if (Test-Path -LiteralPath $current) { $previous = Assert-ManagedBuild $current }
        if ($RestorePrevious) {
            $candidate = Get-ChildItem -LiteralPath $homeDir -Directory |
                Where-Object { $_.Name -match '^backup-[0-9]{17}-[a-f0-9]{32}$' } |
                Sort-Object Name -Descending | Select-Object -First 1
            if (-not $candidate) { throw '没有可恢复的程序备份。' }
            $stage = $candidate.FullName
        } else {
            $package = Read-PluginJson (Join-Path $source 'plugin\package.json')
            if ($previous -and [version]$package.version -lt $previous) { throw '所选版本更早，请下载新版本或使用恢复入口。' }
            Write-Host ('正在准备 Codex-Wechat ' + $package.version)
            $stage = New-StagedBuild
        }
        $version = Assert-ManagedBuild $stage
        Assert-StartupFiles $stage
        Assert-UpgradeIdle -Finish
        $backup = Join-Path $homeDir ('backup-' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff') + '-' + [guid]::NewGuid().ToString('N'))
        if ($previous) { Rename-ManagedBuild $current $backup }
        try { Rename-ManagedBuild $stage $current }
        catch {
            if ($previous -and -not (Test-Path -LiteralPath $current)) { Rename-ManagedBuild $backup $current }
            throw
        }
        Write-Host ('程序已就绪 ' + $version + '，入口位于 ' + (Join-Path $current 'Start-Shared.cmd'))
        if (-not $NoShortcut) {
            try { Set-StartLink } catch { Write-Warning $_.Exception.Message }
        }
    } finally { $lock.Dispose() }
    if (-not $NoLaunch) {
        & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $current 'plugin\scripts\start-shared.ps1')
        if ($LASTEXITCODE -ne 0) { throw '程序已安装，连接未就绪。请按提示修复后重试桌面快捷方式。' }
    }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
