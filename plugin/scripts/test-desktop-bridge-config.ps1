Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'helpers.ps1')
function Assert($v,$m) { if (-not $v) { throw "FAIL: $m" } }
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot ('..\..\work\bridge-config-'+[Guid]::NewGuid().ToString('N'))))
$private=Join-Path $root 'private'; Protect-PluginDirectory $private
$configDir=Join-Path $root 'host'; Protect-PluginDirectory $configDir
$state=Join-Path $configDir 'state'; Protect-PluginDirectory $state
$config=Join-Path $configDir 'config.json'
$manifestFile=Join-Path $private 'desktop-manifest.json'
$launcher=Join-Path $PSScriptRoot 'desktop.ps1'
[IO.File]::WriteAllText((Join-Path $private '.codex-wechat-desktop'),'codex-wechat-desktop-v1')
@{version=1;owner='codex-wechat-desktop-v1';enabled=$true;stateDir=(Join-Path $private 'desktop-state');nodePath=(Get-PluginNode);originalLaunch=@{executable='unused'}} | ConvertTo-Json | Set-Content $manifestFile
$initial=@{stateDir=$state;codexHome=(Join-Path $root 'home');executable='C:\fixture.exe';desktopRuntimePath='C:\old\runtime.json';desktopRuntimeDir=$null;unrelated=@{value='keep'}}
$initial | ConvertTo-Json -Depth 10 | Set-Content $config
Assert ((& $launcher enable-bridge -PrivateDir $private -ConfigPath $config).status -eq 'bridge-enabled') 'enable bridge'
$data=Read-PluginJson $config
Assert ($data.desktopRuntimeDir -eq (Join-Path $private 'desktop-state') -and -not $data.PSObject.Properties['desktopRuntimePath']) 'stable directory replaces file pointer'
$first=[IO.File]::ReadAllText($config)
& $launcher enable-bridge -PrivateDir $private -ConfigPath $config | Out-Null
Assert ([IO.File]::ReadAllText($config) -ceq $first) 'idempotent enable'
$info=New-Object Diagnostics.ProcessStartInfo((Get-PluginNode))
$info.UseShellExecute=$false; $info.CreateNoWindow=$true
$main=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\host\main.mjs'))
$info.Arguments='-e "setInterval(()=>{},1000)" -- ' + (ConvertTo-PluginArgument $main) + ' --config ' + (ConvertTo-PluginArgument $config)
$hostFixture=[Diagnostics.Process]::Start($info)
try {
 @{pid=$hostFixture.Id} | ConvertTo-Json | Set-Content (Join-Path $state 'runtime.json')
 foreach ($action in @('enable-bridge','disable-bridge','restore')) {
  $refused=$false; try { & $launcher $action -PrivateDir $private -ConfigPath $config | Out-Null } catch {$refused=$_.Exception.Message -match 'Stop the running'}
  Assert $refused "$action refuses running host"
  Assert (-not $hostFixture.HasExited) 'host is never stopped automatically'
  Assert ([IO.File]::ReadAllText($config) -ceq $first) 'running host settings remain unchanged'
 }
} finally {
 if (-not $hostFixture.HasExited) {$hostFixture.Kill(); $null=$hostFixture.WaitForExit(5000)}
 $hostFixture.Dispose()
 Remove-Item -LiteralPath (Join-Path $state 'runtime.json')
}
$data.unrelated.value='user edit'; $data | ConvertTo-Json -Depth 10 | Set-Content $config
& $launcher disable-bridge -PrivateDir $private -ConfigPath $config | Out-Null
$data=Read-PluginJson $config
Assert ($data.desktopRuntimePath -eq 'C:\old\runtime.json' -and $data.PSObject.Properties['desktopRuntimeDir'] -and $null -eq $data.desktopRuntimeDir -and $data.unrelated.value -eq 'user edit') 'restore exact field presence and preserve unrelated edits'
Assert ((& $launcher disable-bridge -PrivateDir $private -ConfigPath $config).status -eq 'bridge-disabled') 'idempotent disable'
& $launcher enable-bridge -PrivateDir $private -ConfigPath $config | Out-Null
$data=Read-PluginJson $config; $data.desktopRuntimeDir='C:\foreign'; $data | ConvertTo-Json -Depth 10 | Set-Content $config
$changed=[IO.File]::ReadAllText($config)
foreach ($action in @('enable-bridge','disable-bridge','restore')) {
 $refused=$false; try { & $launcher $action -PrivateDir $private -ConfigPath $config | Out-Null } catch {$refused=$_.Exception.Message -match 'changed'}
 Assert $refused "$action refuses changed owned fields"
 Assert ([IO.File]::ReadAllText($config) -ceq $changed) 'user fields preserved'
}
$data.desktopRuntimeDir=Join-Path $private 'desktop-state'; $data | ConvertTo-Json -Depth 10 | Set-Content $config
& $launcher disable-bridge -PrivateDir $private -ConfigPath $config | Out-Null
$data=Read-PluginJson $config
$data.PSObject.Properties.Remove('desktopRuntimeDir'); $data.PSObject.Properties.Remove('desktopRuntimePath')
$data | ConvertTo-Json -Depth 10 | Set-Content $config
& $launcher enable-bridge -PrivateDir $private -ConfigPath $config | Out-Null
Assert ((& $launcher restore -PrivateDir $private -ConfigPath $config).status -eq 'restored') 'restore disables bridge before launcher'
$data=Read-PluginJson $config
Assert (-not $data.PSObject.Properties['desktopRuntimeDir'] -and -not $data.PSObject.Properties['desktopRuntimePath']) 'restore preserves originally absent fields'
Assert (-not (Read-PluginJson $manifestFile).enabled) 'restore disables launcher after bridge'
$refused=$false
try { & $launcher enable-bridge -PrivateDir $private -ConfigPath (Join-Path $root 'missing.json') | Out-Null } catch {$refused=$true}
Assert $refused 'missing or different config cannot be changed'
'PASS: bridge configuration ownership, idempotence, exact field restoration and unrelated edits.'
