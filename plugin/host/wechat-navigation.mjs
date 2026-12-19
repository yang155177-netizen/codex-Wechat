import path from 'node:path'
import { permissions, WechatPermissions } from './wechat-permissions.mjs'
import { routeIntent } from './intent-router.mjs'
import { WechatFiles } from './wechat-files.mjs'
import { Menus, SelectionError, identity, projectLabel, sameRoot } from './selection.mjs'

const busy = '有任务或交互正在进行中，请等待完成或先确认停止，再切换。'
const missing = '请先选择项目。发“有哪些项目”，再说“切换到4”。'
const sourceLabel = { wechat: '微信', web: '网页', desktop: '桌面' }

// Presentation only. Menu identities, ordinals and title lookup use the unabridged rows.
function shortTitle(title, limit = 22) {
  const text = (title || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/gu, ' ').trim()
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0,limit-6).join('') + '…' + chars.slice(-5).join('') : text
}

function chatTitle(raw, limit = 20) {
  const title = (raw || '').trim()
  const file = /^\[微信附件\]\s*-\s*(?:文件|图片|视频|语音)「([^」]+)」/.exec(title)
  if (file) return '附件 · ' + shortTitle(file[1],limit-4)
  const request = title.split('[微信附件]')[0].trim()
  const subject = request.replace(/^(?:使用\s*skill[，, ]+)?(?:请帮我|麻烦帮我|帮我)?(?:分析分析)?\s*/i,'')
  return shortTitle(subject || request,limit) || '未命名聊天'
}

function projectTitle(project, rows) {
  const full = projectLabel(project, rows)
  const suffix = full.match(/（(?:([A-Za-z]:) · )?.*?(同名 \d+)）$/)
  return suffix ? shortTitle(project.title || path.basename(project.path), 14) +
    '（' + (suffix[1] ? suffix[1] + ' · ' : '') + suffix[2] + '）' : shortTitle(full, 20)
}

function chatTime(row) {
  const valid = value => Number.isFinite(value) && value > 0 && value <= 8.64e15
  const updated = valid(row.updatedAt)
  if (!updated && !valid(row.createdAt)) return '时间未知'
  const d = new Date(updated ? row.updatedAt : row.createdAt)
  const two = n => String(n).padStart(2,'0')
  const year = d.getFullYear() === new Date().getFullYear() ? '' : d.getFullYear() + '-'
  return (updated ? '' : '创建 ') + year + two(d.getMonth()+1) + '-' + two(d.getDate()) +
    ' ' + two(d.getHours()) + ':' + two(d.getMinutes())
}

// This adapter is installed only in the Codex host. Its lifetime is one bridge instance.
export class WechatNavigation {
  #menus = new Menus()
  #uploads = new Map()
  #permissions = new WechatPermissions()
  #files = new WechatFiles()

  reset(key) {
    this.#files.reset(key)
    this.#permissions.reset(key)
    this.#uploads.delete(key)
  }

  hasPendingUploads() {
    return [...this.#uploads.values()].some(batch => batch.expires > Date.now())
  }

  dispose() {
    this.#files.dispose()
    this.#permissions.dispose()
    this.#uploads.clear()
  }

  // Uploads are data, never prompts. A scope includes the bot/user key and the
  // validated workspace plus selected chat. Never fall through on stale data.
  prepareAttachments(key, content, direct) {
    const previous = this.#uploads.get(key)
    if (!previous && !content.files.length) return
    const now = Date.now()
    if (previous && previous.expires <= now) {
      this.#uploads.delete(key)
      if (!content.files.length) return '附件已过期，本次未提交。请重新上传。'
    }
    const batch = this.#uploads.get(key)
    let scope
    try {
      const project = this.target(key)
      scope = JSON.stringify([identity(project),project.path,this.store.sessionFor(key)])
    } catch {
      this.#uploads.delete(key)
      return '当前项目或聊天不可用，本次未提交。请先选择项目，再重新上传。'
    }
    if (batch && batch.scope !== scope) {
      this.#uploads.delete(key)
      return '项目或聊天已变化，本次未提交。请重新上传附件。'
    }
    if (batch && !direct && !content.files.length) return '有暂存附件，请直接发送文字需求，或回复“清空附件”。'
    const files = [...(batch?.files ?? []), ...content.files]
    if (files.length > 10) return '每次最多 10 个附件。本条未加入，请分批处理或回复“清空附件”。'
    if (content.files.length && !content.hasInstruction) {
      if (!batch && this.#uploads.size >= 128) {
        for (const [other, value] of this.#uploads) if (value.expires <= now) this.#uploads.delete(other)
        if (this.#uploads.size >= 128) return '暂存已满，本次未提交。请稍后重新上传。'
      }
      this.#uploads.set(key,{scope,files,notes:[...(batch?.notes ?? []),content.text],expires:now+600000})
      return '已收到 ' + files.length + ' 个附件。10 分钟内直接发需求，一起处理。回复“清空附件”可取消。'
    }
    if (batch) {
      content.files = files
      content.text = [content.text,...batch.notes].join('\n\n')
      this.#uploads.delete(key)
    }
  }

  constructor(host, bridge) {
    this.host = host
    this.bridge = bridge
    this.store = bridge.store
  }

  get offline() { return this.host.shared && !this.host.available }
  get suffix() { return this.offline ? '\n桌面未连接，目前只能浏览和选择。' : '' }

  projects() { return this.host.catalog.listWorkspaces() }

  currentLabel(key) {
    const rows = this.projects()
    const current = this.current(key, rows)
    return current ? projectLabel(current, rows) : '未选定'
  }

  current(key, rows) {
    const root = this.store.state.workspaces?.[key] ?? this.bridge.config.workspace
    const expected = this.store.state.workspaceIds?.[key]
    if (expected) return rows.find(p => (!root || sameRoot(p.path,root)) && identity(p) === expected)
    // Pre-ID selections can only be upgraded when there is a single candidate.
    const id = this.store.sessionFor(key)
    const chat = id && this.host.threadRows().find(r => r.id === id)
    const directory = root || chat?.cwd
    const choices = rows.filter(p => (!directory || sameRoot(p.path,directory)) &&
      (!chat?.nativeProjectId || chat.nativeProjectId === p.nativeProjectId))
    return choices.length === 1 ? choices[0] : undefined
  }

  chats(project) {
    return this.host.threadRows().filter(row => !row.parentSession && !row.archived && sameRoot(row.cwd, project.path) &&
      (!row.nativeProjectId || row.nativeProjectId === project.nativeProjectId))
      .map(row => ({...row, nativeId:this.host.saved[row.id]?.nativeId ?? row.id}))
      .sort((a,b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0) || a.id.localeCompare(b.id))
  }

  // Also guard follow/setting paths which can resume a session without submitting a prompt.
  target(key) {
    const project = this.current(key, this.projects())
    if (!project) throw new SelectionError(this.store.state.workspaceIds?.[key]
      ? '项目身份已变化，请发“有哪些项目”重新选择项目。' : missing)
    const id = this.store.sessionFor(key)
    if (id && !this.chats(project).some(c => c.id === id)) {
      throw new SelectionError('当前项目与聊天不一致，或聊天已归档。请重新选择聊天或开始新对话。')
    }
    return project
  }

  async menu(key, kind, scope, rows, text) {
    await this.#menus.present(key, kind, scope, rows, () =>
      this.bridge.deliver(key, text + this.suffix, { requireComplete: true }))
  }

  tracking(key, requestId, text, agent) {
    const id = agent.id
    const root = agent.session.header.cwd
    const projectId = this.store.state.workspaceIds?.[key]
    return {
      requestId,
      requireReadOnly: /^(?:请|帮我|麻烦)?\s*(?:严格只读|仅只读|只读分析|以只读模式)/.test(text),
      verifyTarget: () => {
        const project = this.target(key)
        if (this.store.sessionFor(key) !== id || !sameRoot(project.path, root) ||
            (projectId && identity(project) !== projectId)) {
          throw new SelectionError('目标已变化，本次未提交。请重新选择聊天。')
        }
      },
    }
  }

  async listProjects(key) {
    const rows = this.projects()
    const current = this.current(key, rows)
    const lines = rows.map((p,i) => {
      const shared = rows.some(other => other !== p && sameRoot(p.path,other.path))
      return `${i+1}. ${projectLabel(p, rows)}${shared ? ' · 共用目录' : ''}${p === current ? ' ← 当前' : ''}`
    })
    return this.menu(key, 'project', '', rows, rows.length
      ? ['可用项目', ...lines, '回复“切换到4”或“切换到4，有哪些聊天”。序号 5 分钟内有效。'].join('\n')
      : '尚无可用项目，请在本机页面登记。')
  }

  async listChats(key, project, label, prefix = '') {
    this.#menus.clear(key, 'chat')
    let rows
    try { rows = this.chats(project) }
    catch { return this.bridge.deliver(key, prefix + '聊天目录暂不可用，请稍后再发“有哪些聊天”。') }
    const bound = this.store.sessionFor(key)
    const visible = rows.slice(0, 20)
    const shared = this.projects().filter(p => sameRoot(p.path,project.path)).length > 1
    const lines = visible.map((c,i) => `${i+1}. ${chatTitle(c.title,14)} · ${chatTime(c)}${shared && !c.nativeProjectId ? ' · 历史未分配' : ''}${c.id === bound ? ' ← 当前' : ''}${this.host.live.get(c.id)?.active ? ' · 运行中' : ''}`)
    const header = prefix || `「${label}」`
    const text = rows.length
      ? [header + `可见 ${rows.length} 条聊天` + (rows.length > visible.length ? '，显示最近 20 条' : ''), ...lines,
        '回复“继续第二个”或“继续聊天 2”。序号 5 分钟内有效。'].join('\n')
      : header + '暂无可见聊天。可直接发送新需求。'
    return this.menu(key, 'chat', identity(project), visible, text)
  }

  checkIdle(key) {
    if (this.bridge.selectionBusy(key)) throw new SelectionError(busy)
  }

  async commit(key, project, chat = null) {
    this.checkIdle(key)
    try {
      await this.bridge.commitSelection(key, {workspace:project.path, projectId:identity(project),
        sessionId:chat?.id, title:chat?.title})
    } catch (error) {
      if (error.code === 'SELECTION_BUSY') throw new SelectionError(busy)
      if (error.code === 'SESSION_TAKEN') throw new SelectionError('该聊天已绑定到其他微信会话，未切换。')
      throw new SelectionError('选择保存失败，未切换。请检查本机状态目录。')
    }
    this.#menus.clear(key, 'chat')
  }

  async switchProject(key, intent, projects, current) {
    let project
    if (intent.kind === 'register') {
      this.checkIdle(key)
      const match = /^add\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+(.+))?$/i.exec(intent.args)
      const root = match && (match[1] ?? match[2] ?? match[3])
      if (!root || !path.isAbsolute(root)) throw new SelectionError('登记项目请单独提供完整的绝对路径。')
      const added = await this.bridge.addWorkspace(root, match[4])
      projects = this.projects()
      const matches = projects.filter(p => sameRoot(p.path, added))
      if (matches.length > 1) throw new SelectionError('此目录对应多个项目，请发“有哪些项目”后按序号选择。')
      project = matches[0]
      if (!project) throw new SelectionError('项目登记尚未确认，未切换。')
    } else {
      project = this.#menus.choose(key, 'project', '', intent.label, projects)
    }
    const oldId = this.store.state.workspaceIds?.[key]
    const unchanged = current && identity(current) === identity(project) && (!oldId || oldId === identity(project)) &&
      (this.store.state.workspaces?.[key] || this.store.sessionFor(key))
    if (!unchanged) await this.commit(key, project)
    else if (!oldId && this.store.state.workspaces?.[key]) {
      try {
        await this.store.commitSelection(key, {pinOnly:true, workspace:this.store.state.workspaces[key],
          projectId:identity(project),sessionId:this.store.sessionFor(key)}, () => this.bridge.selectionBusy(key))
      } catch (error) {
        throw new SelectionError(error.code === 'SELECTION_BUSY' ? busy : '选择保存失败，请重新选择项目。')
      }
    }
    const label = projectTitle(project, projects)
    const prefix = `已选「${label}」。`
    if (intent.showChats) return this.listChats(key, project, label, prefix)
    return this.bridge.deliver(key, prefix + (unchanged && this.store.sessionFor(key)
      ? '当前聊天保持不变。' : '说“有哪些聊天”查看历史，或直接发送新需求。') + this.suffix)
  }

  status(key, current, projects, details = false) {
    const id = this.store.sessionFor(key)
    const a = this.host.live.get(id)
    const active = a?.active
    const project = current ? (details ? projectLabel : projectTitle)(current, projects) : '未选定'
    const chat = id ? this.host.threadRows().find(r => r.id === id)?.title || '已选，标题不可用' : '未选择'
    const work = active ? `${sourceLabel[active.origin] ?? '当前'}任务${active.cancelled ? '已请求停止' : '运行中'}`
      : this.offline ? '桌面任务状态未知' : a ? '当前聊天空闲' : id ? '已选，发需求即接入' : '未选择聊天'
    const permission = !id ? '尚未选择聊天' : this.host.shared ? this.host.sharedPermission(id)
      : this.host.saved[id]?.permission ?? this.host.defaultPermission
    const mode = this.host.shared ? (this.offline ? '桌面未连接' : '桌面共享已连接') : '独立模式'
    const progress = `${work} · 排队 ${a?.queue.length ?? 0} · 待答 ${this.bridge.interactions.waitingCount(key)}`
    const following = this.store.isFollowing(key)
    const batch = this.#uploads.get(key)
    const staged = batch && batch.expires > Date.now() ? ' · 附件 ' + batch.files.length : ''
    if (details) return [mode, `项目 · ${project}\n聊天 · ${chat}`, progress + staged,
      `权限 · ${permission} · 跟随${following ? '已开启' : '已关闭'}`].join('\n')
    const access = permissions[permission] ?? (permission.startsWith('自定义') ? '自定义权限' : '权限待同步')
    return [progress + staged, '项目 · ' + project, '聊天 · ' + chatTitle(chat),
      [mode, ...(id ? [access] : []), ...(following ? ['跟随中'] : [])].join(' · ')].join('\n')
  }

  async stop(key, requested) {
    const a = this.host.live.get(this.store.sessionFor(key))
    const active = a?.active
    if (!active && !a?.queue.length) return this.offline ? '桌面未连接，无法确认任务状态。' : '当前没有可停止的任务。'
    const source = sourceLabel[active?.origin]
    if (requested && requested !== '当前' && requested !== source) return '目标任务已变化，请查看进度。'
    if (active && source !== '微信' && requested !== source) {
      return `正在运行的是${source}任务。若要中断它，请明确说“停止${source}任务”。`
    }
    if (a.queue.some(input => this.host.originOf(input).origin !== 'wechat')) {
      return '队列中有其他客户端的工作，不能一起停止。请在原客户端处理。'
    }
    if (source !== '微信' && a.queue.length) {
      return '还有微信任务排队，未中断其他客户端。可以先说“取消排队”，再指定要停止的任务。'
    }
    const result = await this.bridge.stopConversation(key)
    if (!result.stopped) return '没有找到要停止的任务。'
    return '已请求停止当前回合，等待确认。' + (result.dropped ? `已取消 ${result.dropped} 条排队消息。` : '')
  }

  async handle(key, text, parsed, userId, owner) {
    const batch = this.#uploads.get(key)
    if (await this.#files.handle(this,key,text,userId,owner,!!batch && batch.expires > Date.now())) return true
    if (await this.#permissions.handle(this,key,text,parsed,userId,owner)) return true
    if (!this.store.sessionFor(key)) {
      if (parsed?.name === 'listen' || (/^[0-9０-９]{1,3}$/.test(text) &&
          !this.bridge.interactions.waitingCount(key) && !this.store.pendingSwitchFor(key))) {
        await this.bridge.deliver(key, '请先选择目标。发“有哪些项目”或“有哪些聊天”，按列表说明选择。')
        return true
      }
    }
    if (/^(?:清空附件|取消附件|清除附件)$/.test(text)) {
      await this.bridge.deliver(key, this.#uploads.delete(key) ? '已清空暂存附件，未提交任务。' : '没有暂存附件。')
      return true
    }
    if (/^(?:查看完整参数|完整参数|审批详情)$/.test(text)) {
      const details = this.bridge.interactions.approvalDetails(key)
      await this.bridge.deliver(key, details || '当前没有待核对的审批。', {requireComplete:true})
      return true
    }
    if (text === '取消排队') {
      const a = this.host.live.get(this.store.sessionFor(key))
      const count = a?.queue.length ?? 0
      if (count && a.queue.every(input => this.host.originOf(input).origin === 'wechat')) {
        this.host.discardQueue(a)
      } else {
        await this.bridge.deliver(key, count ? '队列中有其他客户端的工作，未取消。' : '没有排队任务。')
      }
      return true
    }
    const intent = routeIntent(text, parsed)
    if (!intent) return false
    let reply
    try {
      if (intent.kind === 'clarify') reply = '请单独说明要切换的目标。可以说“切换到4，有哪些聊天”。未提交工作任务。'
      else if (intent.kind === 'stop') reply = await this.stop(key, intent.source)
      else if (intent.kind === 'projects') {
        await this.listProjects(key)
        return true
      } else {
        const projects = this.projects()
        const current = this.current(key, projects)
        if (intent.kind === 'status') {
          reply = this.status(key, current, projects, intent.details)
          if (intent.extra) reply += '\n本次只查询了状态，其他需求请单独发送。'
        } else if (intent.kind === 'project' || intent.kind === 'register') {
          await this.switchProject(key, intent, projects, current)
          return true
        } else {
          if (!current) throw new SelectionError(this.store.state.workspaceIds?.[key]
            ? '项目已变化，请发“有哪些项目”重新选择项目。' : missing)
          const label = projectTitle(current, projects)
          if (intent.kind === 'chats') {
            await this.listChats(key, current, label)
            return true
          }
          if (intent.kind === 'new') {
            await this.commit(key, current)
            reply = `已解除旧聊天绑定。下一条需求将在「${label}」开启新聊天。` + this.suffix
          } else if (intent.kind === 'chat') {
            const chat = this.#menus.choose(key, 'chat', identity(current), intent.label, this.chats(current))
            const same = chat.id === this.store.sessionFor(key)
            if (!same) await this.commit(key, current, chat)
            reply = `已选「${label}」中的「${chatTitle(chat.title)}」。` +
              (same ? '当前聊天保持不变。' : '直接发需求即可继续，或回复 0–10 回看最近几轮。') + this.suffix
          }
        }
      }
    } catch (error) {
      reply = error instanceof SelectionError ? error.message : '本机操作未能确认，请查看当前项目和任务状态。'
    }
    await this.bridge.deliver(key, reply)
    return true
  }
}
