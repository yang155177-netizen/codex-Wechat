<#
.SYNOPSIS
Build a private Windows executable for a future CODEX_CLI_PATH override.
.DESCRIPTION
Does not activate the override or launch any desktop process. OutputDir must be
an entirely new dedicated directory. Paths are stored in its private sidecar,
never compiled into the executable. StateDir must be an existing dedicated
directory; the proxy is responsible for protecting it before writing secrets.
Proxy argument contract: node <ProxyPath> --native <NativeCodexPath>
  --state-dir <StateDir> -- <all original native arguments>
Only app-server serving is routed to the proxy; all other calls use native Codex.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$NativeCodexPath,
    [Parameter(Mandatory)][string]$NodePath,
    [Parameter(Mandatory)][string]$ProxyPath,
    [Parameter(Mandatory)][string]$StateDir,
    [Parameter(Mandatory)][string]$OutputDir,
    [string]$DesktopPath
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'helpers.ps1')
function Get-AbsoluteExistingPath([string]$Value, [string]$Kind) {
    if ($Value -notmatch '^(?:[a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)' -or
        -not (Test-Path -LiteralPath $Value -PathType $Kind)) { throw "Expected an absolute existing $Kind path." }
    return [IO.Path]::GetFullPath($Value)
}
$native = Get-AbsoluteExistingPath $NativeCodexPath Leaf
$nodeExe = Get-AbsoluteExistingPath $NodePath Leaf
$proxy = Get-AbsoluteExistingPath $ProxyPath Leaf
$state = Get-AbsoluteExistingPath $StateDir Container
$desktop = if ($DesktopPath) { Get-AbsoluteExistingPath $DesktopPath Leaf } else { $null }
if ($desktop -and [IO.Path]::GetExtension($desktop) -ne '.exe') { throw 'Desktop must be an .exe file.' }
if ([IO.Path]::GetExtension($native) -ne '.exe' -or [IO.Path]::GetExtension($nodeExe) -ne '.exe') { throw 'Native Codex and Node must be .exe files.' }
if ($OutputDir -notmatch '^(?:[a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)') { throw 'OutputDir must be absolute.' }
$destination = [IO.Path]::GetFullPath($OutputDir)
if (Test-Path -LiteralPath $destination) { throw 'OutputDir already exists; choose a new dedicated private directory.' }
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path -LiteralPath $compiler)) { throw 'Windows .NET Framework 4 compiler is unavailable.' }
# Reuse the plugin protections against sensitive roots, junctions, and broad ACL changes.
Protect-PluginDirectory $destination @($state, (Split-Path -Parent $native), (Split-Path -Parent $nodeExe), (Split-Path -Parent $proxy))
$exe = Join-Path $destination 'codex-desktop-shim.exe'
& $compiler /nologo /target:winexe /optimize+ /reference:System.Web.Extensions.dll "/out:$exe" (Join-Path $PSScriptRoot 'desktop-shim.cs')
if ($LASTEXITCODE -ne 0) { throw 'Desktop shim compilation failed; the private build directory is retained for inspection.' }
$config = [ordered]@{ version = 1; nativeCodexPath = $native; nodePath = $nodeExe; proxyPath = $proxy; stateDir = $state }
if ($desktop) { $config.desktopPath = $desktop }
$json = $config | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $destination 'desktop-shim.private.json'), $json, (New-Object Text.UTF8Encoding($false)))
Write-Output $exe
