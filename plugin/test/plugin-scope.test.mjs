import test from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../host/context.mjs';
import { createPluginScope } from '../host/plugin-scope.mjs';

test('scope cleanup removes its handlers and preserves parent services and effects', async () => {
  const backend = {};
  const parent = createContext({ backend });
  const calls = [];
  parent.on('message', () => calls.push('parent'));
  parent.effect(() => () => calls.push('backend closed'));
  const scope = createPluginScope(parent);
  assert.equal(scope.get('backend'), backend);
  scope.on('message', () => calls.push('scope'));
  scope.effect(() => () => calls.push('scope stopped'));
  await scope.emit('message');
  await scope.dispose();
  await parent.emit('message');
  assert.deepEqual(calls, ['parent', 'scope', 'scope stopped', 'parent']);
  assert.equal(parent.get('backend'), backend);
  await parent.dispose();
});

test('disposal awaits asynchronous effect startup and cleanup and is idempotent', async () => {
  const parent = createContext();
  const scope = createPluginScope(parent);
  let finishStart;
  let finishCleanup;
  let cleanupCount = 0;
  scope.effect(() => new Promise(resolve => { finishStart = resolve; }));
  const stopping = scope.dispose();
  assert.equal(scope.dispose(), stopping);
  let stopped = false;
  stopping.then(() => { stopped = true; });
  finishStart(() => { cleanupCount++; return new Promise(resolve => { finishCleanup = resolve; }); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  finishCleanup();
  await stopping;
  assert.equal(cleanupCount, 1);
  await parent.dispose();
});

test('repeated scopes leave no listeners or parent effect and injection records', async () => {
  const parent = createContext({ tools: {} });
  let parentEffects = 0;
  let parentInjections = 0;
  const effect = parent.effect;
  const inject = parent.inject;
  parent.effect = (...args) => { parentEffects++; return effect(...args); };
  parent.inject = (...args) => { parentInjections++; return inject(...args); };
  let hits = 0;
  let stopped = 0;
  for (let i = 0; i < 30; i++) {
    const scope = createPluginScope(parent);
    scope.inject(['tools'], ctx => {
      assert.equal(ctx, scope);
      ctx.on('message', () => hits++);
      return () => stopped++;
    });
    await parent.emit('message');
    assert.equal(hits, i + 1);
    await scope.dispose();
    await parent.emit('message');
    assert.equal(hits, i + 1);
  }
  assert.equal(stopped, 30);
  assert.equal(parentEffects, 0);
  assert.equal(parentInjections, 0);
  await parent.dispose();
});

test('pending injection activates once when parent services arrive and owns cleanup', async () => {
  const parent = createContext();
  const scope = createPluginScope(parent);
  let started = 0;
  let stopped = 0;
  scope.inject(['late'], ctx => {
    assert.equal(ctx.get('late'), 'ready');
    started++;
    return () => stopped++;
  });
  assert.equal(started, 0);
  parent.set('late', 'ready');
  parent.set('late', 'again');
  assert.equal(started, 1);
  await scope.dispose();
  assert.equal(stopped, 1);
  await parent.dispose();
});

test('pending injections never activate after scope disposal or explicit cancellation', async () => {
  const parent = createContext();
  const scope = createPluginScope(parent);
  let started = 0;
  scope.inject(['late'], () => started++);
  const cancel = scope.inject(['cancelled'], () => started++);
  await cancel();
  parent.set('cancelled', true);
  await scope.dispose();
  parent.set('late', true);
  assert.equal(started, 0);
  await parent.dispose();
});

test('delayed injection subscriptions are released on activation, cancellation, and disposal', async () => {
  const parent = createContext();
  const watch = parent.watchServices;
  let watchers = 0;
  parent.watchServices = callback => {
    watchers++;
    const stop = watch(callback);
    let active = true;
    return () => {
      if (active) { active = false; watchers--; }
      stop();
    };
  };
  for (let i = 0; i < 30; i++) {
    const scope = createPluginScope(parent);
    const name = `late-${i}`;
    const cancel = scope.inject([name], () => {});
    assert.equal(watchers, 1);
    if (i % 3 === 0) parent.set(name, true);
    if (i % 3 === 1) await cancel();
    await scope.dispose();
    assert.equal(watchers, 0);
  }
  await parent.dispose();
});

test('captured approval listener falls through after disposal without stealing approval', async () => {
  const parent = createContext();
  const scope = createPluginScope(parent);
  let staleCalls = 0;
  scope.on('approval', () => { staleCalls++; return 'stolen'; }, { prepend: true });
  parent.on('approval', () => 'parent approval');
  const approval = parent.waterfall('approval', {});
  const stopping = scope.dispose();
  assert.equal(await approval, 'parent approval');
  await stopping;
  assert.equal(staleCalls, 0);
  await parent.dispose();
});

test('captured emitted listeners do not run after disposal', async () => {
  const parent = createContext();
  const scope = createPluginScope(parent);
  let calls = 0;
  scope.on('message', () => calls++);
  const emission = parent.emit('message');
  await scope.dispose();
  await emission;
  assert.equal(calls, 0);
  await parent.dispose();
});

test('scope delegates waterfall while active and refuses new work after disposal', async () => {
  const parent = createContext();
  const scope = createPluginScope(parent);
  parent.on('approval', (request, next) => request.allowed ? 'ok' : next());
  assert.equal(await scope.waterfall('approval', { allowed: true }), 'ok');
  assert.equal(await scope.waterfall('approval', {}, () => 'fallback'), 'fallback');
  await scope.dispose();
  assert.throws(() => scope.on('event', () => {}), /disposed/i);
  assert.throws(() => scope.effect(() => {}), /disposed/i);
  assert.throws(() => scope.inject([], () => {}), /disposed/i);
  await assert.rejects(scope.waterfall('approval', {}), /disposed/i);
  await scope.emit('approval', {});
  await parent.dispose();
});
