import { randomInt } from 'node:crypto'
import { parseFileIntent } from './file-intent.mjs'
import { findProjectFiles } from './project-files.mjs'
import { inspectOutboundFile, prepareOutboundFile } from './outbound-file.mjs'
import { identity } from './selection.mjs'

const ttl = 5 * 60_000
const stale = '文件确认已失效。请重新说要取哪个文件。'
const changed = '文件或目标已变化，已取消发送。请重新取文件并核对。'
const sameFile = (a,b) => a && b && a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs
const control = /^(?:确认发送|选择?文件\s*(?:[0-9０-９]|$)|查看文件详情$|取消发送$|取消取件$)/
const quote = s => '\x60' + s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x60]/gu,' ') + '\x60'
function display(file) {
  const date = new Date(file.mtimeMs)
  const two = n => String(n).padStart(2,'0')
  const stamp = date.getFullYear()+'-'+two(date.getMonth()+1)+'-'+two(date.getDate())+' '+two(date.getHours())+':'+two(date.getMinutes())
  const size = file.size < 1024 ? file.size+' B' : file.size < 1048576
    ? (file.size/1024).toFixed(1)+' KiB' : (file.size/1048576).toFixed(2)+' MiB'
  return quote(file.relative)+'\n'+stamp+' · '+size
}

function snapshot(host,project,file,read = prepareOutboundFile) {
  const frozen = read({
    given:file.path, project:project.path, mediaDir:host.mediaDir, stateDir:host.stateDir,
    privateRoots:host.privateRoots, maxBytes:host.maxOutboundBytes,
  })
  if (frozen.outside || frozen.size !== file.size) {
    frozen.cleanup?.()
    throw Error(changed)
  }
  return frozen
}

// One short-lived, non-persistent choice per bot and sender. No reservation of a
// Codex session, no approval through model text and no held file copies between replies.
export class WechatFiles {
  #choices = new Map()

  reset(key) {
    clearTimeout(this.#choices.get(key)?.timer)
    this.#choices.delete(key)
  }

  dispose() { for (const key of this.#choices.keys()) this.reset(key) }

  async handle(nav,key,text,userId,owner,hasUploads) {
    const query = parseFileIntent(text)
    const pending = this.#choices.get(key)
    const cancel = /^(?:取消发送|取消取件)$/.test(text) ||
      (pending && /^(?:取消|拒绝|不要发了)$/.test(text) && !nav.bridge.interactions.waitingCount(key))
    if (!query && !cancel && !control.test(text)) return false
    const {bridge,host,store} = nav
    const say = async msg => { await bridge.deliver(key,msg); return true }
    if (!owner || owner !== userId) return say('仅绑定此机器人的微信本人可以取件。')
    if (cancel) {
      this.reset(key)
      return say(pending ? '已取消发送。' : '没有待发送的文件。')
    }
    if (hasUploads || bridge.interactions.waitingCount(key)) {
      this.reset(key)
      return say(hasUploads ? '有暂存附件。请先处理，或说“清空附件”后重新取文件。' : '请先处理待答事项，再重新取文件。')
    }
    const scope = () => JSON.stringify([identity(nav.target(key)),store.sessionFor(key)])
    if (!query && !pending) return say(stale)
    let uploading = false
    try {
      if (query) this.reset(key)
      const selected = nav.target(key)
      const session = store.sessionFor(key)
      const bound = query ? scope() : pending.scope
      const route = query ? bridge.captureOwnerRoute(key,owner) : pending.route
      const assertCurrent = () => {
        route()
        if (bridge.interactions.waitingCount(key) || store.sessionFor(key) !== session || scope() !== bound) throw Error(changed)
      }
      assertCurrent()
      if (!query && Date.now() >= pending.expires) {
        this.reset(key)
        return say(stale)
      }
      const rules = {
        ...(query || pending.query), project:selected.path, mediaDir:host.mediaDir, stateDir:host.stateDir,
        privateRoots:host.privateRoots, maxBytes:host.maxOutboundBytes,
      }
      const confirm = /^确认发送\s*(\d{6})$/.exec(text)
      if (!query && confirm) {
        if (pending.code !== confirm[1]) return say('确认码不匹配，未发送。请核对最近一张文件确认卡。')
        // Consume before any asynchronous work. A retry cannot upload twice.
        this.reset(key)
        const fresh = await findProjectFiles(rules)
        assertCurrent()
        const chosen = pending.files[pending.index]
        if (!sameFile(fresh.files[pending.index],chosen) || fresh.truncated !== pending.truncated) return say(changed)
        const frozen = snapshot(host,selected,chosen)
        try {
          if (Date.now() >= pending.expires || frozen.sha256 !== pending.digest) return say(changed)
          uploading = true
          await bridge.deliverFile(key,frozen.path,{expectedSha256:pending.digest,assertCurrent})
        } finally { frozen.cleanup() }
        return true
      }
      if (!query && text === '查看文件详情') {
        const file = pending.files[pending.index]
        return say(['仅发送给当前微信本人',quote(file.relative),file.size+' 字节','SHA-256',pending.digest].join('\n'))
      }
      const choice = /^(?:选择?文件)\s*([1-5])$/.exec(text)
      if (!query && !choice) return say('请按最近的文件确认卡单独回复“确认发送 六位码”，或回复“取消发送”。')
      const index = choice ? Number(choice[1])-1 : 0
      if (choice && !pending.files[index]) return say('没有这个文件序号，请按最近的文件列表选择。')
      this.reset(key)
      const {files,truncated} = await findProjectFiles(rules)
      assertCurrent()
      if (choice && !sameFile(pending.files[index],files[index])) return say(changed)
      const file = files[index]
      if (!file) return say(truncated ? '本次只检查了部分目录，未找到匹配文件。请换用具体文件名或缩小项目范围。'
        : '未找到可发送的匹配文件。请检查项目、文件名或大小限制。')
      const digest = snapshot(host,selected,file,inspectOutboundFile).sha256
      let code
      do { code=String(randomInt(100000,1000000)) } while (code === pending?.code)
      const message = [
        '发送给当前微信本人 · '+quote(nav.currentLabel(key)),
        '可发送的匹配文件，按修改时间排序（最多 5 个）',
        ...(truncated ? ['只检查了部分目录，无法保证是最新文件。'] : []),
        ...files.map((f,i)=>(i===index?'✓ ':'')+(i+1)+'. '+display(f)),
        '已选第 '+(index+1)+' 个。5 分钟内单独回复“确认发送 '+code+'”。',
        ...(files.length>1 ? ['换文件可回复“选文件'+(index===0?2:1)+'”。'] : []),
        '可回复“查看文件详情”或“取消发送”。',
      ].join('\n')
      if (!await bridge.deliver(key,message,{requireComplete:true})) return true
      assertCurrent()
      const timer=setTimeout(()=>this.reset(key),ttl)
      timer.unref?.()
      this.#choices.set(key,{scope:bound,route,query:query||pending.query,files,truncated,index,digest,code,expires:Date.now()+ttl,timer})
      return true
    } catch {
      this.reset(key)
      return say(uploading ? '文件发送未确认，请先核对微信是否收到。不会自动重发。'
        : query ? '未发送。请用“有哪些项目”核对项目和目录，再检查文件是否可读、微信是否已连接。' : changed)
    }
  }
}
