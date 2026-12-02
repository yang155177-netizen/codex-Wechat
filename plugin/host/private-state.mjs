import { mkdirSync, lstatSync, realpathSync, readdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

/** Restrict only this component's private directory, before any credentials exist. */
export function protectStateDirectory(directory){
  mkdirSync(directory,{recursive:true,mode:0o700})
  const resolved=path.resolve(directory),actual=realpathSync(resolved)
  const equal=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b
  if(lstatSync(resolved).isSymbolicLink()||!equal(resolved,actual))throw Error('私有数据目录不能是链接或重定向目录')
  if(path.parse(resolved).root===resolved)throw Error('不能把磁盘根目录设为私有数据目录')
  const marker=path.join(resolved,'.codex-wechat-state')
  if(existsSync(marker)){
    if(lstatSync(marker).isSymbolicLink()||readFileSync(marker,'utf8')!=='codex-wechat-private-v1')throw Error('私有目录标记无效')
  }else if(readdirSync(resolved).length)throw Error('请选择新的专用数据目录，不能更改已有项目或个人目录的权限')
  if(process.platform!=='win32'){writeFileSync(marker,'codex-wechat-private-v1',{mode:0o600});return}
  const script=`$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
$target=[Console]::In.ReadToEnd()
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true,$false)
$inherit=[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
foreach($principal in @($sid,(New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')))) {
  $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($principal,'FullControl',$inherit,'None','Allow')
  $acl.AddAccessRule($rule)
}
[System.IO.Directory]::SetAccessControl($target,$acl)
`
  try{execFileSync(path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
    {input:resolved,encoding:'utf8',windowsHide:true,stdio:['pipe','pipe','pipe'],timeout:15000})}catch{throw Error('无法设置私有数据目录权限，未启动微信服务')}
  writeFileSync(marker,'codex-wechat-private-v1',{mode:0o600})
}
