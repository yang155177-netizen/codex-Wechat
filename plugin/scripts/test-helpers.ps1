$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'helpers.ps1')

function Assert-Plugin($Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

function Read-TestDirectoryAcl([string]$Directory) {
    if ($PSVersionTable.PSVersion.Major -ge 6) {
        $acl = [IO.FileSystemAclExtensions]::GetAccessControl((New-Object IO.DirectoryInfo($Directory)))
    } else {
        $acl = [IO.Directory]::GetAccessControl($Directory)
    }
    return $acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::All)
}

$nodePath = 'C:\Program Files\nodejs\node.exe'
$oldCli = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.1120.1.0_x64__2p2nqsd0c76g0\app\resources\codex.exe'
Assert-Plugin (Test-PluginPackagedCli $oldCli) 'Versioned official Codex path missed'
foreach ($custom in @('D:\custom\codex.exe', ($oldCli + '.bak'), $oldCli.Replace('OpenAI.Codex_', 'Other.Codex_'), $oldCli.Replace('2p2nqsd0c76g0','otherpublisher'))) {
    Assert-Plugin (-not (Test-PluginPackagedCli $custom)) 'Custom executable mistaken for desktop installation'
}
$mainPath = 'C:\Demo Project\plugin\host\main.mjs'
$configFile = 'C:\Private\config.json'
$fake = [pscustomobject]@{ ExecutablePath=$nodePath; CommandLine=('"{0}" "{1}" --config "{2}"' -f $nodePath,$mainPath,$configFile) }
Assert-Plugin (Test-PluginProcess $fake $nodePath $mainPath $configFile) 'Valid host process was refused'
$fake.ExecutablePath = 'C:\Other\node.exe'
Assert-Plugin (-not (Test-PluginProcess $fake $nodePath $mainPath $configFile)) 'Wrong executable was accepted'
$fake.ExecutablePath = $nodePath
$fake.CommandLine += '.backup'
Assert-Plugin (-not (Test-PluginProcess $fake $nodePath $mainPath $configFile)) 'Partial config argument was accepted'
Assert-Plugin ((ConvertTo-PluginArgument $mainPath) -eq ('"'+$mainPath+'"')) 'Space-containing argument was not quoted'
$rejected = $false
try { ConvertTo-PluginArgument 'bad"path' | Out-Null } catch { $rejected=$true }
Assert-Plugin $rejected 'Quote injection was accepted'
$record = [pscustomobject]@{origin='http://127.0.0.1:8765';url='http://127.0.0.1:8765/#fixture-secret'}
Assert-Plugin ((Get-PluginPageUrl $record).StartsWith('http://127.0.0.1:8765/')) 'Local page was refused'
foreach ($invalid in @('https://example.com/#fixture','http://127.0.0.1:9999/#fixture','http://127.0.0.1:8765/')) {
    $record.url=$invalid; $rejected=$false
    try { Get-PluginPageUrl $record | Out-Null } catch { $rejected=$true }
    Assert-Plugin $rejected 'Untrusted page URL was accepted'
}
foreach ($file in Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1') {
    $tokens=$null; $parseErrors=$null
    [Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$tokens,[ref]$parseErrors) | Out-Null
    Assert-Plugin ($parseErrors.Count -eq 0) ('PowerShell parse failed: '+$file.Name)
}
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('cw-private-check-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixtureRoot) | Out-Null
try {
    $ordinary = Join-Path $fixtureRoot 'ordinary'
    [IO.Directory]::CreateDirectory($ordinary) | Out-Null
    [IO.File]::WriteAllText((Join-Path $ordinary 'keep.txt'), 'unrelated')
    $before = Read-TestDirectoryAcl $ordinary
    $rejected = $false
    try { Protect-PluginDirectory $ordinary } catch { $rejected=$true }
    Assert-Plugin $rejected 'Nonempty unrelated directory was accepted'
    Assert-Plugin ((Read-TestDirectoryAcl $ordinary) -eq $before) 'Rejected directory ACL changed'
    Assert-Plugin (-not [IO.File]::Exists((Join-Path $ordinary '.codex-wechat-state'))) 'Rejected directory was marked'
    $private = Join-Path $fixtureRoot 'private'
    Protect-PluginDirectory $private
    Assert-Plugin ([IO.File]::ReadAllText((Join-Path $private '.codex-wechat-state')).Trim() -eq 'codex-wechat-private-v1') 'Private marker missing'
    [IO.File]::WriteAllText((Join-Path $private 'runtime-test.json'), '{}')
    Protect-PluginDirectory $private
    $rejected=$false
    try { Protect-PluginDirectory $private -ForbiddenDirectories @($private) } catch { $rejected=$true }
    Assert-Plugin $rejected 'Explicit project root was accepted despite marker'
    $rejected=$false
    try { Protect-PluginDirectory $private -ForbiddenDirectories @((Join-Path $private 'project')) } catch { $rejected=$true }
    Assert-Plugin $rejected 'Parent of protected project was accepted'
    [IO.Directory]::CreateDirectory((Join-Path $private '.git')) | Out-Null
    $rejected=$false
    try { Protect-PluginDirectory $private } catch { $rejected=$true }
    Assert-Plugin $rejected 'Marked git repository root was accepted'
    $configDir=Join-Path $fixtureRoot 'old-config';[IO.Directory]::CreateDirectory($configDir) | Out-Null
    $config=@{stateDir=(Join-Path $configDir 'state');codexHome=(Join-Path $fixtureRoot 'codex');executable='C:\Fixture\codex.exe'} | ConvertTo-Json
    [IO.File]::WriteAllText((Join-Path $configDir 'config.json'), $config)
    Protect-PluginDirectory $configDir
    Assert-Plugin ([IO.File]::Exists((Join-Path $configDir '.codex-wechat-state'))) 'Known component config directory was refused'
    $invalid=Join-Path $fixtureRoot 'invalid-marker';[IO.Directory]::CreateDirectory($invalid) | Out-Null
    [IO.File]::WriteAllText((Join-Path $invalid '.codex-wechat-state'), 'not-the-component')
    $rejected=$false
    try { Protect-PluginDirectory $invalid } catch { $rejected=$true }
    Assert-Plugin $rejected 'Invalid marker was accepted'
} finally {
    $resolvedFixture=[IO.Path]::GetFullPath($fixtureRoot)
    Assert-Plugin ([IO.Path]::GetDirectoryName($resolvedFixture).TrimEnd('\') -eq [IO.Path]::GetTempPath().TrimEnd('\')) 'Unsafe fixture cleanup path'
    Assert-Plugin ([IO.Path]::GetFileName($resolvedFixture).StartsWith('cw-private-check-')) 'Unsafe fixture cleanup name'
    Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
}
Write-Output 'PowerShell helper and syntax checks passed. No service or scheduled task was created.'
