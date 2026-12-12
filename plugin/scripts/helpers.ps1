Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-PluginDefaultConfig {
    if (-not $env:LOCALAPPDATA) { throw '此工具需要 Windows LOCALAPPDATA 目录。' }
    return Join-Path (Join-Path $env:LOCALAPPDATA 'Codex-Wechat-Plugin') 'config.json'
}

function Test-PluginPackagedCli([string]$Path) {
    return $Path -match '^[A-Z]:\\Program Files\\WindowsApps\\OpenAI\.Codex_\d+(?:\.\d+){3}_(?:x64|arm64)__2p2nqsd0c76g0\\app\\resources\\codex\.exe$'
}

function Get-PluginPackagedCli {
    $package = Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop |
        Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' } |
        Sort-Object Version -Descending | Select-Object -First 1
    if ($package) {
        $file = Join-Path $package.InstallLocation 'app\resources\codex.exe'
        if (Test-Path -LiteralPath $file -PathType Leaf) { return $file }
    }
}

function ConvertTo-PluginArgument([string]$Value) {
    # These arguments are filesystem paths. Windows filenames cannot contain quotes.
    if ($Value.Contains('"') -or $Value.Contains("`r") -or $Value.Contains("`n")) {
        throw '启动参数包含无效字符。'
    }
    return '"' + $Value + '"'
}

function Get-PluginNode {
    $command = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { throw '请先安装 Node.js 24 或更新版本，再重新打开 PowerShell。' }
    $versionText = & $command.Source --version
    if ($LASTEXITCODE -ne 0 -or $versionText -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) {
        throw '需要 Node.js 24 或更新版本。'
    }
    return $command.Source
}

function Read-PluginJson([string]$File) {
    try {
        if (-not (Test-Path -LiteralPath $File -PathType Leaf) -or (Get-Item -LiteralPath $File).Length -gt 1048576) {
            throw 'Missing or oversized JSON'
        }
        return Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch { throw '私人配置或运行记录不可读取；请检查文件是否存在及 JSON 格式。' }
}

function Get-PluginRuntime([string]$StateDir) {
    $file = Join-Path $StateDir 'runtime.json'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
    try {
        $runtime = Read-PluginJson $file
        if (-not $runtime.PSObject.Properties['pid'] -or [long]$runtime.pid -le 0) { return $null }
        return $runtime
    } catch { return $null }
}

function Test-PluginProcess($Process, [string]$NodeExe, [string]$MainFile, [string]$ConfigFile) {
    if (-not $Process -or -not $Process.ExecutablePath -or -not $Process.CommandLine) { return $false }
    if (-not [string]::Equals($Process.ExecutablePath, $NodeExe, [StringComparison]::OrdinalIgnoreCase)) { return $false }
    # Compare complete quoted or whitespace-delimited arguments, not path substrings.
    foreach ($argument in @($MainFile, $ConfigFile)) {
        $escaped = [regex]::Escape($argument)
        if ($Process.CommandLine -notmatch ('(?i)(?:^|\s)(?:"' + $escaped + '"|' + $escaped + ')(?=\s|$)')) { return $false }
    }
    return $Process.CommandLine -match '(?:^|\s)--config(?:\s|$)'
}

function Get-PluginPageUrl($Runtime) {
    try {
        $url = [Uri]$Runtime.url
        $origin = [Uri]$Runtime.origin
        if (-not $url.IsAbsoluteUri -or $url.Scheme -ne 'http' -or
            $url.Host -notin @('127.0.0.1', 'localhost', '[::1]', '::1') -or
            $url.UserInfo -or $url.GetLeftPart([UriPartial]::Authority) -ne $origin.GetLeftPart([UriPartial]::Authority) -or
            -not $url.Fragment) { throw 'Invalid local URL' }
        return $url.AbsoluteUri
    } catch { throw '运行记录中的页面地址无效；请重新启动服务。' }
}

function Test-PluginStateMarker([string]$Directory) {
    $marker = Join-Path $Directory '.codex-wechat-state'
    if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { return $false }
    $item = Get-Item -LiteralPath $marker -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 64) { return $false }
    return [IO.File]::ReadAllText($marker).Trim() -eq 'codex-wechat-private-v1'
}

function Test-PluginConfigDirectory([string]$Directory) {
    $file = Join-Path $Directory 'config.json'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $file -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
    foreach ($entry in Get-ChildItem -LiteralPath $Directory -Force) {
        if ($entry.Name -notin @('config.json','state','logs')) { return $false }
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
    }
    try {
        $data = Read-PluginJson $file
        foreach ($field in @('stateDir','codexHome','executable')) {
            if (-not $data.PSObject.Properties[$field] -or $data.$field -isnot [string] -or -not [IO.Path]::IsPathRooted($data.$field)) { return $false }
        }
        return [IO.Path]::GetExtension($data.executable) -eq '.exe'
    } catch { return $false }
}

function Protect-PluginDirectory([string]$Directory, [string[]]$ForbiddenDirectories = @()) {
    $full = [IO.Path]::GetFullPath($Directory)
    $pluginDirectory = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $forbidden = @($env:USERPROFILE, $env:CODEX_HOME, $env:SystemRoot, $env:LOCALAPPDATA, $env:APPDATA,
        $pluginDirectory, (Split-Path -Parent $pluginDirectory)) + $ForbiddenDirectories
    if ($env:USERPROFILE) { $forbidden += Join-Path $env:USERPROFILE '.codex' }
    if ($full.TrimEnd('\') -eq [IO.Path]::GetPathRoot($full).TrimEnd('\')) { throw '不能修改磁盘根目录的权限。' }
    foreach ($protected in $forbidden) {
        if (-not $protected) { continue }
        $protectedFull = [IO.Path]::GetFullPath($protected).TrimEnd('\')
        if ($full.TrimEnd('\') -eq $protectedFull -or $protectedFull.StartsWith($full.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)) {
            throw '私人目录不能使用用户主目录、项目目录、仓库根目录或系统数据根目录。'
        }
    }
    if (Test-Path -LiteralPath (Join-Path $full '.git')) { throw '不能修改 Git 项目根目录的权限。' }
    $current = $full
    while ($current) {
        if (Test-Path -LiteralPath $current) {
            if ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw '私人目录不能使用链接或目录联接。'
            }
        }
        $parent = [IO.Directory]::GetParent($current)
        $current = if ($parent) { $parent.FullName } else { $null }
    }
    if (Test-Path -LiteralPath $full) {
        if (-not (Test-Path -LiteralPath $full -PathType Container)) { throw '私人目录路径不是文件夹。' }
        if ((Get-ChildItem -LiteralPath $full -Force | Select-Object -First 1) -and
            -not (Test-PluginStateMarker $full) -and -not (Test-PluginConfigDirectory $full)) {
            throw '拒绝修改现有非空目录的权限；请选择新的专用私人目录。'
        }
    }
    [IO.Directory]::CreateDirectory($full) | Out-Null
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl.SetOwner($owner)
    foreach ($sid in @($owner, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule(
            $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
    }
    if ($PSVersionTable.PSVersion.Major -ge 6) {
        [IO.FileSystemAclExtensions]::SetAccessControl((New-Object IO.DirectoryInfo($full)), $acl)
    } else {
        [IO.Directory]::SetAccessControl($full, $acl)
    }
    $marker = Join-Path $full '.codex-wechat-state'
    if (-not (Test-Path -LiteralPath $marker)) {
        $stream = [IO.File]::Open($marker, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $bytes=[Text.Encoding]::UTF8.GetBytes('codex-wechat-private-v1'); $stream.Write($bytes,0,$bytes.Length) }
        finally { $stream.Dispose() }
    }
}
