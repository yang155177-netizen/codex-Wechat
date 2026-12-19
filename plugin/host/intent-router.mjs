// Keep natural management local. Never rewrite a work prompt or authorize an action.
const digits = '零一二三四五六七八九'
function decimal(value) {
  const n = value.replace(/[０-９]/g, c => String(c.charCodeAt(0) - 0xff10)).replaceAll('两', '二')
  if (/^\d+$/.test(n)) return Number(n)
  if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$|^[零一二三四五六七八九]$/.test(n)) return null
  const [tens, units] = n.split('十')
  return units === undefined ? digits.indexOf(tens) : (tens ? digits.indexOf(tens) : 1) * 10 + digits.indexOf(units)
}

export function ordinal(label) {
  return decimal(label.replace(/^(?:项目|聊天|对话)\s*/, '').replace(/^第\s*/, '')
    .replace(/\s*(?:个|条)?(?:项目|聊天|对话)?$/, '').trim())
}

const listChats = /^(?:看看|查看|列出|显示)?(?:当前项目(?:下|里)?的?)?(?:有哪些(?:聊天|对话|会话)|(?:聊天|对话|会话)(?:列表|有哪些))$/
const splitActions = /[，,。！？!?；;\r\n]|(?:然后|并且|同时|并|再|顺便)(?:执行|运行|删除|修改|切换|打开|启动|停止|写入)/
const clarify = { kind: 'clarify' }

// Tolerate common typing slips only for short, read-only status questions.
// Never normalize project names, work prompts, permissions or approval replies.
function isProgressQuestion(text) {
  if (text.length > 32) return false
  const compact = text.replace(/[ \t　]/g, '').replace(/([进度展怎么样咋如何了呢])\1+/gu, '$1')
  const subject = compact.replace(/^(?:查看|看看|看一下|看下|查询|查一下|查下)?(?:(?:现在|目前|当前)的?)?(?:任务的?)?/, '')
  return /^(?:进度|进展|状态)(?:怎[么麽]?样|咋样|如何|到哪(?:一步|里|儿)?)?了?[呢啊呀]?$/.test(subject)
}

function select(kind, raw, slash = false) {
  const label = raw.trim()
  if (!label || (!slash && splitActions.test(label))) return clarify
  return { kind, label }
}

export function routeIntent(input, parsed) {
  const raw = input.trim()
  if (raw.startsWith('/')) {
    const args = parsed?.args ?? ''
    switch (parsed?.name) {
      case 'workspace':
        if (!args) return { kind: 'projects' }
        if (/^add(?:\s|$)/i.test(args)) return {kind:'register', args}
        return select('project', args, true)
      case 'session':
        if (!args) return { kind: 'chats' }
        if (/^(sources|来源)$/i.test(args)) return null
        return /^new$/i.test(args) ? {kind:'new'} : select('chat', args, true)
      case 'new': case 'status': case 'stop':
        return args ? clarify : {kind:parsed.name}
      default: return null
    }
  }

  // Strip only conversational wrappers on control candidates. Literal titles stay intact.
  const s = raw.replace(/^(?:请|麻烦)?(?:帮我|给我)?\s*/, '').replace(/[。！!？?]+$/, '').trim()
  if (/^(?:有哪些项目|项目有哪些|项目列表|列出项目|查看项目|看看有哪些项目)$/.test(s)) return {kind:'projects'}
  if (listChats.test(s)) return {kind:'chats'}
  if (/^(?:详细状态|查看详细状态|状态详情)$/.test(s)) return {kind:'status', details:true}
  if (isProgressQuestion(s) || /^(?:当前项目|现在是哪个项目|当前聊天)$/.test(s)) return {kind:'status'}
  const separator = s.search(splitActions)
  if (separator > 0 && isProgressQuestion(s.slice(0, separator))) return {kind:'status', extra:true}
  if (/^(?:停止任务|停止当前任务|停止桌面任务|停止网页任务)$/.test(s)) return {kind:'stop', source:s.slice(2,-2)}
  if (/^(?:开始新对话|新建聊天|新开一个(?:聊天|对话))$/.test(s)) return {kind:'new'}
  if (parsed?.name === 'workspace' && raw.startsWith('添加项目')) return {kind:'register', args:parsed.args}
  // Resolve an explicit noun before the default "切换到 N" project shortcut.
  const typed = /^(?:切换到|切到|选择|选|继续)\s*(.+)$/.exec(s)
  if (typed) {
    const [label, ...tail] = typed[1].split(/[，,；;]/)
    if (ordinal(label) !== null) {
      const chat = /^(?:聊天|对话)|(?:聊天|对话)$/.test(label)
      const project = /^项目|项目$/.test(label)
      if (chat && project) return clarify
      if (chat || (!project && /^(?:继续|选)/.test(s))) {
        return tail.length ? clarify : select('chat', label)
      }
      if (project && !tail.length) return select('project', label)
      if (!/^(?:切换到|切到)/.test(s)) return clarify
    }
  }
  const change = /^(?:切换到|切到|切换项目|配置项目|选择项目|进入项目)\s*[，,]?\s*([\s\S]*)$/.exec(s)
  if (change) {
    const parts = change[1].split(/[，,]/)
    const adjacent = /^(.+?)(?:然后|再|并)?((?:看看|查看|列出|显示)?有哪些(?:聊天|对话|会话))$/.exec(change[1])
    if (parts.length === 1 && adjacent && ordinal(adjacent[1]) !== null) {
      return { kind:'project', label:adjacent[1].trim(), showChats:true }
    }
    if (parts.length > 2 || (parts.length === 2 && !listChats.test(parts[1].trim()))) return clarify
    const choice = select('project', parts[0])
    return { ...choice, showChats:parts.length === 2 }
  }
  const chat = /^(?:继续聊天|继续对话|选择聊天|切换聊天|接着聊)\s*([\s\S]*)$/.exec(s)
  if (chat) return select('chat', chat[1])
  if (/^(?:切换|添加项目|有哪些项目|有哪些聊天|停止任务|开始新对话)(?:$|[，,。；;！!？?\s])/.test(s)) return clarify
  return null
}
