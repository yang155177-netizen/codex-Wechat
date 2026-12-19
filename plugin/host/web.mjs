import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sameRoot } from './selection.mjs';

const MAX_BODY = 64 * 1024;
const digest = value => createHash('sha256').update(String(value)).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));
const fail = (status, message) => Object.assign(new Error(message), { status });

function validateProject(cwd, id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 200 || /[\x00-\x1f]/.test(id) ||
      typeof cwd !== 'string' || !cwd.trim() || cwd.length > 4096 || /[\x00-\x1f]/.test(cwd)) {
    throw fail(400, '请选择有效的项目和目录');
  }
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw fail(413, '请求过大');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch { throw fail(400, '无效 JSON 请求'); }
}

export function createWebHost(ctx, { port = 0, token = randomBytes(32).toString('base64url') } = {}) {
  if (typeof token !== 'string' || token.length < 16) throw new Error('Web token must contain at least 16 characters');
  const cookieSecret = randomBytes(32).toString('base64url');
  const routes = new Set(); const pending = new Map();
  let origin; let started; let closing; let closed = false;
  const json = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  const bearer = req => typeof req.headers.authorization === 'string' && equal(req.headers.authorization, 'Bearer ' + token);
  const fence = req => {
    if (!origin || req.headers.host !== new URL(origin).host) return 403;
    if (req.headers.origin !== undefined && req.headers.origin !== origin) return 403;
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return 403;
    return undefined;
  };
  const requestRejection = req => {
    const rejected = fence(req); if (rejected !== undefined) return rejected;
    const authorization = bearer(req);
    const cookies = String(req.headers.cookie ?? '').split(';').map(part => part.trim());
    const cookie = cookies.find(part => part.startsWith('codex_wechat_session='))?.slice('codex_wechat_session='.length);
    if (!authorization && (!cookie || !equal(cookie, cookieSecret))) return 401;
    if (!['GET', 'HEAD'].includes(req.method) && !authorization && req.headers.origin !== origin) return 403;
    return undefined;
  };
  ctx.set('connection', { requestRejection });
  ctx.set('webServer', { register(route) {
    if (route.kind !== 'prefix' || !route.path?.startsWith('/') || typeof route.handler !== 'function') throw new Error('Invalid web route');
    routes.add(route); return () => routes.delete(route);
  } });

  function finish(id, value, error) {
    const entry = pending.get(id);
    if (!entry) return false;
    pending.delete(id); clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.onAbort);
    if (error) entry.reject(error); else entry.resolve(value);
    return true;
  }
  function answer(id, value) {
    const entry = pending.get(id);
    if (!entry) return false;
    if (entry.public.expires <= Date.now()) {
      finish(id, undefined, new Error('Interaction expired')); return false;
    }
    if (entry.public.kind === 'approval') {
      value = ({ accept: 'allowed-once', reject: 'rejected', cancel: 'cancelled' })[value] ?? value;
      if (!['allowed-once', 'rejected', 'cancelled'].includes(value)) return false;
    } else {
      const questions = entry.public.questions;
      if (!value || !Array.isArray(value.answers) || value.answers.length !== questions.length) return false;
      const seen = new Set();
      for (const response of value.answers) {
        const question = questions.find(q => q.id === response?.id);
        if (!question || seen.has(response.id) || !Array.isArray(response.selected)) return false;
        seen.add(response.id);
        const labels = (question.options ?? []).map(o => o.label);
        if (response.selected.some(label => !labels.includes(label)) || new Set(response.selected).size !== response.selected.length) return false;
        if (!question.multi_select && response.selected.length > 1) return false;
        if (response.custom !== undefined && (typeof response.custom !== 'string' || response.custom.length > 16000)) return false;
        if (!response.selected.length && !response.custom?.trim()) return false;
      }
    }
    return finish(id, value);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const blocked = fence(req); if (blocked !== undefined) { json(res, blocked, { error: '本机访问校验失败' }); return; }
      const url = new URL(req.url, origin);
      if (url.origin !== origin) throw fail(403, 'Origin mismatch');
      if (url.pathname === '/' && ['GET', 'HEAD'].includes(req.method)) {
        const ui = await readFile(new URL('./web-ui.html', import.meta.url));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
        res.end(req.method === 'HEAD' ? undefined : ui); return;
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        if (req.headers.origin !== origin && !bearer(req)) throw fail(403, '登录需要同源请求');
        const data = await readJson(req);
        if (typeof data.token !== 'string' || !equal(data.token, token)) throw fail(401, '登录链接无效');
        res.setHeader('Set-Cookie', `codex_wechat_session=${cookieSecret}; HttpOnly; SameSite=Strict; Path=/`);
        json(res, 200, { ok: true }); return;
      }
      const rejection = requestRejection(req);
      if (rejection !== undefined) throw fail(rejection, '需要本机登录');
      if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) throw fail(413, '请求过大');
      for (const route of routes) {
        if (url.pathname === route.path || url.pathname.startsWith(route.path + '/')) {
          await route.handler(req, res); return;
        }
      }
      if (url.pathname === '/api/pending' && req.method === 'GET') {
        json(res, 200, [...pending.values()].map(entry => entry.public)); return;
      }
      if (url.pathname === '/api/answer' && req.method === 'POST') {
        const data = await readJson(req);
        if (!answer(data.id, data.answer)) throw fail(409, '请求已处理、已过期或回答无效');
        json(res, 200, { ok: true }); return;
      }
      const api = ctx.get('hostApi');
      if (!api) throw fail(503, '宿主尚未就绪');
      let result;
      if (req.method === 'GET' && url.pathname === '/api/projects') result = await api.projects();
      else if (req.method === 'POST' && url.pathname === '/api/projects') {
        const data = await readJson(req);
        if (typeof data.path !== 'string' || !data.path.trim() || data.title !== undefined && typeof data.title !== 'string') throw fail(400, '请输入项目完整路径');
        result = await api.registerProject({ path:data.path, title:data.title });
      }
      else if (req.method === 'GET' && url.pathname === '/api/chats') {
        const cwd = url.searchParams.get('cwd') ?? '';
        const id = url.searchParams.get('nativeProjectId');
        if (id === null) result = await api.chats(cwd);
        else {
          validateProject(cwd, id);
          const matches = (await api.projects()).filter(p => sameRoot(p.path ?? p.cwd, cwd));
          if (!matches.some(p => p.nativeProjectId === id)) throw fail(409, '项目已变化，请刷新列表后重新选择');
          // Older desktop conversations have only a directory. Keep them separate from assigned chats.
          result = (await api.chats(cwd)).filter(c => !c.nativeProjectId || c.nativeProjectId === id);
          if (matches.length > 1) result = result.map(c => c.nativeProjectId ? c : { ...c, unassigned:true });
        }
      }
      else if (req.method === 'GET' && url.pathname === '/api/history') result = await api.history(url.searchParams.get('id') ?? '');
      else if (req.method === 'GET' && url.pathname === '/api/settings') result = await api.settings();
      else if (req.method === 'POST' && url.pathname === '/api/chat') {
        const data = await readJson(req);
        if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 32000) throw fail(400, '请输入有效消息');
        if (data.nativeProjectId !== undefined) validateProject(data.cwd, data.nativeProjectId);
        result = await api.send({ sessionId: data.sessionId, cwd: data.cwd, nativeProjectId: data.nativeProjectId, text: data.text });
      } else if (req.method === 'POST' && url.pathname === '/api/stop') {
        const data = await readJson(req);
        if (typeof data.sessionId !== 'string' || !data.sessionId) throw fail(400, '缺少会话编号');
        result = await api.stop(data.sessionId);
      } else throw fail(404, '没有这个地址');
      json(res, 200, result ?? { ok: true });
    } catch (error) {
      if (!res.headersSent && !res.destroyed) json(res, error.status ?? 500, { error: error.message ?? '请求失败' });
      else if (!res.writableEnded) res.end();
    }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  return {
    get token() { return token; },
    get hasPending() { return pending.size > 0; },
    get origin() { return origin; }, get urlorigin() { return origin; },
    get url() { return origin ? origin + '/#' + encodeURIComponent(token) : undefined; },
    start() {
      if (closed) return Promise.reject(new Error('Web host closed'));
      return started ??= new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', reject);
          origin = `http://127.0.0.1:${server.address().port}`;
          resolve(origin);
        });
      });
    },
    interaction(request) {
      if (closed) return Promise.reject(new Error('Web host closed'));
      const id = request.id ?? randomUUID();
      if (pending.has(id)) return Promise.reject(new Error('Duplicate interaction'));
      const kind = request.kind === 'approval' ? 'approval' : 'question';
      const expires = request.expires ?? Date.now() + (request.timeoutMs ?? 900000);
      const questions = (request.questions ?? []).map(q => ({
        id: q.id, question: q.question, header: q.header, multi_select: Boolean(q.multi_select),
        options: (q.options ?? []).map(o => ({ label: o.label, description: o.description })),
      }));
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal: request.signal,
          public: { id, kind, expires, sessionId: request.agent?.session?.id ?? request.sessionId,
            toolName: request.toolName, ...(request.operation ? {operation:request.operation} : {}), reason: request.displayReason ?? request.reason ?? request.prompt, questions } };
        entry.onAbort = () => finish(id, undefined, new Error('Interaction cancelled'));
        entry.timer = setTimeout(() => finish(id, undefined, new Error('Interaction expired')), Math.max(0, expires - Date.now()));
        entry.timer.unref?.(); pending.set(id, entry);
        request.signal?.addEventListener('abort', entry.onAbort, { once: true });
        if (request.signal?.aborted) entry.onAbort();
      });
    },
    answer,
    close() {
      return closing ??= (async () => {
        closed = true;
        for (const id of pending.keys()) finish(id, undefined, new Error('Web host closed'));
        routes.clear();
        if (started) {
          await started.catch(() => {});
          await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        }
      })();
    },
  };
}
