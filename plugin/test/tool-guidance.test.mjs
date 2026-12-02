import test from 'node:test'
import assert from 'node:assert/strict'
import {windowsPatchGuidance,visibleUserText,visibleChatTitle} from '../host/tool-guidance.mjs'

test('Windows multiline patch guidance uses the owned exe with literal PowerShell quoting',()=>{
  const hint=windowsPatchGuidance("C:\\Demo's Folder\\codex.exe",'win32')
  assert.ok(hint.includes("& 'C:\\Demo''s Folder\\codex.exe' --codex-run-as-apply-patch $patch"))
  assert.match(hint,/不表示已获得写入授权/)
  assert.match(hint,/优先使用原生 apply_patch 工具/)
})
test('relative launchers, shell wrappers, multiline paths and other platforms get no native command hint',()=>{
  for(const invalid of ['codex','C:\\bin\\codex.cmd','C:\\bin\\codex.bat','C:\\x\nfoo.exe','C:\\x\0foo.exe'])assert.equal(windowsPatchGuidance(invalid,'win32'),'')
  assert.equal(windowsPatchGuidance('/usr/bin/codex','linux'),'')
})
test('visible history hides only the known host preamble, retaining the whole user body',()=>{
  const body='请解释这个文件。\n\n用户本次消息：\n这行也是正文。'
  const prompt='【微信渠道】当前会话通过微信与用户交流，因此：\n私有渠道说明\n\n用户本次消息：\n'+body
  assert.equal(visibleUserText(prompt),body)
  assert.equal(visibleUserText(windowsPatchGuidance('C:\\Codex\\codex.exe','win32')+'\n\n用户本次消息：\n'+body),body)
  assert.equal(visibleUserText('引用：'+prompt),'引用：'+prompt)
  assert.equal(visibleUserText('普通文字\n\n用户本次消息：\n正文'),'普通文字\n\n用户本次消息：\n正文')
  assert.equal(visibleChatTitle(prompt,'真实标题'),'真实标题')
  assert.equal(visibleChatTitle('桌面重命名','旧标题'),'桌面重命名')
})
