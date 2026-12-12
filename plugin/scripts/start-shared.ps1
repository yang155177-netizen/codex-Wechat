[CmdletBinding()]
param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'helpers.ps1')
. (Join-Path $PSScriptRoot 'shared-start-helpers.ps1')
$desktopScript = Join-Path $PSScriptRoot 'desktop.ps1'
$manager = Join-Path $PSScriptRoot 'manage.ps1'
$main = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\host\main.mjs'))
$configFile = Get-PluginDefaultConfig
$private = Join-Path $env:LOCALAPPDATA 'Codex-Wechat-Desktop'
$manifestFile = Join-Path $private 'desktop-manifest.json'
$shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Invoke-PluginManager([string]$Operation, [string[]]$Extra = @()) {
    & $shell -NoProfile -ExecutionPolicy Bypass -File $manager $Operation -ConfigPath $configFile @Extra
    if ($LASTEXITCODE -ne 0) { throw '后台操作失败，请检查上面的提示。' }
}
function Get-RunningHost($Settings) {
    $runtime = Get-PluginRuntime $Settings.stateDir
    if (-not $runtime) { return }
    $processInfo = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [long]$runtime.pid)
    if (-not $processInfo) { return }
    if (-not (Test-PluginProcess $processInfo $node $main $configFile)) {
        throw '已有运行记录指向其他程序或另一份安装。请先从原安装目录核实运行状态。'
    }
    return $runtime
}
function Read-SharedApi($Runtime, [string]$Route) {
    $page = [Uri](Get-PluginPageUrl $Runtime)
    $bearer = [Uri]::UnescapeDataString($page.Fragment.TrimStart('#'))
    try {
        Invoke-RestMethod -Uri ($page.GetLeftPart([UriPartial]::Authority) + $Route) -Headers @{Authorization=('Bearer ' + $bearer)} -MaximumRedirection 0 -TimeoutSec 3
    } catch { return $null }
}
try {
    $node = Get-PluginNode
    $native = Get-PluginPackagedCli
    if (-not $native) { throw '未发现已安装的 Codex 桌面版。自定义安装请按 docs/desktop-shared.md 操作。' }
    $desktop = (& $desktopScript status).status
    $occupied = Test-OtherWeixinService (Get-CimInstance Win32_Process -Filter "Name='node.exe'")
    $settings = $null
    $running = $null
    if (Test-Path -LiteralPath $configFile) {
        $settings = Read-PluginJson $configFile
        $running = Get-RunningHost $settings
    }
    if ($CheckOnly) {
        [pscustomobject]@{desktop=$desktop; otherWeixinService=$occupied; installed=[bool]$settings; hostRunning=[bool]$running; needsPreparation=($desktop -in @('not-prepared','restored') -or (Read-PluginJson $manifestFile).nativeCodexPath -ne $native)}
        return
    }
    if ($occupied) { throw '检测到其他微信接收服务正在运行。请先核实绑定并停止冲突的接收服务，再使用此入口。' }
    if ($desktop -ne 'launched' -and (Get-Process -Name ChatGPT -ErrorAction SilentlyContinue)) {
        throw '请先正常退出 Codex 桌面版，再双击 Start-Shared.cmd。现有任务和窗口均已保留。'
    }
    if ($running) {
        $current = Read-SharedApi $running '/api/settings'
        if (-not $current -or -not $current.sharedDesktop) {
            throw '独立后台仍在运行或状态不可用。请等任务和审批结束，按说明停止独立后台后重试。'
        }
        if (-not $settings.PSObject.Properties['desktopRuntimeDir'] -or
            $settings.desktopRuntimeDir -ne (Join-Path $private 'desktop-state')) {
            throw '现有后台使用自定义共享配置，请继续使用原启动入口。'
        }
    }
    if (-not $settings) {
        Invoke-PluginManager install @('-CodexExe',$native)
        $settings = Read-PluginJson $configFile
    }
    if (-not $settings.PSObject.Properties['codexHome'] -or -not $settings.codexHome) { throw '请使用完整安装配置。' }
    if (-not (Test-PluginWechatEnabled $settings)) { throw '该配置已关闭微信。请在私人配置中启用微信后再使用共享入口。' }
    $runtimeFile = Join-Path $settings.stateDir 'runtime.json'
    $proxy = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\host\desktop-proxy.mjs'))
    $prepare = $desktop -in @('not-prepared','restored')
    if (-not $prepare) {
        $manifest = Read-PluginJson $manifestFile
        $prepare = $manifest.nativeCodexPath -ne $native -or $manifest.nodePath -ne $node -or
            $manifest.proxyPath -ne $proxy -or $manifest.mcpCommand.arguments[7] -ne $runtimeFile -or
            -not (Test-Path -LiteralPath $manifest.shimPath -PathType Leaf)
    }
    if ($prepare) { $null = & $desktopScript prepare -NativeCodexPath $native -WebRuntimeFile $runtimeFile }
    $null = & $desktopScript install-tools -CodexHome $settings.codexHome
    if (-not $running) {
        $null = & $desktopScript enable-bridge -ConfigPath $configFile
        Invoke-PluginManager start
    }
    $null = & $desktopScript start
    $deadline = [DateTime]::UtcNow.AddSeconds(55)
    do {
        $running = Get-RunningHost $settings
        if ($running) {
            $state = Read-SharedApi $running '/api/settings'
            $wx = Read-SharedApi $running '/dsh-wechat/api/status'
            $result = Get-SharedReadiness $state $wx
            if ($result -eq 'ready') { Write-Output '桌面与微信均已连接。可以在微信选择聊天并发送需求。'; return }
            if ($result -eq 'login') {
                Invoke-PluginManager open-page
                Write-Output '桌面已连接，请在本机页面添加微信机器人并扫码。'
                return
            }
            if ($result -eq 'independent') { throw '检测到独立后台，请检查共享配置。' }
        }
        Start-Sleep -Milliseconds 800
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($running) { Invoke-PluginManager open-page }
    throw '尚未确认桌面和微信都已连接。请查看本机页面与桌面登录状态，后台会继续等待。'
} catch {
    Write-Error $_.Exception.Message -ErrorAction Continue
    exit 1
}
