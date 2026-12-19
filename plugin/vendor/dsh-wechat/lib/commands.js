/**
 * Slash commands handled inside the chat, before a message ever reaches the agent.
 *
 * @module dsh-wechat/commands
 */

import { renderChoices } from './onboarding.js'
import { explainFailure, renderTable } from './render.js'
import { botOfConversation } from './store.js'

/** Command aliases (Chinese and English) mapped to canonical names. */
const ALIASES = new Map(
  Object.entries({
    help: 'help',
    '?': 'help',
    帮助: 'help',
    菜单: 'help',
    new: 'new',
    reset: 'new',
    新会话: 'new',
    重开: 'new',
    stop: 'stop',
    停止: 'stop',
    中断: 'stop',
    status: 'status',
    状态: 'status',
    errors: 'errors',
    错误: 'errors',
    错误日志: 'errors',
    logs: 'errors',
    whoami: 'whoami',
    id: 'whoami',
    我是谁: 'whoami',
    workspace: 'workspace',
    ws: 'workspace',
    工作区: 'workspace',
    model: 'model',
    模型: 'model',
    reasoning: 'reasoning',
    effort: 'reasoning',
    think: 'reasoning',
    思考: 'reasoning',
    思考深度: 'reasoning',
    settings: 'settings',
    设置: 'settings',
    session: 'session',
    sessions: 'session',
    permission: 'permission',
    permissions: 'permission',
    listen: 'listen',
    follow: 'listen',
    接收: 'listen',
    订阅: 'listen',
    mute: 'mute',
    unfollow: 'mute',
    停止接收: 'mute',
    免打扰: 'mute',
    perm: 'permission',
    权限: 'permission',
    会话: 'session',
    对话: 'session',
    menu: 'help',
    login: 'login',
    登录: 'login',
    logout: 'logout',
    退出登录: 'logout',
    ping: 'ping',
  }),
)

// Exact local management phrases. Ordinary messages still enter the agent turn;
// no model classification is used to grant management or approval authority.
const NATURAL_COMMANDS = new Map(Object.entries({
  有哪些项目: 'workspace', 有哪些聊天: 'session', 进度怎么样: 'status',
  停止任务: 'stop', 开始新对话: 'new', 把后续结果发给我: 'listen',
  停止跟随: 'mute', 有哪些模型: 'model', 当前设置: 'settings',
}))
const NATURAL_ARGUMENTS = [
  [/^添加项目[ \t]+([^\r\n，,。！？!?；;]+)$/, 'workspace', 'add '],
  [/^配置项目(?:[ \t]+|[ \t]*[，,][ \t]*)([^\r\n，,。！？!?；;]+)$/, 'workspace'],
  [/^切换到[ \t]+([^\r\n，,。！？!?；;]+)$/, 'workspace'],
  [/^继续聊天[ \t]+([^\r\n，,。！？!?；;]+)$/, 'session'],
  [/^切换模型[ \t]+([A-Za-z0-9_.:/-]+)$/, 'model'],
  [/^思考深度[ \t]+([A-Za-z0-9_-]+)$/, 'reasoning'],
  // One preset token only: full access confirmation remains the explicit slash
  // command, with the upstream owner and exact-confirm checks unchanged.
  [/^权限模式[ \t]+([A-Za-z0-9_-]+)$/, 'permission'],
]

const componentNote = value => typeof value === 'string' ? value.replaceAll('DSH', '本组件').replaceAll('工作区', '项目') : value

/**
 * Parse one chat message as a command.
 * @param {string} text - raw message text.
 * @returns {{ name: string, args: string, raw: string } | null} the command, or null.
 */
export function parseCommand(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('/')) {
    const name = NATURAL_COMMANDS.get(trimmed)
    if (name) return { name, args: '', raw: trimmed }
    for (const [pattern, command, prefix = ''] of NATURAL_ARGUMENTS) {
      const matched = pattern.exec(trimmed)
      if (matched) {
        const args = matched[1].trim()
        if (!args || /(?:然后|并且|同时|并|再)(?:执行|运行|删除|修改|切换|打开|启动|停止)/.test(args)) return null
        return { name: command, args: prefix + args, raw: trimmed }
      }
    }
    return null
  }
  const match = /^\/([^\s]+)\s*([\s\S]*)$/.exec(trimmed)
  if (!match) return null
  const name = ALIASES.get(match[1].toLowerCase())
  if (!name) return { name: 'unknown', args: match[2].trim(), raw: match[1] }
  return { name, args: match[2].trim(), raw: match[1] }
}

/**
 * The command table. Each handler receives the bridge-facing context and returns
 * the reply text (or an empty string to stay silent).
 * @param {object} bridge - the running {@link import('./bridge.js').WechatBridge}.
 * @returns {Record<string, (args: string, context: object) => Promise<string>|string>}
 */
/**
 * One line that answers "which build is actually running".
 * @param {{ version?: string|null, startedAt?: string|null, installedVersion?: string|null }} info - status facts.
 * @returns {string} the human-readable version line.
 */
/**
 * Render an ISO timestamp as "N 分钟前" so a stale error is not read as a fresh one.
 * @param {string|undefined} iso - when the error was recorded.
 * @returns {string} a short relative description.
 */
function relativeTime(iso) {
  const at = Date.parse(String(iso ?? ''))
  if (!Number.isFinite(at)) return '时间未知'
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return `${seconds} 秒前`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

/**
 * One-cell version summary: the running build, plus a marker when the disk differs.
 * @param {{ version?: string|null, installedVersion?: string|null }} info - status facts.
 * @returns {string} a short label such as `0.1.49（运行 = 已装）`.
 */
export function describeVersionShort(info) {
  const running = info?.version ?? null
  const installed = info?.installedVersion ?? null
  if (!running) return installed ? `${installed}（未确认，需重启）` : '未知'
  if (installed && installed !== running) return `${running}（已装 ${installed}，待重启）`
  return `${running}（运行 = 已装）`
}

/**
 * Render the last recorded failure with its age, whether it predates this run, and a hint.
 *
 * An error from a previous process lifetime is labelled as such: otherwise a stale
 * "CDN upload timed out" reads like something that is happening right now.
 * @param {{ stats?: object, startedAt?: string|null }} info - status facts.
 * @returns {string|null} the line to print below the table, or null when there is no error.
 */
export function describeLastError(info) {
  const error = info?.stats?.lastError
  if (!error?.message) return null
  const stale = error.at && info?.startedAt ? Date.parse(error.at) < Date.parse(info.startedAt) : false
  // Older entries may already carry a hint; do not print a second (often contradictory) one.
  const kind = /按图片/.test(error.message) ? 'image' : /按文件/.test(error.message) ? 'file' : undefined
  const hint = /💡/.test(error.message) ? '' : explainFailure(error.message, kind)
  return [
    `⚠️ 最近错误（${relativeTime(error.at)}${stale ? '，**上次运行**' : ''}）：${error.message}`,
    hint ? `💡 ${hint}` : null,
  ]
    .filter(Boolean)
    .join('\n')
}

export function describeVersion(info) {
  const running = info?.version ?? null
  const installed = info?.installedVersion ?? null
  if (!running) {
    return installed
      ? `${installed}（磁盘已装，但本进程没有启动记录：重启后即可确认）`
      : '未知（本进程启动时代码还没有启动记录）'
  }
  const when = info?.startedAt ? `，启动于 ${new Date(info.startedAt).toLocaleString('zh-CN')}` : ''
  if (installed && installed !== running) {
    return `${running}（磁盘已装 ${installed}，重启 DSH 后生效）`
  }
  return `${running}${when}`
}

export function createCommands(bridge) {
  return {
    help: () => [
      '直接说需求，Codex 会在当前项目中处理。常用操作：',
      '',
      '有哪些项目 → 查看可用项目（/workspace）',
      '切换到 名称 → 选择项目。看过列表后可说「切换到4，有哪些聊天」',
      '添加项目 "完整目录" → 登记已有文件夹；共享模式会通过桌面打开项目',
      '有哪些聊天 → 查看当前项目的聊天（/session）',
      '继续聊天 序号或标题 → 接着已有聊天处理，也可说「继续第二个」',
      '开始新对话 → 下一条需求开启新聊天（/new）',
      '进度怎么样 → 查看当前状态（/status），详细状态 → 查看完整标题和权限',
      '停止任务 → 请求停止当前工作（/stop）',
      '把后续结果发给我 → 跟随本组件网页与微信共享聊天的后续结果（/listen）',
      '停止跟随 → 关闭后续结果推送（/mute）',
      '有哪些模型 / 切换模型 编号或名称（/model）',
      '思考深度 high → 调整思考深度；查看可选档位用 /reasoning',
      '当前设置 → 查看项目、模型和权限（/settings）',
      '查看权限 → 选择“切换到只读”“切换到项目写入”或“切换到完全访问”（/permission）',
      '上传附件后 10 分钟内发需求，最多 10 个。清空附件 → 取消暂存',
      '操作审批可发「查看完整参数」，核对后单独回复「允许」「拒绝」或「取消」。',
      '完全访问关闭命令审批。仅所有者可在警告后 60 秒内回复「确认开启完全访问」。',
      '其他：/errors 查看错误；/whoami 查看标识；/ping 检查连接；/login 绑定说明；/logout 解除绑定；/help 帮助。',
    ].join('\n'),

    settings: (_args, context) => bridge.describeSettings(context.conversationKey),

    async listen(_args, context) {
      const { following, sessionId } = await bridge.setFollow(context.conversationKey, true)
      return [
        `✅ 已开始接收这个会话的后续消息（会话 …${(sessionId ?? '').slice(-8)}）。`,
        bridge.ctx?.get?.('backendCapabilities')?.settingsManagedByDesktop
          ? '包括已连接桌面端在同一聊天中发起的工作；审批和提问也可在微信回答。'
          : '包括本组件网页在同一聊天中发起的工作；其他桌面客户端的实时状态不在此共享范围。',
        '只推最终回答与失败信息；说「停止跟随」即可关闭。',
      ].join('\n')
    },

    async mute(_args, context) {
      const was = bridge.isFollowing(context.conversationKey)
      await bridge.setFollow(context.conversationKey, false)
      return was
        ? '🔇 已停止接收后续消息：只有你从微信发起的回合才会回复到这里。'
        : '本来就是关闭状态：只有你从微信发起的回合才会回复到这里。'
    },

    async permission(args, context) {
      const trimmed = String(args ?? '').trim().toLowerCase()
      const { current, presets, note, sessionId } = await bridge.describePermission(context.conversationKey)
      const list = (presets ?? []).map(
        (preset) => `${preset.name === current ? '→' : ' '} ${preset.name}${preset.description ? ` — ${preset.description}` : ''}`,
      )

      if (trimmed.length === 0) {
        return [
          `本对话的权限模式：${current ?? '未知'}${sessionId ? `（会话 ${sessionId.slice(-8)}）` : ''}`,
          note,
          '',
          '可选（回复 /permission <名称> 切换）：',
          ...(list.length > 0 ? list : ['（这个 profile 没有权限预设）']),
          '',
          'read-only 为只读，workspace-write 可写工作区，danger-full-access 不限制文件且关闭审批。',
          '共享模式沿用桌面实际设置，独立模式新聊天通常为只读。',
        ]
          .filter(Boolean)
          .join('\n')
      }

      // Widening to full access removes the last guardrail, so it takes the name plus
      // an explicit word: a stray message cannot do it.
      const wantsFullAccess = trimmed.startsWith('danger-full-access')
      if (wantsFullAccess) {
        if (!context.isOwner) return '只有所有者可以切换到完全权限模式。'
        if (trimmed !== 'danger-full-access confirm') {
          return [
            '⚠️ danger-full-access ＝ Agent 可以读写**任何**文件，并且**不再向你请求审批**。',
            '确认请回复：/permission danger-full-access confirm',
          ].join('\n')
        }
      } else if (!context.isOwner) {
        return '只有所有者可以切换权限模式。'
      }

      const applied = await bridge.setPermission(context.conversationKey, trimmed.replace(/\s+confirm$/, ''))
      return [
        `已切换本对话的权限模式：${applied.current ?? trimmed}`,
        bridge.ctx?.get?.('sharedSettings') ? '微信发起的下一回合使用该设置；桌面发送可能采用桌面所选权限。' : applied.changed ? '（记录在该会话里，重启后依然有效）' : '（本来就是该模式，没有变化）',
      ].join('\n')
    },

    async session(args, context) {
      const trimmed = String(args ?? '').trim()
      if (/^new$/i.test(trimmed)) {
        await bridge.store?.setPendingSwitch?.(context.conversationKey, null)
        const previous = await bridge.resetConversation(context.conversationKey)
        return previous
          ? `已结束当前对话（${previous}），下一条消息开启新对话。`
          : '当前没有进行中的对话，下一条消息会开启新对话。'
      }

      const { entries, workspace, note, diagnostics } = await bridge.listSessions(context.conversationKey)

      if (/^sources$/i.test(trimmed) || /^来源$/i.test(trimmed)) {
        return [
          `来源诊断（工作区 ${workspace}）`,
          `· 实时会话：${diagnostics?.live ?? 0}`,
          `· 会话索引：${diagnostics?.indexed ?? 0}`,
          `· 工作区登记：${diagnostics?.registered ?? 0}`,
          `· 列出去重后：${entries.length}`,
          `· 拿到标题：${diagnostics?.titles ?? 0}`,
          `· 标题批量折叠：${diagnostics?.titleBatch ?? '未知'}`,
          `· 标题单条回退：${diagnostics?.titleSingles ?? '未触发'}`,
          note ? `· 提示：${note}` : null,
        ]
          .filter(Boolean)
          .join('\n')
      }

      if (!trimmed) {
        if (entries.length === 0) {
          return [`${workspace} 下还没有对话记录。`, note, '发送任意消息即可开始一个对话。']
            .filter(Boolean)
            .join('\n')
        }
        const list = entries
          .map((entry, index) => {
            // Never show a bare id: fall back to a Chinese label with the time.
            const when = entry.createdAt ? new Date(entry.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : null
            const label = entry.title ?? `未命名对话 · ${entry.id.slice(-8)}`
            const marks = [entry.current ? '←当前' : null, entry.live ? '（运行中）' : null].filter(Boolean)
            const suffix = marks.length > 0 ? ` ${marks.join(' ')}` : ''
            return `${index + 1}. ${label}${when ? ` · ${when}` : ''}${suffix}`
          })
          .join('\n')
        const pendingSwitch = bridge.store?.pendingSwitchFor?.(context.conversationKey)
        return [
          `当前项目的聊天（${workspace}）：`,
          list,
          note ? `（${componentNote(note)}）` : null,
          pendingSwitch
            ? `⏳ 已切换到「${pendingSwitch.title ?? pendingSwitch.sessionId.slice(-8)}」，等你回复 0-10 决定回执几段到微信。`
            : null,
          '',
          '回复「继续聊天 序号」或「继续聊天 标题」；重名时请用序号。',
          '说「开始新对话」开启新的聊天。兼容命令：/session 序号。',
          '原客户端正在运行的聊天需先停止或等它完成，再继续。',
        ]
          .filter(Boolean)
          .join('\n')
      }

      const bound = await bridge.bindSession(context.conversationKey, trimmed)
      const name = bound.title ?? `未命名对话 · ${bound.sessionId.slice(-8)}`
      const previousName = bound.previous
        ? (bound.previousTitle ?? `未命名对话 · ${bound.previous.slice(-8)}`)
        : null
      return [
        `已切换到对话：${name}`,
        previousName ? `上一个聊天（${previousName}）已解除微信绑定，原内容仍保留。` : null,
        '',
        `要把「${name}」最近的内容回执到微信吗？回复段数 0-10（一段 = 一问一答）。`,
        '不回复数字就直接发消息 ＝ 不发回执，直接接着这个对话聊（它的历史一直都在）。',
      ]
        .filter((line) => line !== null)
        .join('\n')
    },

    ping: () => `pong（${new Date().toLocaleString('zh-CN')}）`,


    async new(_args, context) {
      const previous = await bridge.resetConversation(context.conversationKey)
      return previous
        ? `已结束上一个会话（${previous}）。下次消息会开启新会话。`
        : '当前没有进行中的会话，下次消息会开启新会话。'
    },

    async stop(_args, context) {
      const { stopped, dropped } = await bridge.stopConversation(context.conversationKey)
      if (!stopped) return '当前没有正在运行的回合。'
      return dropped > 0
        ? `已请求停止当前回合；同时丢弃了排队中的 ${dropped} 条消息。`
        : '已请求停止当前回合。'
    },

    async errors(_args, context) {
      // The log can contain transport detail about the account; owners only.
      if (!context.isOwner) return '只有机器人所有者可以查看错误日志。'
      const entries = bridge.store.errorsFor({ limit: 10 })
      if (entries.length === 0) return '最近没有记录到错误。'
      const days = bridge.config.errorLogDays ?? 30
      const when = (iso) => {
        const at = new Date(iso)
        if (Number.isNaN(at.getTime())) return String(iso)
        const pad = (n) => String(n).padStart(2, '0')
        return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
      }
      return renderTable(
        entries.map((entry) => [when(entry.at), (entry.count ?? 1) > 1 ? `${entry.message}（×${entry.count}）` : entry.message]),
        { title: `🧾 错误日志（保留 ${days} 天，最近 ${entries.length} 条）` },
      )
    },

    async status(_args, context) {
      const info = await bridge.describeConversation(context.conversationKey)
      // Read the on-disk version now, not the one captured at boot.
      if (typeof bridge.refreshInstalledVersion === 'function') {
        info.installedVersion = (await bridge.refreshInstalledVersion()) ?? info.installedVersion
      }
      const table = renderTable(
        [
          [
            'Bot',
            (() => {
              const bots = bridge.store?.botIds ?? []
              if (bots.length === 0) return '未绑定'
              const online = bots.filter((id) => bridge.store.isConnected(id) || (id === info.botId && info.connected))
              const name = info.botId ? (bridge.store?.labelFor?.(info.botId) ?? info.botId) : null
              const current = info.botId ? `本会话 ${name}` : null
              return [`共 ${bots.length} 只（在线 ${online.length}）`, current].filter(Boolean).join(' · ')
            })(),
          ],
          ['微信会话', context.conversationKey],
          ['Codex 聊天', info.sessionId ?? '（尚未创建）'],
          ['项目', info.workspace ?? '（组件默认）'],
          ['模型', info.model ?? '（跟随组件默认）'],
          ['预设', info.agentPreset ?? '未挂载（没有 bash / 文件工具）'],
          ['权限', info.permission ?? '未知（用 /permission 查看）'],
          ['跟随', info.following ? '开（说「停止跟随」关闭）' : '关（说「把后续结果发给我」打开）'],
          ['回合', `运行中 ${info.runningTurns} · 交互待答 ${info.pendingInteractions}`],
          ['统计', `收到 ${info.stats.inbound} 条 · 发出 ${info.stats.outbound} 条`],
          ['版本', describeVersionShort(info)],
        ],
        { title: '📊 状态' },
      )
      // Anything longer than a cell goes below the table, where it can be read in full.
      return [
        table,
        // The table cell only carries the short version marker; anything longer (an error,
        // a full session id) is printed below where it cannot break the alignment.
        describeLastError(info),
      ]
        .filter(Boolean)
        .join('\n')
    },

    whoami: (_args, context) =>
      [`微信 ID：${context.userId}`, `会话键：${context.conversationKey}`, `Codex 聊天：${context.sessionId ?? '（尚未创建）'}`].join('\n'),

    async workspace(args, context) {
      const current = (await bridge.describeConversation(context.conversationKey)).workspace ?? null
      const { entries, note } = await bridge.listWorkspaces()

      // `/workspace add <路径> [名称]` registers a directory as a project.
      const addMatch = /^add\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+(.+))?$/i.exec(args ?? '')
      if (addMatch) {
        const added = await bridge.addWorkspace(addMatch[1] ?? addMatch[2] ?? addMatch[3], addMatch[4])
        const switched = await bridge.switchWorkspace(context.conversationKey, added)
        return [
          `已登记并切换到项目目录：${switched.workspace}`,
          switched.sessionId ? '（上一个会话已结束，下一条消息在新目录开新会话）' : null,
        ]
          .filter(Boolean)
          .join('\n')
      }

      if (!args) {
        const list =
          entries.length > 0
            ? entries
                .map((entry, index) => {
                  const name = entry.title ?? entry.path.split(/[/\\]/).filter(Boolean).pop()
                  const mark = entry.path === current ? ' ←当前' : ''
                  return `${index + 1}. ${name}（${entry.path}）${mark}`
                })
                .join('\n')
            : (componentNote(note) ?? '尚未登记项目，可先在本组件网页添加项目目录。')
        return [
          '可用项目：',
          list,
          '',
          `当前项目：${current ?? '（尚未选择）'}`,
          '回复「切换到 名称」或「切换到 序号」，也可以说「配置项目，名称」。',
          '选好后说「有哪些聊天」，或直接发送需求。',
          '兼容命令：/workspace 序号；登记新目录：/workspace add "绝对路径" 名称。',
        ].join('\n')
      }

      const switched = await bridge.switchWorkspace(context.conversationKey, args)
      return [
        `已切换到项目目录：${switched.workspace}`,
        switched.sessionId
          ? `上一个聊天（${switched.sessionId}）已结束并保留；下一条消息会在新项目开新聊天。`
          : '下一条消息会在该目录开新会话。',
      ].join('\n')
    },

    async model(args, context) {
      const options = await bridge.describeConversation(context.conversationKey)
      if (!args) {
        const { entries, note } = await bridge.listModels()
        return [
          '可用模型（回复「切换模型 序号」或「切换模型 名称」，兼容 /model）：',
          entries.length > 0 ? renderChoices(entries, options.model ?? null) : (note ?? '没有可选模型'),
          '',
          `当前：${options.model ?? '（跟随组件默认）'}`,
        ].join('\n')
      }
      const { entries } = await bridge.listModels()
      const index = Number.parseInt(args, 10)
      const picked =
        Number.isInteger(index) && index >= 1 && index <= entries.length ? entries[index - 1].label : args
      const applied = await bridge.setModel(context.conversationKey, picked)
      if (bridge.ctx?.get?.('sharedSettings')) return `已更新当前共享聊天模型：${applied}\n下一回合生效，桌面端同步。`
      return `已记录本会话模型：${applied}\n说「开始新对话」后，新聊天会使用该模型。`
    },

    async reasoning(args, context) {
      const { entries, current, note } = await bridge.listReasoningEfforts(context.conversationKey)
      if (!args) {
        return [
          '可用思考深度（回复「思考深度 序号」或「思考深度 档位」，兼容 /reasoning）：',
          entries.length > 0 ? renderChoices(entries, current) : (note ?? '没有可选档位'),
          '',
          `当前：${current ?? '（跟随组件默认）'}`,
        ].join('\n')
      }
      const index = Number.parseInt(args, 10)
      const picked =
        Number.isInteger(index) && index >= 1 && index <= entries.length ? entries[index - 1].label : args
      const applied = await bridge.setReasoning(context.conversationKey, picked)
      if (bridge.ctx?.get?.('sharedSettings')) return `已更新当前共享聊天思考深度：${applied}\n下一回合生效，桌面端同步。`
      return `已记录本会话思考深度：${applied}\n说「开始新对话」后，新聊天会使用该档位。`
    },

    login: () => bridge.loginHint(),

    async logout(args, context) {
      // Unbinding a bot is destructive, so it stays with the owner even when other
      // senders are allowlisted.
      if (!context.isOwner) return '只有机器人所有者可以清除绑定的凭据。'
      const scope = String(args ?? '').trim().toLowerCase()
      const botId = bridge.store ? botOfConversation(context.conversationKey) : null
      if (scope === 'all' || scope === '全部') return bridge.logout(null, { all: true })
      // One bot per conversation: /logout removes the bot that delivered this chat, and
      // `/logout all` is the way to unbind everything.
      return bridge.logout(botId ?? undefined)
    },
  }
}

/**
 * Run one parsed command.
 * @param {ReturnType<typeof createCommands>} commands - command table.
 * @param {{ name: string, args: string, raw: string }} parsed - parsed command.
 * @param {object} context - bridge-facing context.
 * @returns {Promise<string>} the reply text.
 */
export async function runCommand(commands, parsed, context) {
  if (parsed.name === 'unknown') {
    return `未知指令 /${parsed.raw}，发送 /help 查看可用指令。`
  }
  const handler = commands[parsed.name]
  if (!handler) return `未知指令 /${parsed.raw}，发送 /help 查看可用指令。`
  const result = await handler(parsed.args, context)
  return typeof result === 'string' ? result : ''
}
