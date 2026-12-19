import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'
import { setImmediate as tick } from 'node:timers/promises'
import { createContext } from '../host/context.mjs'
import { CodexHost } from '../host/codex-host.mjs'
import { WechatBridge } from '../vendor/dsh-wechat/lib/bridge.js'
import { InteractionRouter } from '../vendor/dsh-wechat/lib/approval.js'
import { createLogger } from '../vendor/dsh-wechat/lib/log.js'
import { createTempStore, createFakeClient, inboundMessage } from '../vendor/dsh-wechat/test/helpers.mjs'

const key = 'p2p:user@im.wechat'

// Real store, host, interactions, inbound parsing and delivery. Only I/O peers are synthetic.
async function setup(t, options = {}) {
  const temp = await createTempStore({ accessPolicy: 'open', typing: false, chunkDelayMs: 0, ...options.config })
  const { store, config, dir } = temp
  const projects = ['课件', '演示', '研究', '研究'].map((title, i) => ({
    id: 'p' + i, nativeProjectId: 'p' + i, path: path.join(dir, 'dir' + i), title,
  }))
  for (const p of projects) await mkdir(p.path)
  const root = projects[3].path
  const chats = ['数据核对', '实验报告', '旧项目'].map((title, i) => ({
    title, id: 'chat' + i, createdAt: 100 - i, cwd: i === 2 ? projects[1].path : root,
  }))
  const catalog = {
    listWorkspaces: () => projects,
    threads: ({ archived = false } = {}) => chats.filter(c => !!c.archived === archived),
    findNativeProject: (cwd,projectId) => {
      const rows = projects.filter(p=>p.path===cwd && (projectId===undefined||p.nativeProjectId===projectId))
      if(rows.length>1)throw Error('ambiguous native root')
      if(!rows.length && projectId!==undefined)throw Error('stale selection')
      return rows[0]
    },
    readMessages: () => [],
  }
  const calls = []
  const rpc = {
    ownsBackend: false, reconnecting: options.offline, generation: 1, close: async () => {},
    subscribe: async id => calls.push(['subscribe', id]),
    async request(method, params) {
      calls.push([method, params])
      if (method === 'thread/start') return { thread: { id: 'created', cwd: params.cwd, projectId:params.projectId } }
      if (method === 'thread/read') return { thread: chats.find(c => c.id === params.threadId) }
      if (method === 'turn/start') return { turn: { id: 'native-turn' } }
      return {}
    },
  }
  const ctx = createContext()
  const host = new CodexHost(ctx, { catalog, rpc, stateDir: dir })
  const client = createFakeClient()
  const logger = createLogger('silent')
  const interactions = new InteractionRouter({
    config, logger, send: (k, text) => bridge.deliver(k, text),
    conversationOf: id => bridge.conversationForSession(id),
    ownsInteraction: id => bridge.isDrivingTurn(id),
  })
  const bridge = new WechatBridge({ctx, config, store, client, logger, interactions})
  ctx.on('session/event', (s, e) => bridge.onSessionEvent(s, e))
  ctx.on('agent/assistant-stream', e => bridge.onAgentStream(e))
  store.state.workspaces = { [key]: projects[1].path }
  store.state.welcomed = { [key]: 'test' }
  let id = 0
  async function send(text, extra = {}) {
    const start = client.sent.length
    await bridge.handleInbound(inboundMessage({ id: ++id, text, ...extra }))
    await tick()
    await bridge.drain()
    return client.sent.slice(start).map(s => s.text).join('\n')
  }
  t.after(async () => {
    interactions.dispose()
    await bridge.disposeAll()
    await host.close()
    await bridge.drain()
    await ctx.dispose()
    await temp.cleanup()
  })
  return { ...temp, host, ctx, calls, client, projects, chats, root, send, bridge, interactions }
}

for (const offline of [false, true]) {
  for (const phrase of ['切换到4，有哪些聊天', '切换到项目4', '切到４，看看有哪些聊天？', '请切换到第四个项目', '切换到 4']) {
    test(`${phrase} selects the displayed root without work, offline=${offline}`, async t => {
      const { send, calls, store, root } = await setup(t, { offline })
      await send('有哪些项目')
      const reply = await send(phrase)
      assert.deepEqual(calls, [])
      assert.equal(store.state.workspaces[key], root)
      assert.match(reply, /已选|已切换/)
      if (offline) assert.match(reply, /桌面.*(离线|未连接|未就绪)/)
      if (phrase.includes('聊天')) {
        assert.match(reply, /实验报告/)
        assert.doesNotMatch(reply, /旧项目/)
      }
    })
  }
}

test('identically titled projects require a choice, without exposing private paths', async t => {
  const { send, store, projects, dir, calls } = await setup(t)
  const list = await send('有哪些项目')
  assert.ok(!list.includes(dir))
  assert.match(list, /dir2/)
  assert.match(list, /dir3/)
  assert.match(await send('切换到 研究'), /同名|重名|多个/)
  assert.equal(store.state.workspaces[key], projects[1].path)
  assert.deepEqual(calls, [])
})

test('reordered project and chat menus preserve what the user saw', async t => {
  const { send, store, projects, chats, calls, root } = await setup(t)
  await send('有哪些项目')
  projects.reverse()
  await send('切换到 4')
  assert.equal(store.state.workspaces[key], root)
  const menu = await send('有哪些聊天')
  assert.match(menu, /2[.、] 实验报告/)
  chats[1].createdAt = 200
  await send('继续第二个')
  assert.equal(store.sessionFor(key), 'chat1')
  assert.deepEqual(calls, [])
})

test('a removed project or archived chat cannot be replaced by a new occupant', async t => {
  const { send, store, projects, chats } = await setup(t)
  await send('有哪些项目')
  const last = projects[3]
  projects[3] = { ...last, id: 'replacement', nativeProjectId: 'replacement' }
  assert.match(await send('切换到 4'), /变化|失效|刷新|重新/)
  assert.equal(store.state.workspaces[key], projects[1].path)
  projects[3] = last
  await send('有哪些项目')
  await send('切换到4，有哪些聊天')
  chats[0].archived = true
  assert.match(await send('继续聊天 1'), /变化|失效|刷新|重新|归档/)
  assert.equal(store.sessionFor(key), undefined)
})

test('numbers require a recent menu for the same user, even via compatibility commands', async t => {
  const { send, store, calls, projects } = await setup(t)
  assert.match(await send('切换到4'), /有哪些项目/)
  await send('有哪些项目')
  assert.match(await send('/workspace 4', { userId: 'another' }), /有哪些项目/)
  assert.match(await send('切到99'), /序号|范围/)
  assert.equal(store.state.workspaces[key], projects[1].path)
  assert.deepEqual(calls, [])
})

test('navigation cannot become a chained task, a path registration or an approval', async t => {
  const { send, calls, store, projects } = await setup(t)
  await send('有哪些项目')
  for (const phrase of ['切换到4，然后删除文件', '切换到4并执行测试', '配置项目，研究，然后执行', '切换到', '切换到 ' + projects[0].path, '允许']) {
    assert.match(await send(phrase), /先|未|单独|请|没有/)
  }
  assert.deepEqual(calls, [])
  assert.equal(store.state.workspaces[key], projects[1].path)
})

test('legitimate task about switching is forwarded once with original wording', async t => {
  const { send, calls } = await setup(t)
  const text = '请分析项目4为什么切换失败'
  await send(text)
  assert.equal(calls.filter(([method]) => method === 'turn/start').length, 1)
  assert.equal(calls.find(([method]) => method === 'turn/start')[1].input[0].text, text)
})

test('short progress questions after history selection stay local and preserve the binding', async t => {
  const {send, calls, host, store} = await setup(t)
  await send('有哪些项目')
  await send('切换到4，有哪些聊天')
  await send('继续第二个')
  for (const question of [
    '进度怎样样', '进度怎样', '进度怎么样样？', '进度怎么样', '进度呢', '进度咋样了',
    '现在进度如何？', '目前任务进度到哪一步了', '帮我看看任务进度', '请查看当前进度',
    '查一下进度', '进度 怎么 样？', '任务状态', '当前进展如何',
  ]) {
    const status = await send(question)
    assert.deepEqual(calls, [], question)
    assert.match(status, /聊天 · 实验报告/, question)
    assert.match(status, /排队 0/, question)
    assert.equal(store.sessionFor(key), 'chat1')
    assert.equal(host.live.size, 0)
  }
})

test('progress questions cannot start or enqueue a second task, even with a trailing action', async t => {
  const {send, calls, host, store, bridge} = await setup(t)
  await send('分析当前项目')
  const before = calls.length
  assert.match(await send('进度怎样样'), /微信任务运行中.*排队 0/)
  for (const text of ['进度怎么样，然后执行测试', '进度如何？允许', '进度咋样了\n停止任务']) {
    assert.match(await send(text), /单独发送/, text)
  }
  assert.equal(calls.length, before)
  assert.equal(host.live.get(store.sessionFor(key)).queue.length, 0)
  assert.equal((await bridge.describeConversation(key)).runningTurns, 1)
})

for (const text of ['请帮我改进度条的样式', '根据周报分析任务进度怎么样', '解释“进度怎样”的含义', '概括之前的讨论，不调用工具，不修改文件']) {
  test('ordinary work is forwarded exactly once without rewriting: '+text, async t => {
    const {send, calls} = await setup(t)
    await send(text)
    const turns = calls.filter(([m]) => m === 'turn/start')
    assert.equal(turns.length, 1)
    assert.equal(turns[0][1].input[0].text, text)
  })
}

test('reselecting a project is a no-op; changing it clears chat, recap and follow together', async t => {
  const { send, store, root } = await setup(t)
  await store.setSession(key, 'chat2')
  await store.setFollow(key, true)
  await store.setPendingSwitch(key, {sessionId: 'chat2'})
  await send('有哪些项目')
  await send('切换到 2')
  assert.equal(store.sessionFor(key), 'chat2')
  assert.equal(store.isFollowing(key), true)
  await send('切换到 4')
  const disk = JSON.parse(await readFile(store.paths.state, 'utf8'))
  assert.equal(disk.workspaces[key], root)
  assert.equal(disk.sessions[key], undefined)
  assert.equal(disk.pendingSwitch?.[key], undefined)
  assert.equal(disk.follow?.[key], undefined)
})

test('state write failure never confirms a switch or discards the previous binding', async t => {
  const { send, store, projects, dir } = await setup(t)
  await store.setSession(key, 'chat2')
  await send('有哪些项目')
  const original = store.paths.state
  // The parent is an existing regular file, even on a machine with admin rights.
  store.paths.state = path.join(original, 'unwritable.json')
  try {
    assert.match(await send('切换到 4'), /保存失败|未切换/)
    assert.equal(store.state.workspaces[key], projects[1].path)
    assert.equal(store.sessionFor(key), 'chat2')
  } finally { store.paths.state = original }
})

test('project switch and new chat cannot silently discard active work', async t => {
  const { send, store, projects, calls } = await setup(t)
  await send('分析当前项目')
  const active = store.sessionFor(key)
  await send('有哪些项目')
  for (const phrase of ['切换到 4', '/new', '/session new']) {
    assert.match(await send(phrase), /运行|停止|等待|进行中/)
    assert.equal(store.sessionFor(key), active)
    assert.equal(store.state.workspaces[key], projects[1].path)
  }
  assert.equal(calls.filter(([name]) => name === 'turn/start').length, 1)
})

test('a partially delivered menu invalidates even the old choices', async t => {
  const { send, store, projects, client } = await setup(t, { config: {chunkChars: 200} })
  for (const p of projects) p.title += '主题'.repeat(40)
  await send('有哪些项目')
  const original = client.sendText
  let sent = 0
  client.sendText = async payload => {
    if (++sent === 2) throw Object.assign(Error('ret=-14'), {ret:-14})
    return original(payload)
  }
  await send('有哪些项目')
  assert.ok(sent > 1)
  client.sendText = original
  assert.match(await send('切换到 4'), /有哪些项目/)
  assert.equal(store.state.workspaces[key], projects[1].path)
})

test('project and chat enumeration use a bounded number of catalog reads', async t => {
  const { host, send } = await setup(t)
  const read = host.catalog.threads
  let count = 0
  host.catalog.threads = options => { count++; return read(options) }
  await send('有哪些项目')
  assert.ok(count <= 2, 'project reads ' + count)
  count = 0
  await send('有哪些聊天')
  assert.ok(count <= 3, 'chat reads ' + count)
})

test('only direct text can approve; a question cannot consume status or stop', async t => {
  const { send, host, interactions, store, calls } = await setup(t)
  await send('分析当前项目')
  const agent = host.live.get(store.sessionFor(key))
  const approval = interactions.handleApproval({agent, toolName:'test', reason:'demo'}, async () => 'unavailable')
  await tick()
  await send('', {items: [{type:1,text_item:{text:'允许'},ref_msg:{message_item:{}}}]})
  assert.equal(interactions.waitingCount(key), 1)
  await send('拒绝')
  assert.equal(await approval, 'rejected')
  const answer = interactions.handleQuestions({agent,questions:[{id:'q',question:'理由？'}]}, async () => ({}))
  answer.catch(() => {})
  await tick()
  assert.match(await send('进度怎么样'), /运行/)
  assert.equal(interactions.waitingCount(key), 1)
  await send('停止任务')
  assert.ok(calls.some(([m]) => m === 'bridge/cancelTurn'))
  assert.equal(interactions.waitingCount(key), 1)
  await send('一个回答')
  assert.equal((await answer).answers[0].custom, '一个回答')
})

test('a refused followup cannot leave a phantom pending turn behind', async t => {
  const { send, host, bridge, store } = await setup(t)
  await send('分析当前项目')
  const agent = host.live.get(store.sessionFor(key))
  agent.queue.push(...Array(50).fill({}))
  assert.match(await send('再分析一次'), /未排队|未提交|没有排队/)
  assert.equal((await bridge.describeConversation(key)).runningTurns, 1)
  assert.equal(agent.queue.length, 50)
})

async function item(host, id, turnId = 'native-turn', type = 'mcpToolCall') {
  const threadId = [...host.live.values()][0].id
  await host.onEvent({method: 'item/started', params: {
    threadId: host.saved[threadId].nativeId, turnId, item: {id,type},
  }})
  await tick()
}

test('brief progress coalesces tools; verbose still deduplicates the same item', async t => {
  for (const mode of ['brief', 'verbose']) {
    const { send, host, bridge, client } = await setup(t, { config: {progress: mode} })
    await send('分析当前项目')
    for (const id of ['tool1','tool1','tool2','tool3']) await item(host, id)
    await bridge.drain()
    assert.equal(client.sent.length, mode === 'brief' ? 1 : 3, mode)
    assert.ok(client.sent.every(s => s.text === '🔧 使用工具'))
  }
})

test('native command progress exposes no placeholder or arguments and identifies later queued messages', async t => {
  const {send, host, client, bridge, store} = await setup(t)
  await send('列出目录里的文件')
  await send('请概括上面的讨论')
  await send('只使用聊天记录简要回答')
  assert.match(await send('进度怎么样'), /微信任务运行中.*排队 2/)
  const threadId = host.saved[store.sessionFor(key)].nativeId
  await host.onEvent({method: 'item/started', params: {
    threadId, turnId:'native-turn', item:{id:'cmd', type:'commandExecution', command:'hidden-argument'},
  }})
  await tick()
  await bridge.drain()
  const updates = client.sent.filter(s => s.text.includes('运行命令'))
  assert.equal(updates.length, 1)
  assert.doesNotMatch(updates[0].text, /\{\}|hidden-argument|概括|聊天记录/)
  assert.match(updates[0].text, /2 条.*排队/)
})

test('another client’s active turn never publishes progress into a queued WeChat turn', async t => {
  const { send, host, client, bridge, store } = await setup(t)
  await store.setSession(key, 'chat2')
  const {agent} = await host.resume({resumeSessionId:'chat2'})
  host.observeTurn(agent, 'desktop-turn')
  await tick()
  await send('排队分析')
  await item(host, 'other-call', 'desktop-turn')
  await bridge.drain()
  assert.equal(client.sent.length, 0)
  await host.onEvent({method:'turn/completed', params:{threadId:'chat2',turn:{id:'desktop-turn',status:'completed'}}})
  await tick()
  await item(host, 'own-call')
  await bridge.drain()
  assert.equal(client.sent.length, 1)
})

test('a mismatched saved project and thread fail closed before any native operation', async t => {
  const {send, calls, store} = await setup(t)
  await store.setSession(key, 'chat0')
  assert.match(await send('分析一下'), /不一致|不匹配|重新选择/)
  assert.deepEqual(calls, [])
})

test('without a selected project multiple roots must not silently choose the first', async t => {
  const {send, calls, store} = await setup(t)
  delete store.state.workspaces[key]
  assert.match(await send('整理文件'), /先选择|先选项目/)
  assert.deepEqual(calls, [])
})

test('disconnect releases only the queued requests that the host discarded, without replay', async t => {
  const { send, host, calls, bridge, client, store } = await setup(t)
  await send('分析当前项目')
  await send('请继续')
  await send('再查一次')
  assert.equal((await bridge.describeConversation(key)).runningTurns, 3)
  host.suspendShared()
  await tick()
  await bridge.drain()
  assert.equal((await bridge.describeConversation(key)).runningTurns, 0)
  assert.match(client.sent.map(x => x.text).join(' '), /2 条.*未提交/)
  assert.equal(calls.filter(([name]) => name === 'turn/start').length, 1)
  await send('有哪些项目')
  await send('切换到 4')
  assert.equal(store.sessionFor(key), undefined)
})

test('a desktop turn requires an explicit target to stop; completion arrives only at native end', async t => {
  const { host, calls, store, send } = await setup(t)
  await store.setSession(key, 'chat2')
  const { agent } = await host.resume({resumeSessionId:'chat2'})
  host.observeTurn(agent,'native-desktop')
  const prompt = await send('停止任务')
  assert.match(prompt, /停止桌面任务/)
  assert.ok(!calls.some(([m]) => m === 'bridge/cancelTurn'))
  assert.match(await send('停止桌面任务'), /已请求停止/)
  assert.deepEqual(calls.find(([m]) => m === 'bridge/cancelTurn')[1], {threadId:'chat2',turnId:'native-desktop'})
  assert.match(await send('进度怎么样'), /已请求停止/)
})

test('following a desktop task while WeChat is queued delivers distinct labelled results', async t => {
  const { host, store, bridge, client, send } = await setup(t)
  await store.setSession(key, 'chat2')
  await store.setFollow(key, true)
  const { agent } = await host.resume({resumeSessionId:'chat2'})
  host.observeTurn(agent,'desktop')
  await send('这是下一条任务')
  for (const [turnId, text] of [['desktop','外部结果'],['native-turn','微信结果']]) {
    await host.onEvent({method:'item/completed',params:{threadId:'chat2',turnId,item:{id:turnId+'-item',type:'agentMessage',text}}})
    await host.onEvent({method:'turn/completed',params:{threadId:'chat2',turn:{id:turnId,status:'completed'}}})
    await tick()
    await bridge.drain()
  }
  assert.equal(client.sent.length, 2)
  assert.match(client.sent[0].text,/桌面.*外部结果/s)
  assert.equal(client.sent[1].text,'微信结果')
})

test('explicit read-only analysis checks actual shared policy immediately before starting', async t => {
  for (const policy of [null, 'workspaceWrite', 'readOnly']) {
    const { host, calls, send, store } = await setup(t)
    await store.setSession(key, 'chat2')
    const original = host.rpc.request
    host.rpc.request = async (name, params) => {
      if (name !== 'bridge/getSettings') return original(name, params)
      return {threadSettings:policy && {sandboxPolicy:{type:policy},approvalPolicy:'on-request'}}
    }
    const reply = await send('请严格只读分析当前项目')
    assert.equal(calls.filter(([m]) => m === 'turn/start').length, policy === 'readOnly' ? 1 : 0)
    if (policy !== 'readOnly') assert.match(reply, /只读.*未提交|未提交.*只读/)
    assert.ok(!calls.some(([m]) => m === 'thread/settings/update'))
  }
})

test('project id replacement between enqueue and dispatch prevents a queued task', async t => {
  const {host, calls, send, store, projects, bridge, client} = await setup(t)
  await send('有哪些项目')
  await send('切换到4，有哪些聊天')
  await send('继续聊天 1')
  await send('分析当前聊天')
  await send('检查代码')
  projects[3].nativeProjectId = 'other'
  await host.onEvent({method:'turn/completed',params:{threadId:'chat0',turn:{id:'native-turn',status:'completed'}}})
  await tick()
  await bridge.drain()
  assert.equal(calls.filter(([m]) => m === 'turn/start').length, 1)
  assert.equal(store.sessionFor(key),'chat0')
  assert.match(client.sent.at(-1).text,/未提交|重新选择/)
})

test('a stale menu, a literal ordinal title and a changed root all require a fresh decision', async t => {
  const { projects, store, send } = await setup(t)
  projects[0].title = '项目4'
  await send('有哪些项目')
  assert.match(await send('切换到项目4'), /歧义/)
  assert.equal(store.state.workspaces[key], projects[1].path)
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  t.mock.timers.tick(301000)
  assert.match(await send('切换到 4'), /有哪些项目/)
  assert.equal(store.state.workspaces[key], projects[1].path)
  await send('有哪些项目')
  projects[3].path = projects[0].path
  assert.match(await send('切换到 4'), /变化|重新/)
})

test('a listed item can be referenced naturally, while unrelated task language stays untouched', async t => {
  const {send, store, calls, root} = await setup(t)
  await send('项目列表')
  assert.match(await send('切换到4看看有哪些聊天'), /实验报告/)
  assert.equal(store.state.workspaces[key],root)
  await send('继续第2个聊天')
  assert.equal(store.sessionFor(key),'chat1')
  assert.deepEqual(calls, [])
  const text = '请解释“切换到项目4”这个功能'
  await send(text)
  assert.equal(calls.find(([m])=>m==='turn/start')[1].input[0].text, text)
})

test('session selection conflicts leave both bindings in place', async t => {
  const {send,store} = await setup(t)
  await send('有哪些项目')
  await send('切换到4，有哪些聊天')
  await store.setSession('p2p:someone','chat1')
  assert.match(await send('继续聊天 2'),/其他微信会话/)
  assert.equal(store.sessionFor(key),undefined)
  assert.equal(store.sessionFor('p2p:someone'),'chat1')
})

test('the help and permission messages explain the actual modes', async t => {
  const {send} = await setup(t)
  assert.match(await send('/help'),/切换到4，有哪些聊天/)
  const permission = await send('/permission')
  assert.match(permission,/共享.*桌面/)
  assert.doesNotMatch(permission,/工作区（默认）/)
})

test('invalid project and conversation requests stay local, including registration and follow', async t => {
  const { send, calls, projects, store } = await setup(t)
  await send('有哪些项目')
  for (const phrase of ['切换到4，帮我修改项目', '切换到项目 4 再执行脚本', '继续聊天，删除旧文件', '切换', '切换项目', '切换到4\n执行测试', '把后续结果发给我']) {
    assert.match(await send(phrase), /请|未|先/)
    assert.equal(store.state.workspaces[key], projects[1].path)
    assert.equal(store.sessionFor(key), undefined)
    assert.deepEqual(calls, [])
  }
})

test('selecting the same project via registration preserves the current chat', async t => {
  const {send,store,projects,host,calls} = await setup(t)
  await store.setSession(key,'chat2')
  host.desktopProjects={registerWorkspace:async cwd=>({...projects[1],path:cwd})}
  assert.match(await send('添加项目 "'+projects[1].path+'" 演示'),/保持/)
  assert.equal(store.sessionFor(key),'chat2')
  assert.deepEqual(calls,[])
})

test('explicit numeric selection can resolve a project with a digit-like title', async t => {
  const {send,projects,store} = await setup(t)
  projects[0].title='项目4'
  await send('有哪些项目')
  assert.match(await send('切换到项目4'),/歧义/)
  assert.match(await send('切换到第4个'),/已选/)
  assert.equal(store.state.workspaces[key],projects[3].path)
})

test('chat selection rejects an untrusted stale project menu even if the path remains', async t => {
  const {send,projects,store} = await setup(t)
  await send('有哪些项目')
  await send('切换到4，有哪些聊天')
  projects[3].nativeProjectId='new-project'
  assert.match(await send('继续聊天 1'),/重新选择项目|有效列表/)
  assert.match(await send('继续聊天 数据核对'),/重新选择项目/)
  assert.equal(store.sessionFor(key),undefined)
})

test('queued work stays isolated when the desktop receives an explicit stop target', async t => {
  const {host,send,calls,store} = await setup(t)
  await store.setSession(key,'chat2')
  const {agent} = await host.resume({resumeSessionId:'chat2'})
  host.observeTurn(agent,'native-external')
  await send('这是微信排队任务')
  assert.match(await send('停止桌面任务'),/排队/)
  assert.equal(agent.queue.length,1)
  assert.ok(!calls.some(([m])=>m==='bridge/cancelTurn'))
})

test('native response with a different thread id cannot receive this task', async t => {
  const {send,calls,host,store} = await setup(t)
  await store.setSession(key,'chat2')
  const original=host.rpc.request
  host.rpc.request=async (name,args)=>{
    const result=await original(name,args)
    if(name==='thread/read')return {thread:{...result.thread,id:'wrong'}}
    return result
  }
  await send('处理当前任务')
  assert.ok(!calls.some(([m])=>m==='turn/start'))
  assert.equal(store.sessionFor(key),'chat2')
})

test('after a binding change, stale unscoped numbers cannot become approvals or tasks', async t => {
  const {send,store,calls} = await setup(t)
  await send('有哪些项目')
  await send('切换到4，有哪些聊天')
  await send('继续聊天 1')
  await send('有哪些项目')
  await send('切换到 2')
  assert.match(await send('2'),/序号|选择|请/)
  assert.equal(store.sessionFor(key),undefined)
  assert.deepEqual(calls,[])
})

test('checked host and package declare one 0.9 preview version', async () => {
  const {VERSION} = await import('../host/main.mjs')
  const json = async file => JSON.parse(await readFile(new URL('../'+file, import.meta.url),'utf8'))
  const lock=await json('package-lock.json')
  assert.equal(VERSION,'0.9.2')
  assert.equal((await json('package.json')).version,VERSION)
  assert.equal(lock.version,VERSION)
  assert.equal(lock.packages[''].version,VERSION)
})

test('switch, list and bind against a real read-only SQLite catalog with two identical titles', async t => {
  const {DatabaseSync} = await import('node:sqlite')
  const {CodexCatalog} = await import('../host/catalog.mjs')
  const {dir, host, root, projects, send, calls, store} = await setup(t, {offline:true})
  const codexHome = path.join(dir, 'synthetic-catalog')
  await mkdir(codexHome)
  const file = path.join(codexHome, 'state_5.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.exec(`CREATE TABLE projects(id TEXT,name TEXT);
      CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER);
      CREATE TABLE threads(id TEXT,cwd TEXT,title TEXT,created_at INTEGER,updated_at INTEGER,
        archived INTEGER,source TEXT,agent_path TEXT,rollout_path TEXT,project_id TEXT);`)
    for (const [i,p] of projects.entries()) {
      db.prepare('INSERT INTO projects VALUES (?,?)').run(p.id, i < 2 ? 'demo'+i : '研究')
      db.prepare('INSERT INTO project_roots VALUES (?,?,0)').run(p.id,p.path)
    }
    for (const [id, title, archived, agent, p] of [
      ['first','新记录',0,'/root',3],['hidden','归档记录',1,'/root',3],
      ['sub','子任务',0,'/root/child',3],['other','同名项目记录',0,'/root',2],
    ]) db.prepare('INSERT INTO threads VALUES (?,?,?,1,2,?,?,?,?,?)')
      .run(id,projects[p].path,title,archived,'desktop',agent,'sessions/'+id+'.jsonl',projects[p].id)
  } finally { db.close() }
  const before=await readFile(file)
  host.catalog=new CodexCatalog({codexHome,stateDir:path.join(dir,'app')})
  await send('有哪些项目')
  const list=await send('切换到4，有哪些聊天')
  assert.match(list,/新记录/)
  assert.doesNotMatch(list,/子任务|归档记录|同名项目记录/)
  assert.equal(store.state.workspaces[key],root)
  await send('继续聊天1')
  assert.equal(store.sessionFor(key),'first')
  assert.deepEqual(calls,[])
  assert.deepEqual(await readFile(file),before)
})

test('cancel only the waiting WeChat messages, keeping the active task alive', async t => {
  const {bridge, host, calls, send, store} = await setup(t)
  await send('工作任务')
  await send('排队工作')
  assert.match(await send('取消排队'),/1 条.*未提交/)
  assert.equal(host.live.get(store.sessionFor(key)).active.nativeId,'native-turn')
  assert.equal((await bridge.describeConversation(key)).runningTurns,1)
  assert.ok(!calls.some(([m])=>m==='bridge/cancelTurn'))
})

test('page cancellation does not leave unsubmitted WeChat turns stuck', async t => {
  const {bridge, host, send, store} = await setup(t)
  await send('工作任务')
  await send('排队工作')
  await host.live.get(store.sessionFor(key)).cancel()
  await tick()
  await bridge.drain()
  assert.equal((await bridge.describeConversation(key)).runningTurns,1)
})

test('an existing chat may be selected by exact title, including a Chinese number in prose', async t => {
  const {send,store,chats,calls}=await setup(t)
  chats[0].title='第一个实验结果'
  await send('有哪些项目')
  await send('切换到4')
  await send('继续聊天 第一个实验结果')
  assert.equal(store.sessionFor(key),'chat0')
  assert.deepEqual(calls,[])
})

test('project and chat ordinals cannot cross-select each other', async t => {
  const {send, store, root, calls} = await setup(t)
  await send('有哪些项目')
  await send('切换到4，有哪些聊天')
  await send('切换到第2个聊天')
  assert.equal(store.state.workspaces[key],root)
  assert.equal(store.sessionFor(key),'chat1')
  await send('有哪些聊天')
  await send('切换到聊天1')
  assert.equal(store.state.workspaces[key],root)
  assert.equal(store.sessionFor(key),'chat0')
  assert.deepEqual(calls,[])
})

test('explicit project choices never borrow a chat index or submit a compound command', async t => {
  const {send, store, projects, calls} = await setup(t)
  await send('有哪些项目')
  await send('选择第四个项目')
  assert.equal(store.state.workspaces[key],projects[3].path)
  await send('有哪些聊天')
  assert.match(await send('继续第二个，然后执行测试'), /单独|请/)
  assert.equal(store.sessionFor(key),undefined)
  assert.deepEqual(calls,[])
})

test('phone menus shorten titles, date updates and keep the exact selected chat', async t => {
  const {send, projects, chats, store, calls} = await setup(t)
  const title = '请帮我分析一份换行\n' + '长标题'.repeat(36) + '最后五个字'
  projects[2].title = projects[3].title = '长项目名称'.repeat(15)
  chats[1].title = title
  chats[1].updatedAt = new Date(2025,4,11,12,34).getTime()/1000
  delete chats[0].createdAt
  await send('有哪些项目')
  const menu = await send('切换到4，有哪些聊天')
  assert.match(menu,/1\. .*分析.*….*最后五个字.*2025-05-11 12:34/)
  assert.match(menu,/2\. 数据核对.*时间未知/)
  assert.ok(menu.length < 190, menu)
  assert.ok((await send('继续第一个')).length < 110)
  assert.equal(store.sessionFor(key),'chat1')
  const status = await send('进度怎么样')
  assert.ok(status.length < 115 && status.split('\n').length <= 4,status)
  assert.match(status,/同名 2/)
  assert.match(status,/已选.*发需求/)
  assert.match(status,/权限待同步/)
  assert.doesNotMatch(status,/尚未接入|未知（/)
  assert.ok((await send('详细状态')).includes('长标题'.repeat(20)))
  assert.deepEqual(calls,[])
})

test('timestamps also work for milliseconds, with creation marked as fallback', async t => {
  const {send, chats, calls} = await setup(t)
  chats[2].updatedAt = new Date(2025,5,7,15,32).getTime()
  assert.match(await send('有哪些聊天'),/旧项目.*2025-06-07 15:32/)
  delete chats[2].updatedAt
  chats[2].createdAt = new Date(2025,5,7,13,20).getTime()
  assert.match(await send('有哪些聊天'),/旧项目.*创建.*2025-06-07 13:20/)
  assert.deepEqual(calls,[])
})

test('one-time file consent shows the real action, scoped full arguments and no model work for details', async t => {
  const {send, host, ctx, calls, client, interactions} = await setup(t)
  ctx.on('approval/request', req => interactions.handleApproval(req, async () => 'unavailable'))
  await send('生成结果并作为附件发送')
  const file = 'C:\\example\\测试结果.md'
  const params = {threadId:'created', turnId:'native-turn', serverName:'codex_wechat_desktop',
    mode:'form', requestedSchema:{type:'object',properties:{}}, _meta:{
      codex_approval_kind:'mcp_tool_call',tool_name:'wechat_send_file',
      tool_params:{path:file,caption:'完整说明'},tool_params_display:'TRUNCATED'}}
  const pending = host.onRequest('mcpServer/elicitation/request',params,84)
  await tick()
  await tick()
  const prompt = client.sent.at(-1)?.text || ''
  assert.match(prompt,/发送文件.*当前微信/)
  assert.ok(prompt.includes(file))
  assert.match(prompt,/完整说明/)
  assert.match(prompt,/查看完整参数/)
  assert.doesNotMatch(prompt,/TRUNCATED|"arguments"|原生工具调用/)
  const other = await send('查看完整参数',{userId:'another@im.wechat'})
  assert.doesNotMatch(other,/测试结果/)
  const details = await send('查看完整参数')
  assert.ok(details.includes(JSON.stringify(file)))
  assert.match(details,/"server": "codex_wechat_desktop"/)
  assert.equal(interactions.waitingCount(key),1)
  await send('允许')
  assert.deepEqual(await pending,{action:'accept',content:{}})
  assert.doesNotMatch(await send('查看完整参数'),/测试结果/)
  assert.equal(calls.filter(c=>c[0]==='turn/start').length,1)
})

test('other native tools cannot pretend to be the file sender or omit extra arguments', async t => {
  const {send,host,ctx} = await setup(t)
  let preview
  ctx.on('approval/request', req=>{preview=req.operation ?? req.reason;return 'rejected'})
  await send('测试')
  const params={threadId:'created',turnId:'native-turn',serverName:'other',mode:'form',
    requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',
      tool_name:'wechat_send_file',tool_params:{path:'a.md',target:{user:'other-user'}}}}
  await host.onRequest('mcpServer/elicitation/request',params,85)
  assert.doesNotMatch(preview,/发送文件到当前微信/)
  assert.match(preview,/other-user/)
  params.serverName='codex_wechat_desktop'
  await host.onRequest('mcpServer/elicitation/request',params,86)
  assert.doesNotMatch(preview,/发送文件到当前微信/)
  assert.match(preview,/other-user/)
})

function upload(name = '样本.txt') {
  return {type:4,file_item:{file_name:name,media:{encrypt_query_param:'synthetic',
    aes_key:Buffer.from('00112233445566778899aabbccddeeff').toString('base64')}}}
}
const starts = calls => calls.filter(([m])=>m==='turn/start').map(([,p])=>p.input[0].text)

test('two uploads and the following demand are one turn, even with interleaved controls', async t => {
  const {send,calls,host,store} = await setup(t)
  assert.match(await send('',{items:[upload()]}),/已收到.*1.*附件/)
  assert.match(await send('',{items:[upload('数据二.txt')]}),/2.*附件/)
  assert.match(await send('进度怎么样'),/附件 2/)
  await send('有哪些聊天')
  await send('允许')
  assert.deepEqual(calls,[])
  await send('合并两份统计')
  assert.equal(starts(calls).length,1)
  assert.match(starts(calls)[0],/^合并两份统计[\s\S]*样本.txt[\s\S]*数据二.txt/)
  assert.equal(host.live.get(store.sessionFor(key)).messages.at(-1).attachments.length,2)
  assert.doesNotMatch(await send('进度怎么样'),/附件 2/)
})

test('inbound serialization keeps fast messages together and a caption needs no extra prompt', async t => {
  for (const caption of [false,true]) {
    const {send,calls} = await setup(t)
    if (caption) await send('',{items:[upload(),{type:1,text_item:{text:'归纳'}}]})
    else await Promise.all([send('',{items:[upload()]}),send('归纳')])
    assert.equal(starts(calls).length,1)
    assert.match(starts(calls)[0],/^归纳[\s\S]*样本.txt/)
  }
})

test('cancel, new conversation and project switch clear the staged selection', async t => {
  for (const command of ['清空附件','开始新对话','切换到4']) {
    const {send,calls} = await setup(t)
    await send('有哪些项目')
    await send('',{items:[upload()]})
    await send(command)
    await send('问好')
    assert.deepEqual(starts(calls),['问好'])
  }
})

test('failed or unverified uploads and strict read-only requests do not start unintended turns',async t=>{
  const {send,calls,store} = await setup(t)
  await store.setSession(key,'chat2')
  assert.match(await send('',{items:[{type:4,file_item:{}}]}),/未提交|失败/)
  await send('',{items:[upload()]})
  assert.match(await send('只读分析样本'),/未提交/)
  assert.deepEqual(starts(calls),[])
})

test('pending attachments cannot cross a different binding or another user',async t=>{
  const {send,calls,store} = await setup(t)
  await send('',{items:[upload()]})
  assert.doesNotMatch(await send('进度怎么样',{userId:'another@im.wechat'}),/附件 1/)
  await store.setSession(key,'chat2')
  assert.match(await send('处理数据'),/变化|重新上传/)
  assert.deepEqual(starts(calls),[])
})

async function permissionFixture(t, ownerUserId = 'user@im.wechat') {
  const f = await setup(t,{config:{ownerUserId}})
  const {store,host,calls} = f
  await store.setSession(key,'chat2')
  const original = host.rpc.request
  let settings = {sandboxPolicy:{type:'readOnly'},approvalPolicy:'on-request'}
  host.rpc.request = async (method,params) => {
    if (method==='bridge/getSettings') return {threadSettings:settings}
    if (method==='thread/settings/update') {
      calls.push([method,params])
      settings = {activePermissionProfile:{id:params.permissions},
        approvalPolicy:params.approvalPolicy,approvalsReviewer:params.approvalsReviewer,
        sandboxPolicy:{type:({':workspace':'workspaceWrite',':read-only':'readOnly',':danger-full-access':'dangerFullAccess'})[params.permissions],networkAccess:false}}
      await host.onEvent({method:'thread/settings/updated',params:{threadId:params.threadId,threadSettings:settings}})
      return {}
    }
    return original(method,params)
  }
  return f
}
const mutations = calls => calls.filter(([m])=>m==='thread/settings/update').map(([,p])=>p.permissions)

test('Chinese permission controls read and verify actual presets without starting a task',async t=>{
  const {send,calls} = await permissionFixture(t)
  const modes = await send('查看权限')
  assert.match(modes,/当前.*只读/)
  assert.match(modes,/项目写入/)
  assert.match(modes,/完全访问/)
  assert.match(await send('切换到项目写入'),/已切换.*项目写入/)
  assert.match(await send('进度怎么样'),/项目写入/)
  assert.match(await send('权限模式 只读'),/已切换.*只读/)
  assert.match(await send('切换到完全访问'),/确认开启完全访问/)
  await send('允许')
  assert.deepEqual(mutations(calls),[':workspace',':read-only'])
  assert.match(await send('确认开启完全访问'),/已切换.*完全访问/)
  assert.match(await send('进度怎么样'),/⚠ 完全访问/)
  await send('确认开启完全访问')
  assert.deepEqual(mutations(calls),[':workspace',':read-only',':danger-full-access'])
  assert.deepEqual(starts(calls),[])
})

test('access elevation is owner-only and scoped to the displayed conversation',async t=>{
  const {send,calls} = await permissionFixture(t)
  assert.match(await send('确认开启完全访问'),/先.*完全访问/)
  await send('权限模式 完全访问')
  await send('开始新对话')
  await send('有哪些聊天')
  await send('继续第一个')
  await send('确认开启完全访问')
  assert.deepEqual(mutations(calls),[])
  assert.deepEqual(starts(calls),[])
  const other = await permissionFixture(t,'another@im.wechat')
  for (const cmd of ['切换到项目写入','切换到完全访问','确认开启完全访问','/permission danger-full-access confirm']) {
    assert.match(await other.send(cmd),/所有者/)
  }
  assert.deepEqual(other.calls,[])
})

test('a busy task blocks mode changes and ordinary wording remains a normal task',async t=>{
  const {send,calls} = await permissionFixture(t)
  await send('帮我解释怎么切换到项目写入')
  assert.match(await send('切换到只读'),/运行|进行中|完成/)
  assert.deepEqual(mutations(calls),[])
  assert.deepEqual(starts(calls),['帮我解释怎么切换到项目写入'])
})

test('expired upload batches and full-access confirmations cannot be reused',async t=>{
  const {send,calls} = await permissionFixture(t)
  const now = Date.now()
  t.mock.method(Date,'now',()=>now)
  await send('切换到完全访问')
  await send('',{items:[upload()]})
  Date.now.mock.mockImplementation(()=>now+601000)
  assert.match(await send('确认开启完全访问'),/先.*完全访问|过期/)
  assert.match(await send('整理数据'),/过期/)
  assert.deepEqual(mutations(calls),[])
  assert.deepEqual(starts(calls),[])
})

test('staged uploads block a reload until used or explicitly cleared',async t=>{
  const {send,bridge} = await setup(t)
  await send('',{items:[upload()]})
  assert.equal(bridge.isBusy(),true)
  await send('清空附件')
  assert.equal(bridge.isBusy(),false)
})

test('legacy upload titles display the filename without private cache paths and list rows stay short',async t=>{
  const {send,chats,store,calls}=await setup(t)
  const name='示例报告.txt'
  chats[2].title='[微信附件]\n- 文件「'+name+'」已保存到：C:\\private\\cache\\'+name+'（105 字节）'
  await store.setSession(key,'chat2')
  for (const prompt of ['有哪些聊天','进度怎么样']) {
    const text=await send(prompt)
    assert.match(text,/附件 · 示例报告\.txt/)
    assert.doesNotMatch(text,/字节|private|已保存到/)
  }
  chats[2].title='使用 skill，帮我分析分析项目里最近修改过哪些内容，列出文件名'
  const line=(await send('有哪些聊天')).split('\n').find(l=>l.startsWith('1.'))
  assert.doesNotMatch(line,/使用 skill/)
  assert.ok(line.indexOf(' · ') <= 18,line)
  assert.equal(store.sessionFor(key),'chat2')
  assert.deepEqual(calls,[])
})

test('a different explicit recipient is clearly labelled and cannot look like the current chat',async t=>{
  const {describeNativeOperation}=await import('../host/approval-preview.mjs')
  const target=describeNativeOperation('codex_wechat_desktop','wechat_send_file',{path:'file.md',toUserId:'other'})
  assert.match(target,/指定微信账号/)
  assert.match(target,/收件人.*other/)
  assert.doesNotMatch(target,/当前微信会话/)
})

test('file approval shows the basename and a wrappable full path on mobile', async ()=>{
  const {describeNativeOperation}=await import('../host/approval-preview.mjs')
  const file='C:\\demo\\folder 1\\测试结果.md'
  const card=describeNativeOperation('codex_wechat_desktop','wechat_send_file',{path:file})
  assert.match(card,/文件 · 测试结果\.md/)
  assert.ok(card.includes(file))
  assert.doesNotMatch(card,/```/)
  const unsafe=describeNativeOperation('codex_wechat_desktop','wechat_send_file',{path:'[label](test).md'})
  assert.match(unsafe,/```/)
})

function sharedDirectory(f) {
  const extra = {...f.projects[3],title:'实验组',id:'extra',nativeProjectId:'extra'}
  f.projects.push(extra)
  f.chats[0].nativeProjectId='p3'
  f.chats[1].nativeProjectId='extra'
  f.chats.push({id:'old',title:'旧记录',cwd:f.root,createdAt:42})
  return extra
}

test('shared root uses the chosen second identity after reorder, reset and first dispatch', async t=>{
  const f=await setup(t)
  const extra=sharedDirectory(f)
  const {send,projects,store,root,host,ctx,calls}=f
  assert.match(await send('有哪些项目'),/共用目录/)
  const list=await send('切换到5，有哪些聊天')
  assert.match(list,/实验报告/)
  assert.match(list,/未分配/)
  assert.doesNotMatch(list,/数据核对/)
  assert.match(await send('详细状态'),/实验组/)
  await send('继续聊天1')
  assert.equal(store.sessionFor(key),'chat1')
  projects.reverse()
  assert.match(await send('开始新对话'),/实验组/)
  projects.reverse()
  assert.equal(store.sessionFor(key),undefined)
  assert.equal(calls.length,0)
  await send('测试新聊天')
  assert.deepEqual(calls.filter(([m])=>m==='thread/start'),[['thread/start',{cwd:root,projectId:extra.id}]])
  assert.equal(calls.filter(([m])=>m==='turn/start').length,1)
  const id=store.sessionFor(key)
  assert.equal(host.saved[id].nativeProjectId,'extra')
  const dirs=ctx.get('workspaceRegistry').list()
  assert.deepEqual(dirs.find(p=>p.id==='p3').sessionIds.sort(),['chat0','old'])
  assert.deepEqual(dirs.find(p=>p.id==='extra').sessionIds.sort(),['chat1','old',id].sort())
})

test('shared root with no stable choice cannot silently pick a project for work or new chat',async t=>{
  const f=await setup(t)
  sharedDirectory(f)
  f.store.state.workspaces[key]=f.root
  assert.match(await f.send('开始新对话'),/选择|序号/)
  assert.match(await f.send('生成示例'),/选择|序号/)
  assert.deepEqual(f.calls,[])
  await f.send('有哪些项目')
  await f.send('切换到5')
  f.projects.pop()
  assert.match(await f.send('生成示例'),/重新|选择/)
  assert.deepEqual(f.calls,[])
})

test('shared root keeps same-name project labels and same-project chat ordinals distinct',async t=>{
  const f=await setup(t)
  const extra=sharedDirectory(f)
  extra.title='研究'
  f.chats.unshift({id:'another',title:'另一记录',nativeProjectId:'extra',cwd:f.root,createdAt:999})
  assert.match(await f.send('有哪些项目'),/同名 3/)
  await f.send('切换到5，有哪些聊天')
  await f.send('继续聊天2')
  assert.equal(f.store.sessionFor(key),'chat1')
  await f.send('有哪些聊天')
  f.chats.find(c=>c.id==='another').nativeProjectId='p3'
  assert.match(await f.send('继续聊天1'),/重新|变化/)
  assert.equal(f.store.sessionFor(key),'chat1')
  assert.deepEqual(f.calls,[])
})

test('shared root rejects a mismatched native start before binding or submitting', async t=>{
  const f=await setup(t)
  sharedDirectory(f)
  await f.send('有哪些项目')
  await f.send('切换到5')
  const request=f.host.rpc.request
  f.host.rpc.request=async (m,p)=>{
    const result=await request(m,p)
    if(m==='thread/start')result.thread.projectId='p3'
    return result
  }
  assert.match(await f.send('测试新聊天'),/不一致|变化/)
  assert.equal(f.store.sessionFor(key),undefined)
  assert.equal(f.calls.filter(([m])=>m==='thread/start').length,1)
  assert.equal(f.calls.filter(([m])=>m==='turn/start').length,0)
  assert.equal(f.host.provisioning.size,0)
})

test('shared root guards web creation and rejects a chat belonging to another project', async t=>{
  const f=await setup(t)
  sharedDirectory(f)
  const api=f.ctx.get('hostApi'), input={cwd:f.root,nativeProjectId:'extra',text:'task'}
  await assert.rejects(api.send({...input,sessionId:'chat0'}),/项目/)
  await assert.rejects(api.send({...input,nativeProjectId:'removed'}))
  assert.deepEqual(f.calls,[])
  await api.send(input)
  await tick()
  assert.deepEqual(f.calls.find(([m])=>m==='thread/start')[1],{cwd:f.root,projectId:'extra'})
  assert.equal(f.calls.filter(([m])=>m==='turn/start').length,1)
})

test('a paginated writer conflict leaves the selection intact and permits a later explicit retry',async t=>{
  const f=await setup(t)
  const {send,store,chats,calls,host}=f
  chats[2].historyMode='paginated'
  chats[2].status={type:'notLoaded'}
  await store.setSession(key,'chat2')
  const request=host.rpc.request
  let locked=true
  host.rpc.request=async (m,p)=>{
    const result=await request(m,p)
    if(m==='thread/resume'){
      if(locked)throw Object.assign(Error('Codex RPC request rejected'),{code:-32600,reason:'ACTIVE_WRITER'})
      return {thread:{...chats[2],status:{type:'idle'}}}
    }
    return result
  }
  const reply=await send('不用发出去')
  assert.match(reply,/占用|写入权/)
  assert.match(reply,/未提交/)
  assert.doesNotMatch(reply,/RPC|chat2/)
  assert.equal(store.sessionFor(key),'chat2')
  assert.equal(host.live.size,0)
  assert.ok(!calls.some(([m])=>m==='thread/start'||m==='turn/start'))
  assert.equal(calls.find(([m])=>m==='thread/read')[1].includeTurns,false)
  locked=false
  await send('只发送本条')
  const turns=calls.filter(([m])=>m==='turn/start')
  assert.equal(turns.length,1)
  assert.equal(turns[0][1].threadId,'chat2')
  assert.equal(turns[0][1].input[0].text,'只发送本条')
})

test('same directory native resume cannot switch to a different project or unverified active turn',async t=>{
  for(const kind of ['project','resume','active','direct']){
    const f=await setup(t)
    sharedDirectory(f)
    f.chats[1].historyMode='paginated'
    await f.send('有哪些项目')
    await f.send('切换到5，有哪些聊天')
    await f.send('继续聊天1')
    const request=f.host.rpc.request
    f.host.rpc.request=async(m,p)=>{
      const result=await request(m,p)
      if(m==='thread/read')return {thread:{...result.thread,canAcceptDirectInput:kind==='direct'?false:null,
        projectId:kind==='project'?'p3':'extra',status:{type:kind==='resume'?'notLoaded':kind==='active'?'active':'idle'}}}
      if(m==='thread/resume')return {thread:{...f.chats[1],projectId:'p3'}}
      return result
    }
    await f.send('测试旧聊天')
    assert.equal(f.calls.filter(([m])=>m==='thread/start'||m==='turn/start').length,0,kind)
    assert.equal(f.store.sessionFor(key),'chat1')
  }
})

test('same-directory explicit switch upgrades a legacy path-only binding',async t=>{
  const f=await setup(t)
  f.store.state.workspaces[key]=f.root
  await f.send('有哪些项目')
  await f.send('切换到4')
  sharedDirectory(f)
  assert.match(await f.send('详细状态'),/研究/)
  assert.match(await f.send('开始新对话'),/研究/)
  await f.send('创建新聊天')
  assert.deepEqual(f.calls.find(([m])=>m==='thread/start')[1],{cwd:f.root,projectId:'p3'})
})

test('a shared root cannot be claimed by a chat with a missing project in the creation response',async t=>{
  const f=await setup(t)
  sharedDirectory(f)
  await f.send('有哪些项目')
  await f.send('切换到5')
  const request=f.host.rpc.request
  f.host.rpc.request=async(m,p)=>{
    const result=await request(m,p)
    if(m==='thread/start')delete result.thread.projectId
    return result
  }
  assert.match(await f.send('测试新聊天'),/不一致/)
  assert.equal(f.store.sessionFor(key),undefined)
  assert.ok(!f.calls.some(([m])=>m==='turn/start'))
})

test('writer conflict explains a permissions probe and a fresh chat works on the same chosen root',async t=>{
  const f=await setup(t)
  sharedDirectory(f)
  await f.send('有哪些项目')
  await f.send('切换到5，有哪些聊天')
  await f.send('继续聊天1')
  const request=f.host.rpc.request
  f.host.rpc.request=async (m,p)=>{
    if(m==='thread/read')return {thread:{...f.chats[1],status:{type:'notLoaded'}}}
    if(m==='thread/resume')throw Object.assign(Error('refused'),{reason:'ACTIVE_WRITER'})
    return request(m,p)
  }
  assert.match(await f.send('查看权限'),/占用/)
  assert.equal(f.store.sessionFor(key),'chat1')
  assert.equal(f.calls.filter(([m])=>m==='thread/start'||m==='turn/start').length,0)
  await f.send('开始新对话')
  await f.send('只处理这一条')
  assert.deepEqual(f.calls.find(([m])=>m==='thread/start')[1],{cwd:f.root,projectId:'extra'})
  assert.equal(f.calls.filter(([m])=>m==='turn/start').length,1)
})

test('restore following cannot attach to a reassigned shared-root legacy thread', async t=>{
  const f=await setup(t)
  sharedDirectory(f)
  await f.send('有哪些项目')
  await f.send('切换到5，有哪些聊天')
  await f.send('继续聊天2')
  assert.equal(f.store.sessionFor(key),'old')
  await f.store.setFollow(key,true)
  const request=f.host.rpc.request
  f.host.rpc.request=async(m,p)=>m==='thread/read'
    ? {thread:{id:'old',cwd:f.root,projectId:'p3',status:{type:'idle'}}}
    : request(m,p)
  await f.bridge.restoreFollowing()
  assert.equal(f.host.live.has('old'),false)
  assert.equal(f.store.sessionFor(key),'old')
  assert.equal(f.store.isFollowing(key),true)
  assert.equal(f.calls.some(([m])=>m==='turn/start'),false)
})

test('follow output and approvals stay private after a same-root reassignment',async t=>{
  const f=await setup(t)
  sharedDirectory(f)
  await f.send('有哪些项目')
  await f.send('切换到5，有哪些聊天')
  await f.send('继续聊天1')
  await f.store.setFollow(key,true)
  assert.equal(f.bridge.watchesInteraction('chat1'),true)
  await f.bridge.onSessionEvent({id:'chat1'},{type:'assistant/message',data:{turn:1,origin:'desktop',message:{content:[{type:'text',text:'private-result'}]}}})
  f.chats[1].nativeProjectId='p3'
  await f.bridge.onSessionEvent({id:'chat1'},{type:'turn/end',data:{turn:1,origin:'desktop',reason:{kind:'completed'}}})
  await f.bridge.drain()
  assert.equal(f.client.sent.some(x=>x.text?.includes('private-result')),false)
  assert.equal(f.bridge.watchesInteraction('chat1'),false)
})

test('resume requires a verified thread and keeps a confirmed project even if resume omits it',async t=>{
  for(const empty of [true,false]){
    const f=await setup(t)
    sharedDirectory(f)
    await f.send('有哪些项目')
    await f.send('切换到5，有哪些聊天')
    await f.send('继续聊天2')
    const request=f.host.rpc.request
    f.host.rpc.request=async(m,p)=>{
      if(m==='thread/read')return {thread:{id:'old',cwd:f.root,projectId:'extra',status:{type:'notLoaded'}}}
      if(m==='thread/resume')return empty?{}:{thread:{id:'old',cwd:f.root,projectId:null,status:{type:'idle'}}}
      return request(m,p)
    }
    await f.send('只接入确认身份的聊天')
    assert.equal(f.calls.filter(([m])=>m==='turn/start').length,empty?0:1)
    if(!empty)assert.equal(f.host.saved.old.nativeProjectId,'extra')
  }
})

const fileQuery = '把当前项目中最新的汇报PPT作为文件附件发给我。'
async function localFiles(t, {offline=false}={}) {
  const f=await setup(t,{offline})
  const fs=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const project=await fs.mkdtemp(path.join(tmpdir(),'wx-project-'))
  const home=await fs.mkdtemp(path.join(tmpdir(),'wx-owner-state-'))
  t.after(async()=>{for(const dir of [project,home])await fs.rm(dir,{recursive:true,force:true})})
  f.host.stateDir=home
  f.projects[1].path=project
  f.chats[2].cwd=project
  f.store.state.workspaces[key]=project
  await f.store.saveCredentials({botId:'test-bot',botToken:'synthetic',ownerUserId:'user@im.wechat'})
  f.bridge.setConnected(true,'test-bot')
  await fs.mkdir(path.join(project,'幻灯'))
  const newest=path.join(project,'幻灯','周五汇报.pptx')
  const older=path.join(project,'周四汇报.pptx')
  await fs.writeFile(older,'older')
  await fs.utimes(older,new Date(10000),new Date(10000))
  await fs.writeFile(newest,'newest')
  await fs.writeFile(path.join(project,'课程.pptx'),'unrelated')
  return {...f,newest,older,project,home,fs}
}
function fileCode(text) {
  const m=/确认发送\s*(\d{6})/.exec(text)
  assert.ok(m,'expected one-time confirmation in '+text)
  return '确认发送 '+m[1]
}

test('local file delivery works without a Codex session and downloads only the explicitly confirmed bytes',async t=>{
  const f=await localFiles(t,{offline:true})
  const {send,project,client,store,calls,home,fs}=f
  const preview=await send(fileQuery)
  assert.match(preview,/周五汇报\.pptx/)
  assert.match(preview,/周四汇报\.pptx/)
  assert.doesNotMatch(preview,/课程|unrelated/)
  assert.ok(!preview.includes(project))
  assert.equal(client.uploads.length,0)
  const reply=fileCode(preview)
  assert.match(await send('查看文件详情'),/[a-f0-9]{64}/)
  await send('允许')
  await send('确认发送 1234567')
  assert.equal(client.uploads.length,0)
  await send(reply)
  const files=client.sent.filter(s=>s.item?.file_item)
  assert.equal(files.length,1)
  assert.equal(files[0].toUserId,'user@im.wechat')
  assert.equal(files[0].item.file_item.file_name,'周五汇报.pptx')
  assert.equal(files[0].item.file_item.md5,(await import('node:crypto')).createHash('md5').update('newest').digest('hex'))
  assert.equal(store.sessionFor(key),undefined)
  assert.match(await send(reply),/过期|没有|失效/)
  assert.equal(client.uploads.length,1)
  assert.deepEqual(calls,[])
  assert.deepEqual(await fs.readdir(path.join(home,'outbound')),[])
})

test('local file delivery preserves a locked chat and alternate selection invalidates a previous preview',async t=>{
  const f=await localFiles(t)
  await f.store.setSession(key,'chat2')
  const first=fileCode(await f.send('把最新的汇报ppt发给我'))
  const second=await f.send('选文件2')
  assert.match(second,/周四汇报\.pptx/)
  const confirm=fileCode(second)
  assert.notEqual(confirm,first)
  await f.send(first)
  assert.equal(f.client.uploads.length,0)
  await f.send(confirm)
  assert.equal(f.client.sent.find(s=>s.item)?.item.file_item.file_name,'周四汇报.pptx')
  assert.equal(f.store.sessionFor(key),'chat2')
  assert.deepEqual(f.calls,[])
})

test('local file delivery ignores non-owner, quotes and combined approval words',async t=>{
  const f=await localFiles(t)
  const a={userId:'other@im.wechat'}
  assert.doesNotMatch(await f.send(fileQuery,a),/汇报\.pptx|确认发送/)
  const reply=fileCode(await f.send(fileQuery))
  await f.send(reply,a)
  await f.send('',{items:[{type:1,text_item:{text:reply},ref_msg:{message_item:{text_item:{text:'quoted'}}}}]})
  await f.send(reply+' 并执行另一个操作')
  await f.send('取消发送')
  await f.send(reply)
  assert.equal(f.client.uploads.length,0)
  assert.deepEqual(f.calls,[])
})

test('local file delivery requires successful preview, same contents, connection, binding, project and validity window',async t=>{
  for(const change of ['preview','digest','newest','connection','session','project','cancel','expired','bot','pending']){
    const f=await localFiles(t)
    let code,now=Date.now()
    const orig=f.bridge.deliver.bind(f.bridge)
    if(change==='preview')f.bridge.deliver=async(k,msg)=>{code=fileCode(msg);return 0}
    const text=await f.send(fileQuery)
    f.bridge.deliver=orig
    code??=fileCode(text)
    if(change==='digest')await f.fs.writeFile(f.newest,'edited')
    if(change==='newest'){
      await f.fs.writeFile(f.older,'later')
      await f.fs.utimes(f.older,Date.now()/1000+60,Date.now()/1000+60)
    }
    if(change==='connection')f.bridge.setConnected(false,'test-bot')
    if(change==='session')await f.store.setSession(key,'chat2')
    if(change==='project')f.projects[1].nativeProjectId='new-id'
    if(change==='cancel')await f.send('取消发送')
    if(change==='bot')await f.store.saveCredentials({botId:'test-bot',botToken:'next',ownerUserId:'user@im.wechat'})
    if(change==='pending')f.interactions.waitingCount=()=>1
    const clock=change==='expired'&&t.mock.method(Date,'now',()=>now+6*60_000)
    try{await f.send(code)}finally{if(clock)clock.mock.restore()}
    assert.equal(f.client.uploads.length,0,change)
    assert.deepEqual(f.calls,[],change)
  }
})

test('local file delivery checks destination up to the CDN and never retries an uncertain send',async t=>{
  for(const change of ['session','connection','timeout']){
    const f=await localFiles(t)
    const confirm=fileCode(await f.send(fileQuery))
    f.client.getUploadUrl=async()=>{
      if(change==='session')await f.store.setSession(key,'chat2')
      if(change==='connection')f.bridge.setConnected(false,'test-bot')
      return {uploadParam:'test'}
    }
    let sends=0
    f.client.sendMessage=async()=>{sends++;throw Error('timeout')}
    assert.match(await f.send(confirm),/失败|核对|取消|未发送|未确认/)
    await f.send(confirm)
    assert.equal(sends,change==='timeout'?1:0)
    assert.equal(f.client.downloads.length,change==='timeout'?1:0)
    assert.deepEqual(f.calls,[])
  }
})

test('local file delivery does not consume staged uploads or fall through to a model on missing files',async t=>{
  const f=await localFiles(t)
  assert.match(await f.send('把最新的PDF发给我'),/没有|未找到/)
  await f.send('',{items:[upload()]})
  assert.match(await f.send(fileQuery),/暂存/)
  assert.deepEqual(f.calls,[])
  await f.send('清空附件')
  await f.fs.writeFile(path.join(f.project,'说明.md'),'sample')
  const confirm=fileCode(await f.send('把项目中的《说明.md》以文件附件形式发送到我的微信，不要发送链接或文件内容。'))
  await f.send(confirm)
  assert.equal(f.client.sent.find(s=>s.item)?.item.file_item.file_name,'说明.md')
  assert.deepEqual(f.calls,[])
})

test('local file delivery declines plain cancellation without starting an unrelated work turn',async t=>{
  const f=await localFiles(t)
  for(const decline of ['取消','拒绝','不要发了']){
    const code=fileCode(await f.send(fileQuery))
    assert.match(await f.send(decline),/已取消/)
    await f.send(code)
  }
  assert.equal(f.client.uploads.length,0)
  assert.deepEqual(f.calls,[])
})

test('local file delivery leaves ordinary file-editing requests to Codex',async t=>{
  const f=await localFiles(t)
  await f.send('选择文件进行分析，整理成摘要')
  assert.equal(f.calls.filter(c=>c[0]==='turn/start').length,1)
})

test('local file delivery keeps confirmation secrets out of stored reply summaries',async t=>{
  const f=await localFiles(t)
  await f.fs.writeFile(path.join(f.project,'说明.txt'),'safe')
  const code=fileCode(await f.send('把说明.txt发给我'))
  assert.ok(!JSON.stringify(f.store.state.outbound).includes(code))
  assert.ok(!JSON.stringify(f.store.state.outbound).includes(code.slice(-6)))
  assert.ok(!(await f.fs.readdir(f.home)).includes('outbound'))
})

test('local file delivery is scoped to a single bot, including selection and routing',async t=>{
  const f=await localFiles(t)
  const first='test-bot',second='another-bot'
  const secondClient=createFakeClient()
  await f.store.saveCredentials({botId:second,botToken:'synthetic',ownerUserId:'user@im.wechat'})
  f.bridge.setConnected(true,second)
  f.bridge.updateClient(first,f.client)
  f.bridge.updateClient(second,secondClient)
  f.store.state.workspaces['p2p:'+first+':user@im.wechat']=f.project
  f.store.state.workspaces['p2p:'+second+':user@im.wechat']=f.project
  const input=async(id,bot,text)=>{
    await f.bridge.handleInbound(inboundMessage({id,text}),bot)
    await f.bridge.drain()
  }
  await input(3100,second,fileQuery)
  const code=fileCode(secondClient.sent.at(-1).text)
  await input(3101,first,code)
  assert.equal(f.client.uploads.length+secondClient.uploads.length,0)
  await input(3102,second,code)
  assert.equal(secondClient.uploads.length,1)
  assert.equal(f.client.uploads.length,0)
  assert.deepEqual(f.calls,[])
})

test('local file delivery voids a preview after leaving the project and returning',async t=>{
  const f=await localFiles(t)
  const code=fileCode(await f.send(fileQuery))
  await f.send('有哪些项目')
  await f.send('切换到1')
  await f.send('切换到2')
  await f.send(code)
  assert.equal(f.client.uploads.length,0)
  assert.deepEqual(f.calls,[])
})
