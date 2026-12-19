[CmdletBinding()]
param(
    [Parameter(Mandatory=$true,Position=0)]
    [ValidateSet('install','start','stop','status','open-page','startup','remove-startup')]
    [string]$Action,
    [string]$ConfigPath,
    [string]$ProjectPath,
    [string]$ProjectTitle,
    [string]$CodexExe,
    [string]$CodexHome,
    [string]$StateDir,
    [string]$Model,
    [switch]$NoWechat,
    [switch]$HttpOnly
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'helpers.ps1')
$pluginRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$mainFile = Join-Path $pluginRoot 'host\main.mjs'
$managerFile = Join-Path $PSScriptRoot 'manage.ps1'
$taskName = 'Codex-Wechat-Plugin'

try {
    if (-not $ConfigPath) { $ConfigPath = Get-PluginDefaultConfig }
    $ConfigPath = [IO.Path]::GetFullPath($ConfigPath)
    $nodeExe = Get-PluginNode

    if ($Action -eq 'install') {
        $managed = Join-Path (Split-Path -Parent $pluginRoot) '.codex-wechat-install'
        if (-not (Test-Path -LiteralPath $managed -PathType Leaf) -or
            [IO.File]::ReadAllText($managed) -cne 'codex-wechat-managed-v1' -or
            -not (Test-Path -LiteralPath (Join-Path $pluginRoot 'node_modules\qrcode\package.json'))) {
            $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $npm) { throw '找不到 npm，请重新安装 Node.js。' }
            & $npm.Source install --include=dev --ignore-scripts --no-audit --no-fund --prefix $pluginRoot
            if ($LASTEXITCODE -ne 0) { throw '依赖安装失败，请检查网络后重试。' }
        }
        if (Test-Path -LiteralPath $ConfigPath) {
            Write-Output '依赖已安装；保留已有私人配置。若要更换项目或设置，请编辑配置后重启。'
            exit 0
        }
        if (-not $CodexExe) {
            $found = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($found) { $CodexExe = $found.Source }
            elseif ($env:APPDATA) {
                $candidate = Join-Path $env:APPDATA 'npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'
                if (Test-Path -LiteralPath $candidate -PathType Leaf) { $CodexExe = $candidate }
            }
        }
        if (-not $CodexExe) { $CodexExe = Get-PluginPackagedCli }
        if (-not $CodexExe -or -not (Test-Path -LiteralPath $CodexExe -PathType Leaf) -or [IO.Path]::GetExtension($CodexExe) -ne '.exe') {
            throw '请用 -CodexExe 指定已安装的原生 codex.exe 完整路径；不能使用 codex.cmd。'
        }
        if (-not $StateDir) { $StateDir = Join-Path (Split-Path -Parent $ConfigPath) 'state' }
        $StateDir = [IO.Path]::GetFullPath($StateDir)
        if (-not $CodexHome) { $CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' } }
        $CodexHome = [IO.Path]::GetFullPath($CodexHome)
        $projects = @()
        if ($ProjectPath) {
            if (-not (Test-Path -LiteralPath $ProjectPath -PathType Container)) { throw '项目目录不存在。' }
            $ProjectPath = [IO.Path]::GetFullPath($ProjectPath)
            if (-not $ProjectTitle) { $ProjectTitle = Split-Path -Leaf $ProjectPath }
            $projects = @(@{ path=$ProjectPath; title=$ProjectTitle })
        }
        Protect-PluginDirectory (Split-Path -Parent $ConfigPath) -ForbiddenDirectories @($ProjectPath,$CodexHome)
        Protect-PluginDirectory $StateDir -ForbiddenDirectories @($ProjectPath,$CodexHome)
        $settings = [ordered]@{
            stateDir=$StateDir; codexHome=$CodexHome; executable=[IO.Path]::GetFullPath($CodexExe)
            model=$(if ($Model) { $Model } else { $null }); httpOnly=[bool]$HttpOnly; port=0
            defaultPermission='read-only'; projects=$projects; wechat=$(if ($NoWechat) { $false } else { @{ autoLogin=$false } })
        }
        [IO.File]::WriteAllText($ConfigPath, ($settings | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
        Write-Output '依赖及私人配置已准备好。下一步运行 start，再运行 open-page。尚未绑定微信或创建开机任务。'
        exit 0
    }

    $settings = Read-PluginJson $ConfigPath
    if (-not $settings.PSObject.Properties['stateDir'] -or -not [IO.Path]::IsPathRooted($settings.stateDir)) {
        throw '配置需要 stateDir 的完整路径。'
    }
    $runtimeState = [IO.Path]::GetFullPath($settings.stateDir)
    $runtime = Get-PluginRuntime $runtimeState
    $processInfo = $null
    if ($runtime) { $processInfo = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [long]$runtime.pid) -ErrorAction SilentlyContinue }
    $running = Test-PluginProcess $processInfo $nodeExe $mainFile $ConfigPath

    switch ($Action) {
        'start' {
            if ($running) { Write-Output '服务已经运行。用 open-page 打开私人页面。'; break }
            if (-not $NoWechat) {
                . (Join-Path $PSScriptRoot 'shared-start-helpers.ps1')
                if ((Test-PluginWechatEnabled $settings) -and (Test-OtherWeixinService (Get-CimInstance Win32_Process -Filter "Name='node.exe'"))) {
                    throw '检测到其他微信接收服务。请先核实并停止冲突服务，或使用 start -NoWechat 仅启动网页。'
                }
            }
            $protectedPaths = @()
            if ($settings.PSObject.Properties['codexHome']) { $protectedPaths += $settings.codexHome }
            if ($settings.PSObject.Properties['projects']) { foreach ($project in $settings.projects) { $protectedPaths += $project.path } }
            Protect-PluginDirectory $runtimeState -ForbiddenDirectories $protectedPaths
            $logDir = Join-Path $runtimeState 'logs'; Protect-PluginDirectory $logDir -ForbiddenDirectories $protectedPaths
            if (-not (Test-Path -LiteralPath $mainFile -PathType Leaf)) { throw '缺少宿主入口文件，请使用完整发行包。' }
            $arguments = (ConvertTo-PluginArgument $mainFile) + ' --config ' + (ConvertTo-PluginArgument $ConfigPath)
            if (-not $settings.PSObject.Properties['desktopRuntimeDir'] -and -not $settings.PSObject.Properties['desktopRuntimePath'] -and
                $settings.PSObject.Properties['executable'] -and (Test-PluginPackagedCli $settings.executable) -and
                -not (Test-Path -LiteralPath $settings.executable -PathType Leaf)) {
                $currentCli = Get-PluginPackagedCli
                if (-not $currentCli) { throw '桌面程序已更新或移除，未找到可用的 Codex。请检查安装。' }
                $arguments += ' --native-exe ' + (ConvertTo-PluginArgument $currentCli)
                Write-Output '检测到 Codex 桌面更新，本次启动将使用已安装的新版本。'
            }
            if ($NoWechat) { $arguments += ' --no-wechat' }
            # Keep ShellExecute enabled: PS5 redirection makes the background child
            # inherit captured parent pipe handles, so callers can wait forever for
            # EOF even after this script exits. The host owns its private log files.
            $child = Start-Process -FilePath $nodeExe -ArgumentList $arguments -WorkingDirectory $pluginRoot -WindowStyle Hidden -PassThru
            $ready = $false
            for ($attempt=0; $attempt -lt 40; $attempt++) {
                Start-Sleep -Milliseconds 250
                $child.Refresh()
                if ($child.HasExited) { break }
                $record = Get-PluginRuntime $runtimeState
                if ($record -and [long]$record.pid -eq $child.Id) { $ready=$true; break }
            }
            if ($ready) { Write-Output '服务已在后台启动。运行 open-page 打开私人控制页面。' }
            elseif ($child.HasExited) { throw '服务启动后退出。请在私人 stateDir/logs 中查看错误；不要公开完整日志。' }
            else { Write-Output '服务正在初始化。稍后运行 status；页面就绪后运行 open-page。' }
        }
        'status' {
            if ($running) { Write-Output '服务正在运行。' } else { Write-Output '未发现与本配置匹配的运行中服务。' }
        }
        'open-page' {
            if (-not $running) { throw '服务未运行；请先运行 start。' }
            $pageUrl = Get-PluginPageUrl $runtime
            Start-Process -FilePath $pageUrl | Out-Null
            Write-Output '已在浏览器打开私人控制页面。地址包含访问凭据，请勿分享。'
        }
        'stop' {
            if (-not $running) { Write-Output '未发现与本配置匹配的运行中服务；没有结束其他进程。'; break }
            try {
                $pageUrl = [Uri](Get-PluginPageUrl $runtime)
                $fragment = $pageUrl.Fragment.TrimStart('#')
                $token = if ($fragment.StartsWith('token=')) { [Uri]::UnescapeDataString($fragment.Substring(6)) } else { [Uri]::UnescapeDataString($fragment) }
                $shutdownUri = $pageUrl.GetLeftPart([UriPartial]::Authority) + '/api/shutdown'
                Invoke-RestMethod -Uri $shutdownUri -Method Post -Headers @{Authorization=('Bearer '+$token)} -TimeoutSec 5 | Out-Null
            } catch { # Never echo a request, bearer token, or secret URL in errors.
            }
            for ($attempt=0; $attempt -lt 20; $attempt++) {
                Start-Sleep -Milliseconds 250
                $processInfo = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [long]$runtime.pid) -ErrorAction SilentlyContinue
                if (-not (Test-PluginProcess $processInfo $nodeExe $mainFile $ConfigPath)) { break }
            }
            if (Test-PluginProcess $processInfo $nodeExe $mainFile $ConfigPath) {
                & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID ([string]$runtime.pid) /T /F 2>$null | Out-Null
                if ($LASTEXITCODE -ne 0) { throw '无法结束服务，请通过任务管理器核对该服务。' }
                Write-Output '服务及子进程已强制结束；未完成回合已中断。'
            } else { Write-Output '服务已停止。' }
        }
        'startup' {
            $powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ' + (ConvertTo-PluginArgument $managerFile) + ' start -ConfigPath ' + (ConvertTo-PluginArgument $ConfigPath)
            $taskAction = New-ScheduledTaskAction -Execute $powershellExe -Argument $arguments -WorkingDirectory $pluginRoot
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
            $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
            $principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
            $taskSettings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
            Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger $trigger -Principal $principal -Settings $taskSettings -Description '当前用户登录后启动 Codex 微信插件宿主。' -Force | Out-Null
            Write-Output '已登记当前用户登录后启动，不立即启动服务。移动项目目录后请重新登记。'
        }
        'remove-startup' {
            $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            if ($task) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }
            Write-Output '已取消登录自启动；当前正在运行的服务不受影响。'
        }
    }
} catch {
    # Keep URLs, tokens, native exception records and private JSON out of console logs.
    Write-Error ('操作未完成：' + $_.Exception.Message) -ErrorAction Continue
    exit 1
}
