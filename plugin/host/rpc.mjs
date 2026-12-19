/** Owned, local stdio Codex app-server transport. Never connects to a shared daemon. */
import { spawn } from 'node:child_process'
import path from 'node:path'

const MAX_LINE = 2 * 1024 * 1024
const MAX_BUFFERED_WRITE = 4 * 1024 * 1024
const MAX_PENDING = 256
const ACTIONS = new Map([
  ['bridge/subscribe','订阅聊天'], ['thread/read','读取聊天'], ['thread/start','创建聊天'],
  ['thread/resume','恢复聊天'], ['turn/start','提交任务'], ['turn/interrupt','停止任务'],
])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validId = id => typeof id === 'string' || Number.isSafeInteger(id)

export function childEnvironment(codexHome) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/(STEERWX|CLAWBRIDGE|WECHAT|WEIXIN|ILINK|TENCENT|DSH_)/i.test(key) && !/^CODEX_/i.test(key)))
  // Runtime thread IDs, sandbox markers and originator overrides belong to the
  // parent process. Only an explicitly selected home crosses this boundary.
  // Standard provider auth such as OPENAI_API_KEY remains available to Codex.
  if (codexHome) env.CODEX_HOME = path.resolve(codexHome)
  return env
}

export class CodexRpc {
  constructor({executable = 'codex', cwd = process.cwd(), codexHome, model,
    isolated = true, httpOnly = false, spawnImpl = spawn, onRequest} = {}) {
    this.options = {executable, cwd, codexHome, model, isolated, httpOnly}
    this.spawnImpl = spawnImpl
    this.process = null
    this.pending = new Map()
    this.notifications = new Set()
    this.failureObservers = new Set()
    this.requestHandler = onRequest ?? null
    this.serverRequests = new Set()
    this.retired = new Set()
    this.sequence = 0
    this.buffer = Buffer.alloc(0)
    this.closed = false
    this.ready = false
    this.startPromise = null
    this.closePromise = null
    this.failure = null
    this.stderrBytes = 0
  }

  onNotification(fn) {
    if (typeof fn !== 'function') throw new TypeError('Notification handler must be a function')
    this.notifications.add(fn)
    return () => this.notifications.delete(fn)
  }

  onRequest(fn) {
    if (typeof fn !== 'function') throw new TypeError('Request handler must be a function')
    this.requestHandler = fn
    return () => { if (this.requestHandler === fn) this.requestHandler = null }
  }

  /** Once per subscription on unexpected failure; deliberate close is silent. */
  onFailure(fn) {
    if (typeof fn !== 'function') throw new TypeError('Failure handler must be a function')
    let subscribed = true
    const notify = error => {
      if (!subscribed) return
      subscribed = false
      try { Promise.resolve(fn(error)).catch(() => {}) } catch {}
    }
    if (this.failure) queueMicrotask(() => notify(this.failure))
    else if (!this.closed) this.failureObservers.add(notify)
    return () => { subscribed = false; this.failureObservers.delete(notify) }
  }

  /** Compatibility alias: observes unexpected connection loss, not normal close. */
  onClose(fn) { return this.onFailure(fn) }

  start() {
    if (this.closed) return Promise.reject(this.failure ?? new Error('Codex connection is closed'))
    if (this.startPromise) return this.startPromise
    this.startPromise = this._start()
    return this.startPromise
  }

  async _start() {
    if (this.closed) throw this.failure ?? new Error('Codex connection is closed')
    const {executable, cwd, codexHome, model, isolated, httpOnly} = this.options
    if (typeof executable !== 'string' || !executable || typeof cwd !== 'string') throw new TypeError('Invalid Codex process configuration')
    const args = ['app-server', '--stdio', '-c', 'approval_policy="on-request"',
      '-c', 'approvals_reviewer="user"', '-c', 'sandbox_mode="read-only"']
    // app-server does not accept exec's --ignore-user-config/--ignore-rules flags.
    // These are targeted feature overrides, not complete configuration isolation.
    if (isolated) for (const feature of ['hooks', 'plugins', 'apps', 'memories']) args.push('-c', `features.${feature}=false`)
    if (process.platform === 'win32') args.push('-c', 'allow_login_shell=false', '-c', 'windows.sandbox="elevated"')
    if (model) args.push('-c', `model=${JSON.stringify(model)}`)
    // 0.137 ignores overrides to built-in openai provider fields. An HTTP-only
    // transport therefore requires an explicit provider identity; keep it opt-in.
    if (httpOnly) args.push('-c', 'model_provider="wechat_http"',
      '-c', 'model_providers.wechat_http.name="Codex WeChat HTTP"',
      '-c', 'model_providers.wechat_http.requires_openai_auth=true',
      '-c', 'model_providers.wechat_http.supports_websockets=false')
    try {
      const child = this.spawnImpl(executable, args, {
        cwd: path.resolve(cwd), env: childEnvironment(codexHome),
        shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      })
      this.process = child
      child.on('error', () => this._fail(new Error('Codex app-server process failed to start')))
      child.on('exit', (code, signal) => this._fail(new Error(`Codex app-server exited (${code ?? signal ?? 'unknown'})`)))
      child.stdin.on('error', () => this._fail(new Error('Codex app-server input closed')))
      child.stdout.on('error', () => this._fail(new Error('Codex app-server output closed')))
      child.stdout.on('end', () => this._fail(new Error('Codex app-server output closed')))
      child.stdout.on('data', data => this._receive(data))
      // Diagnostics can contain user data. Drain and discard; retain no raw stderr.
      child.stderr.on('data', data => { this.stderrBytes = Math.min(4 * 1024 * 1024, this.stderrBytes + data.length) })
      child.stderr.on('error', () => {})
      await this._request('initialize', {clientInfo: {name: 'codex_wechat', version: '0.9.2'},
        capabilities: {experimentalApi: true}}, {timeoutMs: 30_000})
      this._send({method: 'initialized'})
      this.ready = true
      return this
    } catch (error) {
      this._fail(error)
      await this.close()
      throw error
    }
  }

  request(method, params = {}, options = {}) {
    if (!this.ready) return Promise.reject(this.failure ?? new Error('Codex connection is not initialized'))
    return this._request(method, params, options)
  }

  _request(method, params, {timeoutMs = 30_000, signal} = {}) {
    if (this.closed) return Promise.reject(this.failure ?? new Error('Codex connection is closed'))
    if (typeof method !== 'string' || !method || !object(params)) return Promise.reject(new TypeError('Invalid RPC request'))
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) return Promise.reject(new TypeError('Invalid request timeout'))
    if (signal?.aborted) return Promise.reject(new Error('Codex request aborted'))
    if (this.pending.size >= MAX_PENDING) return Promise.reject(new Error('Codex pending request limit exceeded'))
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      let timer
      const settle = (error, result) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer); signal?.removeEventListener('abort', abort)
        this.retired.add(id)
        if (this.retired.size > 1024) this.retired.delete(this.retired.values().next().value)
        if (error?.message === 'Codex RPC request rejected' && ACTIONS.has(method)) {
          error.message = 'Codex 拒绝' + ACTIONS.get(method) +
            (Number.isInteger(error.code) ? '（错误码 ' + error.code + '）' : '')
        }
        if (error) reject(error); else resolve(result)
      }
      const abort = () => settle(new Error('Codex request aborted'))
      this.pending.set(id, settle)
      timer = setTimeout(() => settle(new Error(`Codex ${method} request timed out`)), timeoutMs)
      signal?.addEventListener('abort', abort, {once:true})
      try { this._send({id, method, params}) } catch (error) { settle(error) }
    })
  }

  _send(message) {
    if (this.closed || !this.process?.stdin?.writable) throw this.failure ?? new Error('Codex connection is closed')
    const data = Buffer.from(JSON.stringify(message) + '\n')
    if (data.length > MAX_LINE) throw new Error('Codex outgoing message exceeds line limit')
    if (this.process.stdin.writableLength + data.length > MAX_BUFFERED_WRITE) {
      const error = new Error('Codex write queue limit exceeded'); this._fail(error); throw error
    }
    this.process.stdin.write(data)
  }

  _receive(data) {
    if (this.closed) return
    try {
      let offset = 0
      while (offset < data.length) {
        const end = data.indexOf(10, offset)
        const segment = data.subarray(offset, end < 0 ? data.length : end)
        if (this.buffer.length + segment.length > MAX_LINE) throw new Error('Codex protocol line limit exceeded')
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, segment]) : Buffer.from(segment)
        if (end < 0) break
        const line = this.buffer; this.buffer = Buffer.alloc(0); offset = end + 1
        if (!line.length) throw new Error('Invalid empty Codex protocol line')
        let message
        try { message = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(line)) }
        catch { throw new Error('Invalid JSON in Codex protocol') }
        this._dispatch(message)
        if (this.closed) break
      }
    } catch (error) { this._fail(error) }
  }

  _dispatch(message) {
    if (!object(message)) throw new Error('Invalid Codex protocol message')
    if (typeof message.method === 'string') {
      const params = message.params ?? {}
      if (!object(params)) throw new Error('Invalid Codex protocol parameters')
      if (Object.hasOwn(message, 'id')) {
        if (!validId(message.id)) throw new Error('Invalid Codex server request id')
        void this._serverRequest(message.method, params, message.id)
      } else {
        for (const fn of [...this.notifications]) {
          try {
            Promise.resolve(fn(message)).catch(() => this._fail(new Error('Codex notification handler failed')))
          } catch { this._fail(new Error('Codex notification handler failed')); break }
        }
      }
      return
    }
    if (!validId(message.id) || (Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error'))) throw new Error('Invalid Codex protocol response')
    const settle = this.pending.get(message.id)
    if (!settle) {
      if (this.retired.has(message.id)) return
      throw new Error('Unexpected Codex response id')
    }
    if (Object.hasOwn(message, 'error')) {
      const error = new Error('Codex RPC request rejected')
      // Never echo arbitrary native diagnostics, paths or thread identifiers.
      if (Number.isInteger(message.error?.code)) error.code = message.error.code
      if (error.code === -32600 && typeof message.error?.message === 'string' &&
          /^thread [\w-]+ already has an active writer\.?$/i.test(message.error.message)) {
        error.reason = 'ACTIVE_WRITER'
        error.message = '这条聊天正被其他客户端占用。请在原客户端释放聊天后重试，或发送“开始新对话”。'
      }
      settle(error)
    } else settle(null, message.result)
  }

  async _serverRequest(method, params, id) {
    if (this.serverRequests.has(id) || this.serverRequests.size >= MAX_PENDING) {
      this._fail(new Error('Codex server request limit or duplicate id')); return
    }
    this.serverRequests.add(id)
    try {
      if (!this.requestHandler) {
        this._send({id, error: {code:-32601, message:'Client does not support this request'}})
        return
      }
      try {
        const result = await this.requestHandler(method, params, id)
        if (result === undefined) throw new Error('Missing request result')
        if (!this.closed) this._send({id, result})
      } catch {
        if (!this.closed) this._send({id, error: {code:-32603, message:'Client rejected or could not complete this request'}})
      }
    } catch (error) { this._fail(error) }
    finally { this.serverRequests.delete(id) }
  }

  _fail(error) {
    if (this.closed) return
    this.failure = error instanceof Error ? error : new Error('Codex connection failed')
    this.closed = true; this.ready = false; this.buffer = Buffer.alloc(0)
    for (const settle of [...this.pending.values()]) settle(this.failure)
    const observers = [...this.failureObservers]
    this.failureObservers.clear()
    for (const notify of observers) notify(this.failure)
    void this.close()
  }

  close() {
    if (this.closePromise) return this.closePromise
    this.closed = true; this.ready = false
    for (const settle of [...this.pending.values()]) settle(this.failure ?? new Error('Codex connection closed'))
    this.notifications.clear(); this.requestHandler = null
    this.failureObservers.clear()
    this.closePromise = this._terminate()
    return this.closePromise
  }

  async _terminate() {
    const child = this.process
    if (!child) return
    // This class exclusively owns the launched process. Never target desktop/daemon hosts.
    if (process.platform === 'win32' && child.pid && child.exitCode === null) {
      await new Promise(resolve => {
        const killer = spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], {shell:false, windowsHide:true, stdio:'ignore'})
        const timer = setTimeout(() => { killer.kill(); resolve() }, 3000)
        const finish = () => { clearTimeout(timer); resolve() }
        killer.once('error', finish); killer.once('exit', finish)
      })
    } else if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy()
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => {
      const timer = setTimeout(resolve, 3000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
}
