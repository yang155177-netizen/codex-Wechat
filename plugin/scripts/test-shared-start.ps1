$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'shared-start-helpers.ps1')
function Assert-Shared($Ok, $Reason) { if (-not $Ok) { throw $Reason } }
$portal = [pscustomobject]@{sharedDesktop=$true;backendReady=$false}
$online = [pscustomobject]@{connected=$true;loggedIn=$true}
Assert-Shared ((Get-SharedReadiness $portal $online) -eq 'waiting') 'WeChat alone does not prove connection to desktop.'
$portal.backendReady=$true
Assert-Shared ((Get-SharedReadiness $portal $null) -eq 'unavailable') 'Disabled WeChat cannot report success.'
Assert-Shared ((Get-SharedReadiness $portal ([pscustomobject]@{connected=$false;loggedIn=$false})) -eq 'login') 'Binding is required.'
Assert-Shared ((Get-SharedReadiness $portal ([pscustomobject]@{connected=$false;loggedIn=$true})) -eq 'offline') 'A temporary connection loss is not a logout.'
Assert-Shared ((Get-SharedReadiness $portal $online) -eq 'ready') 'Both channels must be ready.'
Assert-Shared ((Get-SharedReadiness $portal ([pscustomobject]@{connected=$false;bots=@($online)})) -eq 'ready') 'Secondary binding ignored.'
$portal.sharedDesktop=$false
Assert-Shared ((Get-SharedReadiness $portal $online) -eq 'independent') 'Independent host must not be misidentified.'
Assert-Shared ((Get-SharedReadiness ([pscustomobject]@{sharedDesktop=$true}) $online) -eq 'waiting') 'Legacy host without explicit readiness must not claim success.'
Assert-Shared (Test-OtherWeixinService @([pscustomobject]@{CommandLine='"node.exe" --import tsx src/cli.ts weixin serve'})) 'Competing receiver missed.'
Assert-Shared (-not (Test-OtherWeixinService @([pscustomobject]@{CommandLine='node.exe unrelated.mjs'}))) 'Unrelated Node process blocked.'
Assert-Shared (Test-PluginWechatEnabled ([pscustomobject]@{})) 'Default receiver ignored.'
foreach ($disabled in @($false, [pscustomobject]@{enabled=$false})) {
    Assert-Shared (-not (Test-PluginWechatEnabled ([pscustomobject]@{wechat=$disabled}))) 'Web-only host incorrectly blocked.'
}
'PASS: shared desktop readiness and competing receiver guard.'
