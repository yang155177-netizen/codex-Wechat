import { identity } from './selection.mjs'

export const permissions = Object.freeze({
  'read-only':'只读', 'workspace-write':'项目写入', 'danger-full-access':'⚠ 完全访问',
})
const modes = new Map([['只读','read-only'],['项目写入','workspace-write'],['完全访问','danger-full-access']])
const full = 'danger-full-access'

function intent(text, parsed) {
  if (/^(?:查看权限|当前权限|权限模式|查看权限模式)$/.test(text)) return ''
  if (text === '确认开启完全访问') return full + ' confirm'
  const match = /^(?:切换到|切换为|切换权限到|设置权限为|权限模式)[ \t]*(只读|项目写入|完全访问)$/.exec(text)
  if (match) return modes.get(match[1])
  if (parsed?.name === 'permission') return modes.get(parsed.args) ?? parsed.args
  return null
}

// WeChat-only control path. Never hand permission commands to a model or a
// pending question. Credentials, subscription and settings remain host-owned.
export class WechatPermissions {
  #warnings = new Map()

  reset(key) { this.#warnings.delete(key) }
  dispose() { this.#warnings.clear() }

  async handle(nav, key, text, parsed, userId, owner) {
    const arg = intent(text, parsed)
    if (arg === null) {
      if (this.#warnings.has(key) && /^(?:取消|拒绝|取消完全访问)$/.test(text)) {
        this.reset(key)
        if (nav.bridge.interactions.waitingCount(key)) return false
        await nav.bridge.deliver(key,'已取消权限变更。')
        return true
      }
      return false
    }
    const {host,bridge,store} = nav
    const id = store.sessionFor(key)
    const mode = host.shared ? '共享模式沿用桌面设置' : '独立模式'
    const reply = async msg => { await bridge.deliver(key,msg); return true }
    if (!arg) {
      let current = id ? '权限待同步' : '未选聊天'
      if (id && !nav.offline) {
        try {
          nav.target(key)
          const live = host.live.has(id)
          const opened = await bridge.ensureAgent(key,userId)
          if (opened.sessionId !== id) throw Error('selection changed')
          if (host.shared && live) await host.readSharedSettings(id)
          const actual = host.shared ? host.sharedPermission(id) : host.saved[id]?.permission
          current = permissions[actual] ?? (actual?.startsWith('自定义') ? '自定义，请核对桌面设置' : '权限待同步')
        } catch (error) {
          if (error?.keepBinding) return reply(error.message)
          current = '读取失败，请检查连接'
        }
      }
      return reply(['当前 · ' + current + ' · ' + mode,
        '只读　默认不写文件', '项目写入　可修改项目文件', '完全访问　可写项目外文件，关闭命令审批',
        id ? '发送“切换到只读”“切换到项目写入”或“切换到完全访问”。' : '先选择聊天，再切换权限。'].join('\n'))
    }
    if (!owner || owner !== userId) return reply('只有已绑定的所有者可以切换权限。')
    const confirm = arg === full + ' confirm'
    const wanted = confirm ? full : arg
    const previous = this.#warnings.get(key)
    this.reset(key)
    if (!Object.hasOwn(permissions,wanted)) return reply('无法识别权限模式。请发送“查看权限”。')
    if (!id) return reply('请先选择聊天，再切换权限。')
    if (nav.offline) return reply('桌面未连接，未修改权限。')
    if (bridge.selectionBusy(key)) return reply('有任务或审批正在进行中，完成后再切换权限。')
    let scope
    try {
      const project = nav.target(key)
      scope = JSON.stringify([owner,identity(project),project.path,id,host.saved[id]?.nativeId ?? id,host.connectionEpoch])
    } catch { return reply('项目或聊天已变化，未修改权限。请重新选择。') }
    if (wanted === full) {
      if (!confirm) {
        const sent = await bridge.deliver(key,[
          '⚠ 将为当前聊天开启完全访问。可读写项目外的文件，命令无需审批。' + (host.shared ? '也会影响共享聊天。' : ''),
          '60 秒内单独回复“确认开启完全访问”，或回复“取消”。',
        ].join('\n'),{requireComplete:true})
        if (sent > 0) this.#warnings.set(key,{scope,expires:Date.now()+60000})
        return true
      }
      if (previous?.scope !== scope || previous.expires <= Date.now()) {
        return reply('确认已过期或目标已变。请先发“切换到完全访问”核对风险。')
      }
    }
    try {
      const result = await bridge.setPermission(key,wanted)
      if (result.sessionId === id && result.current === wanted && store.sessionFor(key) === id) {
        return reply('已切换当前聊天为' + permissions[wanted] + '。' + (host.shared ? '已收到桌面确认。' : '下个回合生效。'))
      }
    } catch { /* A missing acknowledgement does not prove failure or success. */ }
    return reply('权限变更未能确认。请发送“查看权限”核对，系统不会自动重试。')
  }
}
