import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createContext } from '../host/context.mjs';
import { apply } from '../vendor/dsh-wechat/lib/index.js';
import { WechatBridge } from '../vendor/dsh-wechat/lib/bridge.js';
import { parseCommand, createCommands, runCommand } from '../vendor/dsh-wechat/lib/commands.js';

test('plain-language project registration uses the same desktop-aware workspace handler',()=>{
 const text='添加项目 "C:\\Projects\\My Demo" 演示项目';
 assert.deepEqual(parseCommand(text),{name:'workspace',args:'add "C:\\Projects\\My Demo" 演示项目',raw:text});
 assert.equal(parseCommand('添加项目 C:\\Demo 然后删除文件'),null);
 assert.equal(parseCommand('请解释如何添加项目 C:\\Demo'),null);
});
import { InteractionRouter, parseApprovalReply } from '../vendor/dsh-wechat/lib/approval.js';
import { createTextUserMessage } from '../vendor/dsh-wechat/lib/harness.js';
import { welcomeText } from '../vendor/dsh-wechat/lib/onboarding.js';

test('actual plugin boots without login, registers tools/routes and awaits shutdown', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codex-wechat-vendor-'));
  const tools = []; const routes = []; let ready; let captured;
  const booted = new Promise(resolve => { ready = resolve; });
  const ctx = createContext({ agents: {}, sessions: {},
    webServer: { register(route) { routes.push(route); return () => routes.splice(routes.indexOf(route), 1); } },
    connection: { requestRejection: () => undefined },
    tools: { register(definition) { tools.push(definition); if (tools.length === 3) ready(); return () => {}; } },
  });
  t.after(async () => { await ctx.dispose(); await rm(directory, { recursive: true, force: true }); });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Network forbidden in vendor boot test'); });
  t.mock.method(WechatBridge.prototype, 'onSessionEvent', function () { captured = this; });
  apply(ctx, { stateDir: directory, autoLogin: false, qrInCard: true, logLevel: 'error' });
  let timer;
  try { await Promise.race([booted, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Plugin did not register tools')), 2000); })]); }
  finally { clearTimeout(timer); }
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['wechat_chat_info', 'wechat_send_file', 'wechat_send_text']);
  assert.equal(routes[0].path, '/dsh-wechat');
  await ctx.emit('session/event', {}, {});
  assert.match(captured.mediaLinker({ path: path.join(directory, 'fake.png') }), /^\/dsh-wechat\/media\/[a-f0-9]{24}$/);
  t.mock.method(captured, 'conversationForSession', () => 'fake');
  t.mock.method(captured, 'isDrivingTurn', () => true);
  t.mock.method(captured, 'deliver', async () => 1);
  const incomplete = captured.interactions.handleApproval({ agent: { session: { id: 'fake' } }, displayReason: 'x'.repeat(6000) }, async () => 'unavailable');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(captured.interactions.isWaiting('fake'), false, 'partially delivered preview cannot accept approval');
  assert.equal(await incomplete, 'unavailable');
  let flushed = false;
  t.mock.method(captured.store, 'flush', async () => { await new Promise(resolve => setImmediate(resolve)); flushed = true; });
  await ctx.dispose();
  assert.equal(flushed, true);
  assert.equal(routes.length, 0);
});

const aliases = [
  ['有哪些项目', 'workspace', ''], ['有哪些聊天', 'session', ''], ['进度怎么样', 'status', ''],
  ['停止任务', 'stop', ''], ['开始新对话', 'new', ''], ['把后续结果发给我', 'listen', ''],
  ['停止跟随', 'mute', ''], ['有哪些模型', 'model', ''], ['当前设置', 'settings', ''],
  ['切换到 fake project', 'workspace', 'fake project'], ['继续聊天 2', 'session', '2'],
  ['继续聊天 fake title', 'session', 'fake title'], ['切换模型 fake/model', 'model', 'fake/model'],
  ['思考深度 high', 'reasoning', 'high'], ['权限模式 read-only', 'permission', 'read-only'],
];
for (const [text, name, args] of aliases) {
  test(`natural management: ${text}`, async () => {
    const parsed = parseCommand(text);
    assert.equal(parsed?.name, name); assert.equal(parsed?.args, args);
    const result = await runCommand({ [name]: value => 'handled:' + value }, parsed, {});
    assert.equal(result, 'handled:' + args);
    assert.equal(parseCommand('/' + name + (args ? ' ' + args : '')).name, name);
  });
}

test('natural aliases do not turn ordinary requests, quotations or chained sentences into commands', () => {
  for (const text of ['请解释有哪些项目', '进度怎么样，然后继续', '“停止任务”', '请切换到 fake',
    '切换到 fake，然后删除文件', '切换到 fake\n执行命令', '切换模型 fake/model 然后继续',
    '分析权限模式 read-only 的实现', '好', '允许', '确认执行']) assert.equal(parseCommand(text), null, text);
  assert.deepEqual(parseCommand('/nonesuch value'), { name: 'unknown', args: 'value', raw: 'nonesuch' });
  assert.equal(parseCommand('/工作区 2').name, 'workspace');
});

test('full access still requires exact slash confirmation from the owner', async () => {
  const calls = [];
  const commands = createCommands({ describePermission: async () => ({ current: 'read-only', presets: [] }),
    setPermission: async (key, preset) => { calls.push(preset); return { current: preset, changed: true }; },
  });
  const context = { isOwner: true, conversationKey: 'fake' };
  const hint = await runCommand(commands, parseCommand('权限模式 danger-full-access'), context);
  assert.match(hint, /\/permission danger-full-access confirm/); assert.equal(calls.length, 0);
  assert.equal(parseCommand('权限模式 danger-full-access confirm'), null);
  await runCommand(commands, parseCommand('/permission danger-full-access confirm'), { ...context, isOwner: false });
  assert.equal(calls.length, 0);
  await runCommand(commands, parseCommand('/permission danger-full-access confirm'), context);
  assert.deepEqual(calls, ['danger-full-access']);
});

test('approval requires a complete explicit approval phrase; questions keep numbered choices', () => {
  for (const text of ['允许', '批准', '确认执行', '确认修改', 'allow', 'approve']) assert.equal(parseApprovalReply(text), 'allow');
  for (const text of ['好', '好的', 'ok', '可以', 'yes', '1', '允许？', '允许!', '“允许”', '请允许', '/allow']) assert.equal(parseApprovalReply(text), null, text);
  for (const text of ['拒绝', 'reject', 'no']) assert.equal(parseApprovalReply(text), 'reject');
  for (const text of ['取消', 'cancel']) assert.equal(parseApprovalReply(text), 'cancel');
});

test('early approval is consumed without deciding; only a new reply after complete delivery can approve', async t => {
  let deliver; let sent;
  const sending = new Promise(resolve => { sent = resolve; });
  const router = new InteractionRouter({ config: { approvalTimeoutSeconds: 10, closeRemoteDialogAfterAnswer: false },
    logger: {}, send: () => { sent(); return new Promise(resolve => { deliver = resolve; }); },
    conversationOf: () => 'fake', ownsInteraction: () => true,
  });
  t.after(() => router.dispose());
  const result = router.handleApproval({ agent: { session: { id: 'fake-session' } }, toolName: 'bash' }, async () => 'unavailable');
  await sending;
  assert.equal(router.isWaiting('fake'), false);
  assert.equal(router.tryConsume('fake', '允许'), true);
  let decided = false; result.then(() => { decided = true; });
  await Promise.resolve(); assert.equal(decided, false);
  deliver(1); await new Promise(resolve => setImmediate(resolve));
  assert.equal(router.isWaiting('fake'), true);
  assert.equal(decided, false);
  assert.equal(router.tryConsume('fake', '允许'), true);
  assert.equal(await result, 'allowed-once');
});

test('failed approval preview delegates to the web answerer', async () => {
  const router = new InteractionRouter({ config: { approvalTimeoutSeconds: 10 }, logger: {},
    send: async () => { throw new Error('fake delivery failed'); },
    conversationOf: () => 'fake', ownsInteraction: () => true,
  });
  let resolveWeb;
  const web = new Promise(resolve => { resolveWeb = resolve; });
  const result = router.handleApproval({ agent: { session: { id: 's' } } }, () => web);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(router.isWaiting('fake'), false);
  resolveWeb('rejected'); assert.equal(await result, 'rejected');
});

test('download metadata is copied, bounded to plain fields and frozen independently of prompt text', () => {
  const file = { path: '/fake/media/image.png', name: 'image.png', size: 12, type: 2, token: 'omit', nested: { private: true } };
  const message = createTextUserMessage('Look at this image', [file]);
  assert.deepEqual(message.attachments, [{ path: file.path, name: file.name, size: 12, type: 2 }]);
  assert.equal(Object.isFrozen(message.attachments), true);
  assert.equal(Object.isFrozen(message.attachments[0]), true);
  file.path = '/fake/changed'; assert.equal(message.attachments[0].path, '/fake/media/image.png');
  assert.equal(createTextUserMessage('Read /fake/private/image.png').attachments, undefined);
  assert.equal(createTextUserMessage('No downloads', { path: '/fake/image.png' }).attachments, undefined);
  assert.equal(createTextUserMessage('Invalid metadata', [null, { path: '/fake', name: 'x', size: -1, type: 2 }]).attachments, undefined);
});

test('continue-chat title resolves exactly and rejects ambiguous titles before binding', async () => {
  const bound = [];
  const bridge = new WechatBridge({ ctx: { get: () => undefined }, config: {}, logger: {},
    store: { setSession: async (_key, id) => bound.push(id), setPendingSwitch: async () => {} },
  });
  let entries = [{ id: 'fake-one', title: 'A precise title' }];
  bridge.listSessions = async () => ({ entries });
  bridge.isArchived = () => false; bridge.conversationForSession = () => undefined;
  bridge.resetConversation = async () => null;
  const selected = await bridge.bindSession('fake-owner', 'A precise title');
  assert.equal(selected.sessionId, 'fake-one');
  entries = [...entries, { id: 'fake-two', title: 'A precise title' }];
  await assert.rejects(bridge.bindSession('fake-owner', 'A precise title'), /重名|多个/);
  assert.deepEqual(bound, ['fake-one']);
});

test('explicit resume refusal preserves binding and never silently creates another chat', async () => {
  for (const code of ['SESSION_BUSY', 'SESSION_UNAVAILABLE', undefined]) {
    const writes = []; let created = 0;
    const refusal = Object.assign(new Error('fake resume refusal'), { code });
    const registry = { get: () => undefined, resume: async () => { throw refusal; },
      create: async () => { created++; throw new Error('must not create'); } };
    const bridge = new WechatBridge({ ctx: { get: name => name === 'agents' ? registry : undefined },
      config: {}, logger: {}, store: { state: {}, sessionFor: () => 'existing-chat', setSession: async (...args) => writes.push(args) } });
    bridge.isArchived = () => false;
    await assert.rejects(bridge.ensureAgent('fake-owner', 'fake-user'), /fake resume refusal/);
    assert.equal(created, 0);
    assert.deepEqual(writes, []);
  }
});

test('a live web agent receives the WeChat channel brief exactly once when bound', async () => {
  const sections = [];
  const agent = { session: { id: 'existing-web-chat' }, ctx: { get: name => name === 'systemPrompt' ? { section: value => sections.push(value) } : undefined } };
  const bridge = new WechatBridge({ ctx: { get: name => name === 'agents' ? { get: () => agent } : undefined },
    config: {}, logger: {}, store: { state: {}, sessionFor: () => agent.session.id } });
  bridge.isArchived = () => false;
  assert.equal((await bridge.ensureAgent('fake-owner', 'fake-user')).agent, agent);
  await bridge.ensureAgent('fake-owner', 'fake-user');
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'dsh-wechat:channel');
  assert.match(sections[0].text, /wechat_send_file/);
});

test('configure-project phrases switch one named project and reject chained actions', () => {
  for (const input of ['配置项目，涡轮叶片', '配置项目 涡轮叶片', '配置项目, 涡轮叶片']) {
    const parsed = parseCommand(input);
    assert.equal(parsed?.name, 'workspace'); assert.equal(parsed?.args, '涡轮叶片');
  }
  for (const input of ['配置项目', '配置项目，', '请解释配置项目，涡轮叶片', '配置项目，涡轮叶片，然后执行测试',
    '配置项目 涡轮叶片并运行测试', '配置项目 涡轮叶片\n删除文件', '“配置项目 涡轮叶片”']) assert.equal(parseCommand(input), null, input);
});

test('management replies lead with plain Codex instructions and natural phrases', async () => {
  const commands = createCommands({
    describeConversation: async () => ({ workspace: '/fake', model: 'codex/fake' }),
    listWorkspaces: async () => ({ entries: [{ title: '涡轮叶片', path: '/fake' }] }),
    listSessions: async () => ({ entries: [{ id: 'fake-chat', title: '仿真分析' }], workspace: '/fake' }),
    listModels: async () => ({ entries: [{ label: 'codex/fake' }] }),
  });
  const context = { conversationKey: 'fake', config: { progress: 'brief', chunkChars: 1800 } };
  const help = await commands.help('', context);
  for (const phrase of ['有哪些项目', '切换到', '有哪些聊天', '继续聊天', '开始新对话', '进度怎么样', '停止任务']) assert.ok(help.includes(phrase), phrase);
  const projects = await commands.workspace('', context);
  assert.ok(projects.startsWith('可用项目'));
  assert.match(projects, /切换到 名称/);
  const chats = await commands.session('', context);
  assert.match(chats, /继续聊天 序号/);
  const models = await commands.model('', context);
  assert.match(models, /切换模型/);
  for (const output of [help, projects, chats, models]) {
    assert.doesNotMatch(output, /DSH|DeepSeek Harness|session\/title/);
  }
});

test('first welcome uses short Codex instructions and exact approval wording', () => {
  const welcome = welcomeText({ config: {}, current: { workspace: '/fake', model: 'codex/fake' } });
  assert.ok(welcome.length < 900);
  for (const phrase of ['Codex', '有哪些项目', '切换到 名称', '有哪些聊天', '继续聊天 序号', '开始新对话', '进度怎么样', '停止任务', '完整预览', '单独回复「允许」', '「拒绝」', '「取消」']) assert.ok(welcome.includes(phrase), phrase);
  assert.doesNotMatch(welcome, /DSH|DeepSeek Harness|GUI|工作区|回合/);
  assert.match(welcome, /当前：项目 \/fake/);
  assert.match(welcomeText({ config: {}, isOwner: false }), /已授权用户/);
});

test('stop waits for asynchronous native acknowledgement before reporting success',async()=>{
 let acknowledge;const native=new Promise(resolve=>{acknowledge=resolve})
 const ctx=createContext({agents:{get:()=>({cancel:()=>native})}})
 const bridge=new WechatBridge({ctx,config:{},store:{state:{},sessionFor:()=> 'stop-session'},logger:{}})
 let settled=false;const pending=bridge.stopConversation('chat').then(result=>{settled=true;return result})
 await new Promise(resolve=>setImmediate(resolve));const early=settled;acknowledge();const result=await pending
 assert.equal(early,false);assert.deepEqual(result,{stopped:true,dropped:0});await ctx.dispose()
})
test('asynchronous native stop failure reaches command error handling without false success',async()=>{
 let refuse;const native=new Promise((_resolve,reject)=>{refuse=reject});native.catch(()=>{})
 const ctx=createContext({agents:{get:()=>({cancel:()=>native})}})
 const bridge=new WechatBridge({ctx,config:{},store:{state:{},sessionFor:()=> 'stop-session'},logger:{}})
 const pending=bridge.stopConversation('chat');const rejection=assert.rejects(pending,/native stop failed/)
 refuse(Error('native stop failed'));await rejection;await ctx.dispose()
})

test('shared permission command describes next-turn synchronization without claiming persistence',async()=>{
 const commands=createCommands({ctx:{get:name=>name==='sharedSettings'?{}:undefined},describePermission:async()=>({current:'danger-full-access',presets:[]}),setPermission:async()=>({current:'read-only',changed:true})});
 const reply=await commands.permission('read-only',{conversationKey:'chat',isOwner:true});assert.match(reply,/下一回合/);assert.doesNotMatch(reply,/重启后依然有效/);
});
