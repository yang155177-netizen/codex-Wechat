Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
function Assert($Value, $Message) { if (-not $Value) { throw "FAIL: $Message" } }
$fixture = Join-Path $PSScriptRoot ('..\..\work\desktop-tools-' + [Guid]::NewGuid().ToString('N'))
$fixture = [IO.Path]::GetFullPath($fixture)
[IO.Directory]::CreateDirectory($fixture) | Out-Null
# Retain the small private fixture for inspection; never touch the real profile.
. (Join-Path $PSScriptRoot 'helpers.ps1')
$private = Join-Path $fixture 'private'
Protect-PluginDirectory $private
$profile = Join-Path $fixture 'home'
[IO.Directory]::CreateDirectory($profile) | Out-Null
$source = Join-Path $private 'fake.cs'
@'
using System;
using System.IO;
using System.Collections.Generic;
using System.Web.Script.Serialization;
class Fake {
 static void Main(string[] a) {
  if(a[0]=="pipe-child") { System.Threading.Thread.Sleep(12000); return; }
  var j = new JavaScriptSerializer();
  var root = Environment.GetEnvironmentVariable("CODEX_HOME");
  var f = Path.Combine(root,"config.toml");
  if(a[1]=="list" && File.Exists(Path.Combine(root,"pipe"))) {
   var i=new System.Diagnostics.ProcessStartInfo(System.Reflection.Assembly.GetExecutingAssembly().Location,"pipe-child"); i.UseShellExecute=false; i.CreateNoWindow=true;
   var child=System.Diagnostics.Process.Start(i); File.WriteAllText(Path.Combine(root,"pipe-pid"),child.Id.ToString()); Console.WriteLine("[]"); return;
  }
  if(a[1]=="add" && File.Exists(Path.Combine(root,"delay"))) { File.WriteAllText(Path.Combine(root,"writer-pid"),System.Diagnostics.Process.GetCurrentProcess().Id.ToString()); System.Threading.Thread.Sleep(32000); File.WriteAllText(Path.Combine(root,"late-write"),"bad"); }
  var d = File.Exists(f) ? j.Deserialize<Dictionary<string,object>>(File.ReadAllText(f)) : new Dictionary<string,object>();
  if(a[1]=="list") { Console.WriteLine(d.ContainsKey("server") ? "["+j.Serialize(d["server"])+"]" : "[]"); return; }
  if(a[1]=="get") { Console.WriteLine(j.Serialize(d["server"])); return; }
  if(a[1]=="add") d["server"] = new { name=a[2], enabled=true, transport=new {type="stdio",command=a[4],args=new string[]{a[5],a[6],a[7]},env=(object)null,cwd=(object)null} };
  if(a[1]=="remove") d.Remove("server");
  File.WriteAllText(f,j.Serialize(d));
  if(File.Exists(Path.Combine(root,"fail-after-write"))) Environment.Exit(9);
 }
}
'@ | Set-Content -LiteralPath $source -Encoding UTF8
$exe = Join-Path $private 'native.exe'
& (Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe') /nologo /reference:System.Web.Extensions.dll "/out:$exe" $source
Assert ($LASTEXITCODE -eq 0) 'fixture compiles'
$launcher = Join-Path $PSScriptRoot 'desktop.ps1'
$mcpArgs = @('mcp','add','codex_wechat_desktop','--',$exe,(Join-Path $fixture 'mcp script.mjs'),'--runtime-file',(Join-Path $fixture 'runtime.json'))
[IO.File]::WriteAllText((Join-Path $private '.codex-wechat-desktop'),'codex-wechat-desktop-v1')
@{ version=1; owner='codex-wechat-desktop-v1'; enabled=$true; nativeCodexPath=$exe; originalLaunch=@{executable=$exe}; mcpCommand=@{executable=$exe;arguments=$mcpArgs;executed=$false} } | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $private 'desktop-manifest.json')
$config = Join-Path $profile 'config.toml'
[IO.File]::WriteAllText($config,'{"unrelated":"keep"}')
$original = [IO.File]::ReadAllText($config)
$beforeHome = $env:CODEX_HOME
$r = & $launcher install-tools -PrivateDir $private -CodexHome $profile
Assert ($r.status -eq 'tools-installed') 'install action registers MCP'
$record = Get-Content (Join-Path $private 'desktop-tools.json') -Raw | ConvertFrom-Json
Assert ([IO.File]::ReadAllText($record.backupPath) -ceq $original) 'private backup retains exact original settings'
Assert ((Get-Acl $private).AreAccessRulesProtected) 'ownership records and backups inherit private ACL'
Assert ($env:CODEX_HOME -ceq $beforeHome) 'parent CODEX_HOME unchanged'
$first = [IO.File]::ReadAllText($config)
Assert ((& $launcher install-tools -PrivateDir $private -CodexHome $profile).status -eq 'tools-installed') 'install is idempotent'
Assert ([IO.File]::ReadAllText($config) -ceq $first) 'idempotence avoids rewrites'
$data = $first | ConvertFrom-Json
$data.unrelated = 'user edit'
$data | ConvertTo-Json -Depth 8 | Set-Content $config
Assert ((& $launcher remove-tools -PrivateDir $private -CodexHome $profile).status -eq 'tools-removed') 'remove owned server'
$data = Get-Content $config -Raw | ConvertFrom-Json
Assert ($data.unrelated -eq 'user edit' -and -not $data.PSObject.Properties['server']) 'remove preserves unrelated edits'
Assert ((& $launcher remove-tools -PrivateDir $private -CodexHome $profile).status -eq 'tools-absent') 'remove is idempotent'
& $launcher install-tools -PrivateDir $private -CodexHome $profile | Out-Null
Assert ((& $launcher restore -PrivateDir $private -CodexHome $profile).status -eq 'restored') 'restore removes unchanged owned tools'
$data = Get-Content $config -Raw | ConvertFrom-Json
Assert ($data.unrelated -eq 'user edit' -and -not $data.PSObject.Properties['server']) 'restore preserves later unrelated edits'
& $launcher install-tools -PrivateDir $private -CodexHome $profile | Out-Null
$data = Get-Content $config -Raw | ConvertFrom-Json
$data.server.transport.command = 'foreign.exe'
$data | ConvertTo-Json -Depth 8 | Set-Content $config
$changed = [IO.File]::ReadAllText($config)
foreach ($action in @('install-tools','remove-tools','restore')) {
 $refused=$false
 try { & $launcher $action -PrivateDir $private -CodexHome $profile | Out-Null } catch { $refused=$_.Exception.Message -match 'changed|owned|foreign' }
 Assert $refused "$action refuses user-modified entry"
 Assert ([IO.File]::ReadAllText($config) -ceq $changed) "$action preserves user edit"
}
Remove-Item -LiteralPath (Join-Path $private 'desktop-tools.json')
$refused=$false
try { & $launcher install-tools -PrivateDir $private -CodexHome $profile | Out-Null } catch { $refused=$_.Exception.Message -match 'foreign|owned' }
Assert $refused 'foreign same-name server is refused without ownership record'
Assert ([IO.File]::ReadAllText($config) -ceq $changed) 'foreign config unchanged'
[IO.File]::WriteAllText($config,'{"unrelated":"latest edit"}')
[IO.File]::WriteAllText((Join-Path $profile 'fail-after-write'),'')
$refused=$false
try { & $launcher install-tools -PrivateDir $private -CodexHome $profile | Out-Null } catch { $refused=$_.Exception.Message -match 'failed' }
Assert $refused 'native command failure is reported without stdout or stderr'
$record = Get-Content (Join-Path $private 'desktop-tools.json') -Raw | ConvertFrom-Json
Assert ($record.state -eq 'pending') 'failed install retains pending recovery record'
Assert ([IO.File]::ReadAllText($record.backupPath) -ceq '{"unrelated":"latest edit"}') 'failed install retains original private backup'
$partial = [IO.File]::ReadAllText($config)
$refused=$false
try { & $launcher remove-tools -PrivateDir $private -CodexHome $profile | Out-Null } catch { $refused=$_.Exception.Message -match 'unconfirmed' }
Assert $refused 'partial install requires inspection instead of unsafe rollback'
Assert ([IO.File]::ReadAllText($config) -ceq $partial) 'failed install is never rolled back over current settings'
Remove-Item -LiteralPath (Join-Path $private 'desktop-tools.json'), (Join-Path $profile 'fail-after-write')
[IO.File]::WriteAllText($config,'{}')
[IO.File]::WriteAllText((Join-Path $profile 'delay'),'')
$refused=$false
try { & $launcher install-tools -PrivateDir $private -CodexHome $profile | Out-Null } catch { $refused=$_.Exception.Message -match 'timed out' }
Assert $refused 'timeout is reported'
$writerId=[int][IO.File]::ReadAllText((Join-Path $profile 'writer-pid'))
$alive = [bool](Get-Process -Id $writerId -ErrorAction SilentlyContinue)
Start-Sleep -Seconds 3
Assert (-not $alive) 'timed-out owned writer is stopped before returning'
Assert (-not (Test-Path (Join-Path $profile 'late-write'))) 'timed-out writer cannot change settings later'
[IO.File]::WriteAllText((Join-Path $profile 'pipe'),'')
$timer=[Diagnostics.Stopwatch]::StartNew()
$refused=$false
try { & $launcher install-tools -PrivateDir $private -CodexHome $profile | Out-Null } catch { $refused=$_.Exception.Message -match 'output did not close' }
$timer.Stop()
$pipeId=[int][IO.File]::ReadAllText((Join-Path $profile 'pipe-pid'))
$pipeProcess=Get-Process -Id $pipeId -ErrorAction SilentlyContinue
if ($pipeProcess) {
 try { if ($pipeProcess.MainModule.FileName -eq $exe) { $pipeProcess.Kill(); $null=$pipeProcess.WaitForExit(5000) } } finally {$pipeProcess.Dispose()}
}
Assert $refused 'inherited output handle produces an unconfirmed result'
Assert ($timer.Elapsed.TotalSeconds -lt 10) 'output drain is bounded even when descendant holds pipe open'
'PASS: desktop MCP install/remove/restore ownership, idempotence, unrelated edit preservation, and child-only profile.'
