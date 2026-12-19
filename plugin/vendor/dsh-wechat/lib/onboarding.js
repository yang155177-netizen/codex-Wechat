/**
 * Onboarding copy: the welcome message pushed on first contact and the `/help`
 * text. One source, so the greeting and the command reference never drift.
 *
 * @module dsh-wechat/onboarding
 */

/** Grouped command reference, shared by `/help` and the welcome message. */
export const COMMAND_GROUPS = [
  {
    title: '会话',
    items: [
      ['/new', '结束当前会话，下一条消息开新会话'],
      ['/session', '说「有哪些聊天」查看，或「继续聊天 序号」续聊；「开始新对话」开启新的'],
      ['/permission', '查看或切换本对话的权限模式（只读 / 工作区可写 / 完全权限需二次确认）'],
      ['/listen', '说「把后续结果发给我」跟随本组件网页与微信共享聊天；「停止跟随」关闭'],
      ['/stop', '停止正在跑的一轮'],
      ['/status', '连接、会话、工作区、模型、队列与统计'],
      ['/errors', '最近记录的错误（保留 30 天，也可在设置页打开错误日志页面）'],
      ['/whoami', '查看你的微信与 Codex 聊天标识'],
    ],
  },
  {
    title: '设置（对当前微信会话生效）',
    items: [
      ['/workspace', '说「有哪些项目」查看，再说「切换到 名称」选择'],
      ['/model', '列出可用模型；`/model 3` 或 `/model provider/model` 切换'],
      ['/reasoning', '列出思考深度；`/reasoning 2` 或 `/reasoning high` 切换'],
      ['/settings', '查看当前会话的工作区 / 模型 / 思考深度'],
    ],
  },
  {
    title: '连接',
    items: [
      ['/ping', '连通性检查'],
      ['/login', '重新扫码绑定的方法'],
      ['/logout', '清除本机机器人凭据'],
      ['/help', '显示这份说明'],
    ],
  },
]

/**
 * @param {object} config - normalized plugin configuration.
 * @returns {string} the full `/help` text.
 */
export function helpText(config) {
  const lines = ['可用指令：']
  for (const group of COMMAND_GROUPS) {
    lines.push('', `【${group.title}】`)
    for (const [command, description] of group.items) lines.push(`${command} — ${description}`)
  }
  lines.push('', '中文别名同样可用：/帮助 /新会话 /停止 /状态 /工作区 /模型 /思考 /设置 /会话。')
  lines.push('选好项目后直接说需求，Codex 会在当前项目中处理。')
  lines.push('可以发送图片或文件，并说明要处理什么；需要结果文件时直接说「把文件发给我」。')
  lines.push('', `进度模式 ${config.progress}，单条最长 ${config.chunkChars} 字。`)
  return lines.join('\n')
}

/**
 * @param {object} options - welcome options.
 * @param {object} options.config - normalized plugin configuration.
 * @param {{ workspace?: string|null, model?: string|null, reasoning?: string|null }} [options.current]
 *   what this conversation is currently configured to use.
 * @param {boolean} [options.isOwner] - whether the recipient owns the bot.
 * @returns {string} the welcome message sent on first contact.
 */
export function welcomeText({ config, current = {}, isOwner = true }) {
  const lines = [
    '✅ 微信机器人已就绪，这是 Codex 的微信入口。',
    '',
    '先选项目，再直接说需求，例如「分析这个项目的结构」。',
    '',
    '常用说法：',
    '· 有哪些项目 → 切换到 名称，也可说「切换到4，有哪些聊天」',
    '· 有哪些聊天 → 继续聊天 序号或标题',
    '· 开始新对话 → 下一条消息开启新聊天',
    '· 进度怎么样 → 看简报，详细状态 → 看完整信息',
    '· 停止任务 → 请求停止',
    '· 查看权限 → 只读、项目写入或完全访问',
    '· 把最新的汇报PPT发给我 → 核对文件后，按提示回复“确认发送”和六位码',
    '· 有哪些模型 / 当前设置 → 查看模型与设置',
    '',
    '单发图片或文件会先暂存。10 分钟内发需求一起处理，或回复「清空附件」。需要结果时说「把文件发给我」。',
    '审批先核对完整预览，可发「查看完整参数」。请单独回复「允许」「拒绝」或「取消」。「好」「ok」不会批准操作。',
  ]

  const described = [
    current.workspace ? `项目 ${current.workspace}` : null,
    current.model ? `模型 ${current.model}` : null,
    current.reasoning ? `思考深度 ${current.reasoning}` : null,
  ].filter(Boolean)
  if (described.length > 0) lines.push('', `当前：${described.join(' · ')}`)
  if (!isOwner) {
    lines.push('', '提示：当前账号不在白名单里，只有机器人所有者与已授权用户可以使用。')
  }
  lines.push('', '更多用法：/help（原有斜杠命令仍可用）')
  void config
  return lines.join('\n')
}

/**
 * Render a numbered choice list, marking the current entry.
 * @param {Array<{ label: string, detail?: string }>} entries - choices.
 * @param {string|null} [current] - label currently in effect.
 * @param {number} [limit] - maximum entries rendered.
 * @returns {string} the rendered list.
 */
export function renderChoices(entries, current = null, limit = 25) {
  const shown = entries.slice(0, limit)
  const lines = shown.map((entry, index) => {
    const mark = current !== null && entry.label === current ? ' ←当前' : ''
    const detail = entry.detail ? `（${entry.detail}）` : ''
    return `${index + 1}. ${entry.label}${detail}${mark}`
  })
  if (entries.length > shown.length) lines.push(`…另有 ${entries.length - shown.length} 项未列出`)
  return lines.join('\n')
}
