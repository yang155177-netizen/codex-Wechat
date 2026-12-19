// Only recognize a complete request for an existing file addressed to the
// sender. Selection, authorization and delivery are separate operations.
const extensions = {ppt:'ppt', pptx:'ppt', pdf:'pdf', doc:'doc', docx:'doc', xls:'sheet', xlsx:'sheet', md:'text', txt:'text'}
const types = [
  ['ppt', /(?:pptx?|幻灯片|演示文稿)(?:文件)?$/i],
  ['pdf', /pdf(?:文件|文档)?$/i],
  ['doc', /(?:word\s*(?:文档|文件)?|docx?(?:文件)?)$/i],
  ['sheet', /(?:excel\s*(?:表格|文件)?|xlsx?(?:文件)?|电子表格)$/i],
  ['text', /文本文件$/],
]
const delivery = /(?:直接\s*)?(?:作为(?:文件)?附件|以(?:文件)?附件(?:的)?形式)?\s*(?:发送?给我(?:的微信)?|发我|发送?到(?:我的?微信|当前微信会话))$/
const project = /^(?:(?:当前|本|这个)?项目(?:中|里|下|内)?的?)\s*/
const quotes = new Map([['《','》'],['「','」'],['“','”'],['"','"'],["'","'"]])
// Reject instructions disguised as a topic or an unquoted filename.
const action = /生成|做|写|制作|修改|改成|改为|改完|整理|删除|(?:总结|汇总)[成为]|分析|翻译|转换|转成|转为|打包|压缩|合并|导出|另存|保存|新建|编辑|重命名|提取|润色|排版|优化/
const combined = /然后|还是|并且|发送|发给|再发|转发|不要|不必|是否|什么|哪个|怎么|以及|和|与|或|、/
const complex = value => action.test(value) || combined.test(value)

function exactFile(subject) {
  const name = subject.replace(/^文件(?:\s+|(?=[《「“"']))/, '')
  const end = quotes.get(name[0])
  if (end && !name.endsWith(end)) return null
  const exactName = end ? name.slice(1,-1) : name
  if (exactName.length > 255 || !/^[\p{L}\p{N}_][\p{L}\p{N}\p{M} ._+()（）·-]*$/u.test(exactName) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(exactName)) return null
  const ext = /\.(pptx?|pdf|docx?|xlsx?|md|txt)$/i.exec(exactName)
  if (!ext || (!end && (complex(exactName) || /\.(?:pptx?|pdf|docx?|xlsx?|md|txt)\b/i.test(exactName.slice(0,ext.index))))) return null
  return {kind:extensions[ext[1].toLowerCase()],exactName}
}

export function parseFileIntent(text) {
  if (typeof text !== 'string' || text.length > 384 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)) return null
  const raw = text.trim().replace(/[。！!.]$/, '').trimEnd()
    .replace(/[，,]\s*不要发(?:送)?链接或文件内容$/, '').trimEnd()
    .replace(/^(?:(?:请|麻烦)\s*)?(?:帮我\s*)?/, '')
  let subject
  if (/^[把将]/.test(raw) && delivery.test(raw)) subject = raw.slice(1).replace(delivery, '').trim()
  else if (/^发送?给我/.test(raw)) subject = raw.replace(/^发送?给我/, '').trim()
  else return null

  subject = subject.replace(project, '')
  const latest = /^(?:最新(?:版本|版)?|最近更新)的?\s*/.exec(subject)
  if (!latest) return exactFile(subject)
  const target = subject.slice(latest[0].length)
  for (const [kind, suffix] of types) {
    const match = suffix.exec(target)
    if (!match) continue
    const keyword = target.slice(0,match.index).trim()
    if (!keyword) return {kind}
    if (!/^[\p{L}\p{N}_ -]{1,20}$/u.test(keyword) || complex(keyword) ||
        /ppt|word|excel|pdf|xlsx?|docx?|幻灯片|文本文件/i.test(keyword)) return null
    return {kind,keyword}
  }
  return null
}
