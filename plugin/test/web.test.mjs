import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createContext } from '../host/context.mjs';
import { createWebHost } from '../host/web.mjs';

async function setup(t) {
  const ctx = createContext({ hostApi: {
    projects: async () => [{ name: 'fake', cwd: '/fake' }],
    chats: async cwd => [{ id: 'fake-chat', cwd }], history: async id => [{ id, text: 'fake' }],
    send: async data => data, stop: async id => ({ stopped: id }), settings: async () => ({ policy: 'read-only' }),
  } });
  const host = createWebHost(ctx, { token: 'a-fake-test-token-with-enough-entropy' });
  await host.start(); t.after(() => host.close());
  const call = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request(host.origin + path, { method, headers }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    }); req.on('error', reject); req.end(body);
  });
  const auth = { Authorization: 'Bearer a-fake-test-token-with-enough-entropy' };
  return { ctx, host, call, auth };
}

test('loopback host enforces auth, Host and Origin before exposing private data', async t => {
  const { call, auth, host } = await setup(t);
  assert.equal((await call('/')).status, 200);
  assert.equal((await call('/api/projects')).status, 401);
  assert.equal((await call('/api/projects', { headers: auth })).status, 200);
  assert.equal((await call('/api/projects', { headers: { ...auth, Host: 'evil.example' } })).status, 403);
  assert.equal((await call('/api/projects', { headers: { ...auth, Host: '127.0.0.1:1' } })).status, 403);
  assert.equal((await call('/api/projects', { headers: { ...auth, Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('/api/projects', { headers: { ...auth, Origin: 'null' } })).status, 403);
  assert.ok(host.url.includes('#'));
  assert.ok(!host.origin.includes('#'));
});

test('fragment login exchanges token for strict HttpOnly cookie; cookie writes require Origin', async t => {
  const { call, host } = await setup(t);
  const login = await call('/api/login', { method: 'POST', headers: { Origin: host.origin }, body: JSON.stringify({ token: 'a-fake-test-token-with-enough-entropy' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie'][0];
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
  const headers = { Cookie: cookie.split(';')[0] };
  assert.equal((await call('/api/projects', { headers })).status, 200);
  assert.equal((await call('/api/stop', { method: 'POST', headers, body: '{"sessionId":"fake"}' })).status, 403);
  assert.equal((await call('/api/stop', { method: 'POST', headers: { ...headers, Origin: host.origin }, body: '{"sessionId":"fake"}' })).status, 200);
});

test('vendor prefix routes use the same auth fence before handler invocation', async t => {
  const { call, auth, ctx } = await setup(t); let calls = 0;
  ctx.get('webServer').register({ kind: 'prefix', path: '/dsh-wechat', handler(req, res) {
    calls++; assert.equal(ctx.get('connection').requestRejection(req), undefined); res.end('fake vendor');
  } });
  assert.equal((await call('/dsh-wechat/api/status')).status, 401);
  assert.equal(calls, 0);
  assert.equal((await call('/dsh-wechat/api/status', { headers: auth })).text, 'fake vendor');
  assert.equal(calls, 1);
});

test('pending answers are once-only, bounded, authenticated and invalidated on abort or expiry', async t => {
  const { call, auth, host } = await setup(t);
  const result = host.interaction({ id: 'request-a', kind: 'approval', prompt: 'fake command' });
  assert.equal((await call('/api/pending')).status, 401);
  const pending = JSON.parse((await call('/api/pending', { headers: auth })).text);
  assert.equal(pending[0].id, 'request-a');
  assert.equal((await call('/api/answer', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'request-a', answer: 'allowed-once' }) })).status, 200);
  assert.equal(await result, 'allowed-once');
  assert.equal(host.answer('request-a', 'allowed-once'), false);
  assert.equal((await call('/api/answer', { method: 'POST', headers: auth, body: 'x'.repeat(65537) })).status, 413);
  const cancelled = host.interaction({ id: 'cancelled', kind: 'question' });
  const rejected = assert.rejects(cancelled);
  await host.close(); await rejected;
  assert.equal(host.answer('cancelled', 'anything'), false);
});

test('host API dispatch preserves request data and rejects malformed bodies', async t => {
  const { call, auth } = await setup(t);
  const headers = auth;
  assert.deepEqual(JSON.parse((await call('/api/chats?cwd=%2Ffake', { headers })).text), [{ id: 'fake-chat', cwd: '/fake' }]);
  assert.equal((await call('/api/chat', { method: 'POST', headers, body: '{broken' })).status, 400);
  const sent = await call('/api/chat', { method: 'POST', headers, body: JSON.stringify({ sessionId: 'fake', cwd: '/fake', text: 'hello' }) });
  assert.equal(JSON.parse(sent.text).text, 'hello');
});

test('abort events, expiry and question schema invalidate only the intended interaction', async t => {
  const { host, call, auth } = await setup(t);
  const controller = new AbortController();
  const aborted = host.interaction({ id: 'abort-event', kind: 'approval', signal: controller.signal, agent: { session: { id: 's' }, private: 'do not expose' } });
  const rejected = assert.rejects(aborted, /cancelled/);
  const safe = JSON.parse((await call('/api/pending', { headers: auth })).text)[0];
  assert.equal(safe.sessionId, 's'); assert.equal(safe.agent, undefined); assert.equal(safe.signal, undefined);
  controller.signal.dispatchEvent(new Event('abort')); await rejected;
  assert.equal(host.answer('abort-event', 'allowed-once'), false);
  const expired = host.interaction({ id: 'expired', kind: 'approval', expires: Date.now() - 1 });
  const expiry = assert.rejects(expired, /expired/);
  assert.equal(host.answer('expired', 'allowed-once'), false); await expiry;
  const result = host.interaction({ id: 'question', kind: 'question', questions: [{ id: 'q', question: 'Fake?', options: [{ label: 'A' }] }] });
  assert.equal(host.answer('question', { answers: [{ id: 'q', selected: ['B'] }] }), false);
  assert.equal(host.answer('question', { answers: [{ id: 'other', selected: ['A'] }] }), false);
  assert.equal(host.answer('question', { answers: [{ id: 'q', selected: ['A'] }] }), true);
  assert.deepEqual(await result, { answers: [{ id: 'q', selected: ['A'] }] });
});

test('project-scoped chat requests retain both native project and directory', async t => {
  const { ctx, call, auth: headers } = await setup(t);
  const api = ctx.get('hostApi');
  api.projects = async () => [
    { nativeProjectId:'p1', path:'/shared' }, { nativeProjectId:'p2', path:'/shared' },
    { nativeProjectId:'p2', path:'/second' },
  ];
  api.chats = async cwd => [
    { id:'a', nativeProjectId:'p1', cwd }, { id:'b', nativeProjectId:'p2', cwd }, { id:'old', cwd },
  ];
  const selected = await call('/api/chats?cwd=/shared&nativeProjectId=p2', { headers });
  assert.equal(selected.status, 200);
  assert.deepEqual(JSON.parse(selected.text), [
    { id:'b', nativeProjectId:'p2', cwd:'/shared' }, { id:'old', cwd:'/shared', unassigned:true },
  ]);
  const body = {cwd:'/shared', nativeProjectId:'p2', text:'new message'};
  const send = data => call('/api/chat', { method:'POST', headers, body:JSON.stringify(data) });
  assert.deepEqual(JSON.parse((await send(body)).text), body);
  assert.equal((await send({...body, nativeProjectId:15})).status, 400);
  assert.equal((await call('/api/chats?cwd=/second&nativeProjectId=p1', { headers })).status, 409);
  assert.equal((await call('/api/chats?nativeProjectId=p1', { headers })).status, 400);
});
