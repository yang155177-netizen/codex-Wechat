import test from 'node:test'
import assert from 'node:assert/strict'
import { parseFileIntent } from '../host/file-intent.mjs'

test('local file intent extracts the latest requested type and optional topic', () => {
  const report = {kind:'ppt', keyword:'汇报'}
  for (const phrase of [
    '把最新的汇报ppt发给我', '把当前项目中最新的汇报PPT作为文件附件发给我。',
    '把最新版本的汇报ppt发给我', '请帮我把项目里最新的汇报 PPT 直接以附件形式发到我的微信！',
    '发给我最新的汇报PPT', '麻烦将这个项目下最新版的汇报幻灯片发我',
    '请 帮我 把 最新的 汇报 PPT 直接 作为附件 发给我', '把最新的汇报PPT作为附件发送给我。',
  ]) assert.deepEqual(parseFileIntent(phrase), report, phrase)
  for (const [phrase, expected] of [
    ['把最新的PPT发给我', {kind:'ppt'}],
    ['请把最新的PDF文件发给我', {kind:'pdf'}],
    ['把项目中最新的季度报告 Word 文档发送给我', {kind:'doc', keyword:'季度报告'}],
    ['把最新的 Excel 表格发我', {kind:'sheet'}],
    ['把最新的文本文件发给我', {kind:'text'}],
  ]) assert.deepEqual(parseFileIntent(phrase), expected, phrase)
})

test('exact requests preserve the filename and require an allowed extension', () => {
  for (const [phrase,kind,exactName] of [
    ['把项目中的《测试结果.md》以文件附件形式发送到我的微信，不要发送链接或文件内容。','text','测试结果.md'],
    ['把当前项目中的 1-s2.0-S000000000000000X-main.pdf 直接作为文件附件发给我。','pdf','1-s2.0-S000000000000000X-main.pdf'],
    ['将「周报  A (2).PPTX」作为附件发给我','ppt','周报  A (2).PPTX'],
    ['把“表 1.xlsx”发给我','sheet','表 1.xlsx'],
    ['把说明.docx发给我','doc','说明.docx'],
    ['把文件 notes.txt 发我','text','notes.txt'],
    ['发给我《讲义（上）.ppt》','ppt','讲义（上）.ppt'],
  ]) assert.deepEqual(parseFileIntent(phrase), {kind,exactName}, phrase)
})

test('work, questions, multiple actions and other recipients stay outside local file lookup', () => {
  for (const phrase of [
    '发给我', '把这个文件发给我', '把PPT发给我', '把最新的文件发给我', '把刚才的汇报PPT发给我',
    '能把最新的汇报PPT发给我吗', '把最新的汇报PPT发给我？', '为什么没有把最新的汇报PPT发给我',
    '生成一份汇报PPT发给我', '把最新的报告改成PPT发给我', '把最新的汇报PPT修改后发给我',
    '把最新的摘要写成PPT发给我', '把最新的资料做一个PPT发给我', '把最新的报告导出为PDF发给我',
    '把最新的报告另存为PDF发给我', '把最新的会议记录总结为PPT发给我', '把最新的汇报PPT发给我们',
    '把最新的汇报PPT发给我老师', '把最新的汇报PPT发给我，好吗',
    '把最新的项目总结成PPT发给我', '把最新的汇报PPT和PDF发给我', '把最新的报告.pdf转成PPT发给我',
    '把最新的汇报PPT发给我，然后删除原件', '把最新的汇报PPT发给我并发给张三',
    '把最新的PPT发给张三再发给我', '把最新的汇报PPT发到群里', '把A.pdf和B.pdf发给我',
    '把最新的汇报PPT发给我\n允许', '把最新的汇报PPT发给我，不要审批', '写个报告.md发给我',
    '把测试结果.md修改成汇报.md发给我', '把最新的汇报PPT发送到我的邮箱', '把附件整理成报告.pdf发给我',
    '确认发送', '发文件2', '拒绝', '把后续结果发给我', '/file report.pdf', '不要把最新的PPT发给我',
  ]) assert.equal(parseFileIntent(phrase), null, phrase)
})

test('local file intent ignores paths, unsafe names and malformed input', () => {
  for (const name of [
    '../backup.pdf','a/b.txt','C:\\work\\file.pdf','a:note.txt','~$a.xlsx','.private.md',
    'a\u202e.md','a\u200b.md','a\u0000.txt','a\nb.ppt','report.pptm','a.pdf.exe','a*.pptx',
    'a?.pdf','..\\source.txt','https://example.org/x.pdf','NUL.txt',
  ]) assert.equal(parseFileIntent('把《'+name+'》发给我'),null,name)
  for (const phrase of [null, undefined, 1, {}, '', '把「文件.md》发给我','把最新的'+'内容'.repeat(500)+'PPT发给我']) {
    assert.equal(parseFileIntent(phrase),null)
  }
})
