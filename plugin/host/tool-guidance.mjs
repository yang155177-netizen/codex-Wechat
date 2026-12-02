import path from 'node:path'

const bridgePrefix=text=>typeof text==='string'&&(text.startsWith('【本地补丁工具说明】')||text.startsWith('【微信渠道】当前会话通过微信与用户交流，因此：'))
export function visibleUserText(text){
  if(!bridgePrefix(text))return text
  const marker='\n\n用户本次消息：\n',at=text.indexOf(marker)
  return at<0?text:text.slice(at+marker.length)
}
export function visibleChatTitle(nativeTitle,savedTitle){
  if(typeof nativeTitle==='string'&&!nativeTitle.trim())return savedTitle
  return bridgePrefix(nativeTitle)?(savedTitle&&savedTitle!=='新对话'?savedTitle:'微信聊天'):nativeTitle??savedTitle
}

// The Windows apply_patch.bat launcher forwards through cmd.exe and loses
// multiline argv. Use the owned native executable, still through Codex's
// normal command tool and approval policy; never rewrite the user's launcher.
export function windowsPatchGuidance(executable,platform=process.platform){
  if(platform!=='win32'||typeof executable!=='string'||!path.win32.isAbsolute(executable)||!/\.exe$/i.test(executable)||/[\r\n\0]/.test(executable))return ''
  const command="& '"+executable.replaceAll("'","''")+"' --codex-run-as-apply-patch $patch"
  return '【本地补丁工具说明】Windows apply_patch.bat 会截断多行参数。优先使用原生 apply_patch 工具；若只有 shell_command，请将完整补丁保存为 PowerShell 单引号 here-string 变量 $patch，再执行以下原生入口，避免 .bat 转发：\n'+command+'\n不要把补丁传给标准输入，不要用反斜杠转义 PowerShell 引号。此方式仍须遵循当前命令审批与目录权限，不表示已获得写入授权。'
}
