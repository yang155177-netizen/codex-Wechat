import path from 'node:path'
import { ordinal } from './intent-router.mjs'

const lifetime = 5 * 60_000
const listName = {project:'有哪些项目', chat:'有哪些聊天'}
const canonical = root => process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root)
export const sameRoot = (a, b) => !!a && !!b && canonical(a) === canonical(b)
// Keep the existing project key on disk. Chats within one project must also
// have distinct menu keys, and a reassigned chat invalidates an old ordinal.
export const identity = row => row.nativeId
  ? JSON.stringify([row.nativeId, canonical(row.cwd), row.nativeProjectId ?? null])
  : JSON.stringify([row.nativeProjectId ?? row.id, canonical(row.path ?? row.cwd)])

export class SelectionError extends Error {}

// Ephemeral menus belong to one plugin instance. Restarting means asking for a new menu.
// Keep IDs and roots, not references to live catalog rows or copies of conversation text.
export class Menus {
  #menus = new Map()

  clear(key, kind) { this.#menus.delete(JSON.stringify([key, kind])) }

  async present(key, kind, scope, rows, send) {
    const k = JSON.stringify([key, kind])
    this.#menus.delete(k)
    const ids = rows.map(identity)
    if (!await send() || !ids.length) return
    if (this.#menus.size >= 512) this.#menus.delete(this.#menus.keys().next().value)
    this.#menus.set(k, { scope, ids, expires: Date.now() + lifetime })
  }

  choose(key, kind, scope, label, rows) {
    const foreign = kind === 'project' ? /^(?:聊天|对话)|(?:聊天|对话)$/ : /^项目|项目$/
    const index = foreign.test(label) ? null : ordinal(label)
    const exact = rows.filter(r => r.title === label || (kind === 'chat' && r.id === label))
    if (index === null) {
      if (exact.length === 1) return exact[0]
      if (exact.length > 1) throw new SelectionError('存在多个同名选项，请发“' + listName[kind] + '”后按序号选择。')
      throw new SelectionError('未找到匹配项，请发“' + listName[kind] + '”查看。')
    }
    const menu = this.#menus.get(JSON.stringify([key, kind]))
    if (!menu || Date.now() >= menu.expires || menu.scope !== scope) {
      throw new SelectionError('没有有效列表，请先发“' + listName[kind] + '”。')
    }
    if (!Number.isSafeInteger(index) || index < 1 || index > menu.ids.length) {
      throw new SelectionError('序号超出范围，请在本次列表中选择。')
    }
    const matches = rows.filter(r => identity(r) === menu.ids[index - 1])
    if (matches.length !== 1) {
      throw new SelectionError('列表已变化，请重新发“' + listName[kind] + '”。')
    }
    if (exact.some(row => row !== matches[0])) {
      throw new SelectionError('名称和序号有歧义，请按列表用“第' + index + '个”明确选择。')
    }
    return matches[0]
  }
}

export function projectLabel(p, rows) {
  const name = p.title || path.basename(p.path)
  const duplicates = rows.filter(other => other.title === p.title)
  if (duplicates.length < 2) return name
  const drive = path.parse(p.path).root.match(/^[a-z]:/i)?.[0] ?? ''
  const leaf = path.basename(p.path)
  const index = duplicates.findIndex(r => identity(r) === identity(p)) + 1
  const detail = [drive, leaf === name ? '' : leaf].filter(Boolean).join(' · ')
  return name + '（' + (detail ? detail + ' · ' : '') + '同名 ' + index + '）'
}
