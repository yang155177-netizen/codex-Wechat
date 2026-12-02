import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../vendor/dsh-wechat/lib/index.js'
import { WechatBridge } from '../vendor/dsh-wechat/lib/bridge.js'
import { createLogger } from '../vendor/dsh-wechat/lib/log.js'
import { createFakeHarness, createFakeClient, createTempStore, inboundMessage, waitFor } from '../vendor/dsh-wechat/test/helpers.mjs'
const gate = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve } }

test('disabled plugin exposes ready idle lifecycle without registering effects', async () => {
  const lifecycle = apply({}, { enabled: false })
  await lifecycle.ready
  assert.equal(lifecycle.isBusy(), false)
  assert.equal(await lifecycle.quiesce(), true)
  await lifecycle.resumeIngress()
})

test('bridge remains busy through final delivery and state persistence, then becomes idle despite retained queue tails', async () => {
  const temp = await createTempStore({ accessPolicy: 'open', typing: false })
  const harness = createFakeHarness()
  const client = createFakeClient()
  const delivery = gate(), saving = gate()
  let sending = false, writing = false
  const original = client.sendText.bind(client)
  client.sendText = async (...args) => { sending = true; await delivery.promise; return original(...args) }
  const bridge = new WechatBridge({ ctx: harness.ctx, config: temp.config, store: temp.store, client, interactions: { tryConsume: () => false, isWaiting: () => false, hintFor: () => null }, logger: createLogger('silent') })
  harness.ctx.on('session/event', (s, e) => bridge.onSessionEvent(s,e))
  harness.ctx.on('agent/assistant-stream', p => bridge.onAgentStream(p))
  temp.store.state.welcomed = { 'p2p:user@im.wechat': 'test' }
  try {
    await bridge.handleInbound(inboundMessage({ text: 'hello' }))
    await waitFor(() => sending)
    assert.equal(bridge.isBusy(), true)
    const save = temp.store.saveState.bind(temp.store)
    temp.store.saveState = async () => { writing = true; await saving.promise; return save() }
    delivery.resolve()
    await waitFor(() => writing)
    assert.equal(bridge.isBusy(), true)
    saving.resolve()
    await bridge.drain()
    assert.equal(bridge.isBusy(), false)
  } finally { delivery.resolve(); saving.resolve(); await bridge.disposeAll(); await temp.cleanup() }
})



async function pluginSetup(options = {}) {
  const temp = await createTempStore({ logLevel: 'silent', autoLogin: false, ...options.config })
  const harness = createFakeHarness(options.harness)
  let dispose, route
  harness.ctx.effect = body => { dispose = body(); return dispose }
  harness.services.set('tools', { register: () => () => {} })
  harness.services.set('connection', { requestRejection: () => undefined })
  harness.services.set('webServer', { register: value => { route = value.handler; return () => {} } })
  await options.prepare?.(temp, harness)
  const lifecycle = apply(harness.ctx, temp.config, { startPaused: options.startPaused })
  await lifecycle.ready
  return { ...temp, harness, lifecycle, get route() { return route }, cleanup: async () => { await dispose(); await temp.cleanup() } }
}

const request = (env, path) => {
  const result = { status: null, body: null }
  const done = env.route({ method: 'POST', url: path, headers: {} }, { writeHead: s => { result.status = s }, end: b => { result.body = b } })
  return { result, done }
}

test('quiesce fences management, rechecks host races, and supports repeated resume', async () => {
  const env = await pluginSetup()
  try {
    for (let n = 0; n < 3; n++) {
      let calls = 0
      assert.equal(await env.lifecycle.quiesce(() => ++calls > 1), false)
      const active = request(env, '/dsh-wechat/api/refresh'); await active.done
      assert.equal(active.result.status, 200)
      assert.equal(await env.lifecycle.quiesce(), true)
      const fenced = request(env, '/dsh-wechat/api/refresh'); await fenced.done
      assert.equal(fenced.result.status, 503)
      await env.lifecycle.resumeIngress()
    }
  } finally { await env.cleanup() }
})

test('pending interaction waterfall defers reload until its answer arrives', async () => {
  const env = await pluginSetup()
  const answer = gate()
  try {
    env.harness.emit('approval/request', { sessionId: 'unowned' }, () => answer.promise)
    assert.equal(env.lifecycle.isBusy(), true)
    assert.equal(await env.lifecycle.quiesce(), false)
    answer.resolve('allowed-once')
    await waitFor(() => !env.lifecycle.isBusy())
    assert.equal(await env.lifecycle.quiesce(), true)
  } finally { answer.resolve(); await env.cleanup() }
})

test('readiness rejects route registration failure', async () => {
  const temp = await createTempStore({ logLevel: 'silent' })
  let dispose
  const harness = createFakeHarness({ services: { webServer: { register() { throw new Error('route unavailable') } } } })
  harness.ctx.effect = body => { dispose = body() }
  const lifecycle = apply(harness.ctx, temp.config)
  try { await assert.rejects(lifecycle.ready, /route unavailable/) }
  finally { await dispose(); await temp.cleanup() }
})
import { WechatChannel } from '../vendor/dsh-wechat/lib/channel.js'
import { WechatStore } from '../vendor/dsh-wechat/lib/store.js'
import { ILinkClient } from '../vendor/dsh-wechat/lib/ilink/api.js'

test('midbatch stop retains cursor and recreated channel receives remaining messages', async () => {
  const logger = createLogger('silent'), first = gate(), entered = gate()
  let cursor = 'old', seen = new Set(), received = []
  const store = { credentialsFor: () => ({}), cursorFor: () => cursor, setCursor: async value => { cursor = value } }
  const bridge = { updateClient() {}, setConnected() {}, async handleInbound(message) {
    if (seen.has(message.id)) return
    seen.add(message.id); received.push(message.id)
    if (message.id === 1) { entered.resolve(); await first.promise }
  } }
  let polls = 0
  const createClient = () => ({ async getUpdates({ signal }) {
    if (++polls <= 2) return { msgs: [{ id: 1 }, { id: 2 }], cursor: 'new' }
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
  } })
  const options = { config: {}, botId: 'test', store, bridge, logger, createClient }
  const old = new WechatChannel(options)
  void old.start(); await entered.promise
  const stopped = old.stop(); first.resolve(); await stopped
  assert.equal(cursor, 'old'); assert.deepEqual(received, [1])
  const fresh = new WechatChannel(options)
  void fresh.start()
  await waitFor(() => cursor === 'new')
  await fresh.stop()
  assert.deepEqual(received, [1, 2])
})

test('management writes and login lifetime defer reload', async () => {
  const originalLabel = WechatStore.prototype.setBotLabel
  const originalQr = ILinkClient.prototype.getBotQrCode
  const write = gate(), login = gate()
  let writing = false, loggingIn = false
  WechatStore.prototype.setBotLabel = async function(...args) { writing = true; await write.promise; return originalLabel.apply(this, args) }
  ILinkClient.prototype.getBotQrCode = async () => { loggingIn = true; await login.promise; throw new Error('test login failure') }
  const originalStart = WechatChannel.prototype.start
  WechatChannel.prototype.start = async () => {}
  const env = await pluginSetup({ prepare: async temp => { await temp.store.saveCredentials({ botId: 'test', botToken: 'fake' }) } })
  try {
    const rename = request(env, '/dsh-wechat/api/rename?bot=test&label=testing')
    await waitFor(() => writing)
    assert.equal(env.lifecycle.isBusy(), true)
    assert.equal(await env.lifecycle.quiesce(), false)
    write.resolve(); await rename.done
    assert.equal(rename.result.status, 200)
    const add = request(env, '/dsh-wechat/api/add'); await add.done
    await waitFor(() => loggingIn)
    assert.equal(env.lifecycle.isBusy(), true)
    assert.equal(await env.lifecycle.quiesce(), false)
    login.resolve(); await waitFor(() => !env.lifecycle.isBusy())
    assert.equal(await env.lifecycle.quiesce(), true)
    const blocked = request(env, '/dsh-wechat/api/add'); await blocked.done
    assert.equal(blocked.result.status, 503)
  } finally {
    write.resolve(); login.resolve(); await env.cleanup()
    WechatStore.prototype.setBotLabel = originalLabel
    ILinkClient.prototype.getBotQrCode = originalQr
    WechatChannel.prototype.start = originalStart
  }
})

test('readiness rejects tool registration failure', async () => {
  const temp = await createTempStore({ logLevel: 'silent', qrInCard: false })
  let dispose
  const harness = createFakeHarness({ services: { tools: { register() { throw new Error('tool unavailable') } } } })
  harness.ctx.effect = body => { dispose = body() }
  const lifecycle = apply(harness.ctx, temp.config)
  try { await assert.rejects(lifecycle.ready, /tool unavailable/) }
  finally { await dispose(); await temp.cleanup() }
})

test('disposal waits for asynchronous route and tool removal', async () => {
  const temp = await createTempStore({ logLevel: 'silent' })
  const removed = gate()
  let dispose, removing = false, finished = false
  const harness = createFakeHarness({ services: { tools: { register: () => async () => { removing = true; await removed.promise } } } })
  harness.ctx.effect = body => { dispose = body() }
  const lifecycle = apply(harness.ctx, temp.config)
  await lifecycle.ready
  const disposing = dispose().then(() => { finished = true })
  try {
    await waitFor(() => removing)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(finished, false)
  } finally { removed.resolve(); await disposing; await temp.cleanup() }
})

test('aborted quiesce recreates channels before returning false and each resume uses a fresh controller', async () => {
  const originalStart = WechatChannel.prototype.start, originalStop = WechatChannel.prototype.stop
  const started = []
  let busy = false
  WechatChannel.prototype.start = async function() { started.push(this) }
  WechatChannel.prototype.stop = async function() { this.controller.abort(); busy = true }
  const env = await pluginSetup({ prepare: temp => temp.store.saveCredentials({ botId: 'test', botToken: 'fake' }) })
  try {
    for (let i = 0; i < 3; i++) {
      busy = false
      assert.equal(await env.lifecycle.quiesce(() => busy), false)
      assert.equal(started.length, i + 2)
      assert.equal(started[i].signal.aborted, true)
      assert.equal(started[i + 1].signal.aborted, false)
    }
  } finally {
    await env.cleanup()
    WechatChannel.prototype.start = originalStart; WechatChannel.prototype.stop = originalStop
  }
})

test('followed bindings restore a subscription without sending a user turn', async () => {
  const env = await pluginSetup({ prepare: async temp => {
    await temp.store.setSession('p2p:user', 'existing-session')
    await temp.store.setFollow('p2p:user', true)
  } })
  try {
    assert.equal(env.harness.agents.length, 1)
    assert.equal(env.harness.agents[0].session.id, 'existing-session')
    assert.equal(env.harness.agents[0].followups.length, 0)
    assert.equal(env.lifecycle.isBusy(), false)
  } finally { await env.cleanup() }
})

test('follow restoration skips archived bindings without creating replacement sessions', async () => {
  const temp = await createTempStore()
  const harness = createFakeHarness()
  const bridge = new WechatBridge({ ctx: harness.ctx, config: temp.config, store: temp.store, client: createFakeClient(), interactions: {}, logger: createLogger('silent') })
  await temp.store.setSession('p2p:user', 'archived-session')
  await temp.store.setFollow('p2p:user', true)
  bridge.isArchived = () => true
  try {
    await bridge.restoreFollowing()
    assert.equal(harness.agents.length, 0)
    assert.equal(temp.store.sessionFor('p2p:user'), 'archived-session')
  } finally { await bridge.disposeAll(); await temp.cleanup() }
})

test('disposal waits for a management write already admitted before its fence', async () => {
  const originalLabel = WechatStore.prototype.setBotLabel, originalStart = WechatChannel.prototype.start
  const writing = gate(), release = gate()
  WechatChannel.prototype.start = async () => {}
  WechatStore.prototype.setBotLabel = async function(...args) { writing.resolve(); await release.promise; return originalLabel.apply(this, args) }
  const env = await pluginSetup({ prepare: temp => temp.store.saveCredentials({ botId: 'test', botToken: 'fake' }) })
  let finished = false
  const rename = request(env, '/dsh-wechat/api/rename?bot=test&label=saved')
  await writing.promise
  const disposing = env.cleanup().then(() => { finished = true })
  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(finished, false)
  } finally {
    release.resolve(); await rename.done; await disposing
    WechatStore.prototype.setBotLabel = originalLabel; WechatChannel.prototype.start = originalStart
  }
})

test('paused startup exposes readiness with polling and management fenced until resumed', async () => {
  const original = WechatChannel.prototype.start
  let starts = 0
  WechatChannel.prototype.start = async () => { starts++ }
  const env = await pluginSetup({ startPaused: true, prepare: temp => temp.store.saveCredentials({ botId: 'test', botToken: 'fake' }) })
  try {
    assert.equal(starts, 0)
    assert.equal(env.lifecycle.isBusy(), false)
    const blocked = request(env, '/dsh-wechat/api/refresh'); await blocked.done
    assert.equal(blocked.result.status, 503)
    await env.lifecycle.resumeIngress()
    assert.equal(starts, 1)
    const admitted = request(env, '/dsh-wechat/api/refresh'); await admitted.done
    assert.equal(admitted.result.status, 200)
    await env.lifecycle.resumeIngress()
    assert.equal(starts, 1)
  } finally { await env.cleanup(); WechatChannel.prototype.start = original }
})

test('paused auto-login starts once on resume without blocking readiness or resume', async () => {
  const original = ILinkClient.prototype.getBotQrCode
  const release = gate()
  let logins = 0
  ILinkClient.prototype.getBotQrCode = async () => { logins++; await release.promise; throw new Error('fake login unavailable') }
  const env = await pluginSetup({ startPaused: true, config: { autoLogin: true } })
  try {
    assert.equal(logins, 0)
    await env.lifecycle.resumeIngress()
    assert.equal(logins, 1)
    assert.equal(env.lifecycle.isBusy(), true)
    release.resolve()
    await waitFor(() => !env.lifecycle.isBusy())
    await env.lifecycle.resumeIngress()
    assert.equal(logins, 1)
  } finally { release.resolve(); await env.cleanup(); ILinkClient.prototype.getBotQrCode = original }
})

test('paused ready instance routes replayed followed results through each bot transport', async () => {
  const originalSend = ILinkClient.prototype.sendText
  const sent = []
  ILinkClient.prototype.sendText = async function(message) { sent.push({ token: this.token, text: message.text }); return {} }
  const env = await pluginSetup({ startPaused: true, prepare: async temp => {
    for (const id of ['first', 'second']) {
      await temp.store.saveCredentials({ botId: id, botToken: `fake-${id}` })
      await temp.store.setSession(`p2p:${id}:user`, `session-${id}`)
      await temp.store.setFollow(`p2p:${id}:user`, true)
    }
  } })
  try {
    for (const id of ['first', 'second']) {
      const session = { id: `session-${id}` }
      env.harness.emit('session/event', session, { type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: `answer-${id}` }] } } })
      env.harness.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    }
    await waitFor(() => sent.length === 2)
    assert.deepEqual(sent, [{ token: 'fake-first', text: 'answer-first' }, { token: 'fake-second', text: 'answer-second' }])
  } finally { await env.cleanup(); ILinkClient.prototype.sendText = originalSend }
})

test('offline shared startup retains followed bindings and restores them on availability, never after disposal', async () => {
  const capabilities = { settingsManagedByDesktop: true, available: false }
  const restoring = gate(), release = gate()
  let resumes = 0
  const env = await pluginSetup({
    harness: { services: { backendCapabilities: capabilities } },
    prepare: async (temp, harness) => {
      await temp.store.setSession('p2p:user', 'existing')
      await temp.store.setFollow('p2p:user', true)
      const resume = harness.registry.resume.bind(harness.registry)
      harness.registry.resume = async args => { resumes++; if (!capabilities.available) throw new Error('desktop offline'); restoring.resolve(); await release.promise; return resume(args) }
    },
  })
  try {
    assert.equal(resumes, 0)
    assert.equal(env.lifecycle.isBusy(), false)
    capabilities.available = true
    env.harness.emit('backend/available')
    await restoring.promise
    assert.equal(env.lifecycle.isBusy(), true)
    assert.equal(await env.lifecycle.quiesce(), false)
    release.resolve()
    await waitFor(() => env.harness.agents.length === 1)
    await waitFor(() => !env.lifecycle.isBusy())
    assert.equal(env.harness.agents[0].session.id, 'existing')
    assert.equal(env.harness.agents[0].followups.length, 0)
    assert.equal(env.store.sessionFor('p2p:user'), 'existing')
  } finally { release.resolve(); await env.cleanup() }
  env.harness.emit('backend/available')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(resumes, 1)
})

test('one missing followed chat logs an error without blocking healthy subscriptions or changing bindings', async () => {
  const env = await pluginSetup({ prepare: async (temp, harness) => {
    for (const id of ['missing', 'healthy']) {
      await temp.store.setSession(`p2p:${id}`, id)
      await temp.store.setFollow(`p2p:${id}`, true)
    }
    const resume = harness.registry.resume.bind(harness.registry)
    harness.registry.resume = args => args.resumeSessionId === 'missing' ? Promise.reject(new Error('chat missing')) : resume(args)
  } })
  try {
    assert.deepEqual(env.harness.agents.map(a => a.session.id), ['healthy'])
    assert.equal(env.store.sessionFor('p2p:missing'), 'missing')
    // The plugin store has its own snapshot; its public error route exposes failures.
    let body
    await env.route({ method: 'GET', url: '/dsh-wechat/api/errors', headers: {} }, { writeHead() {}, end(value) { body = JSON.parse(value) } })
    assert.ok(body.entries.some(entry => JSON.stringify(entry).includes('chat missing')))
  } finally { await env.cleanup() }
})

test('availability during boot does not duplicate restores and restoring stays busy through resume', async () => {
  const release = gate(), entered = gate()
  let resumes = 0, harnessRef
  const setup = pluginSetup({ prepare: async (temp, harness) => {
    harnessRef = harness
    await temp.store.setSession('p2p:user', 'existing')
    await temp.store.setFollow('p2p:user', true)
    const resume = harness.registry.resume.bind(harness.registry)
    harness.registry.resume = async args => { resumes++; entered.resolve(); await release.promise; return resume(args) }
  } })
  await entered.promise
  harnessRef.emit('backend/available')
  harnessRef.emit('backend/available')
  release.resolve()
  const env = await setup
  try {
    await waitFor(() => !env.lifecycle.isBusy())
    assert.equal(resumes, 1)
    env.harness.emit('backend/available')
    await waitFor(() => !env.lifecycle.isBusy())
    assert.equal(resumes, 1)
  } finally { await env.cleanup() }
})
