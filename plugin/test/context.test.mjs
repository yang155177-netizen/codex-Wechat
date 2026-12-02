import test from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../host/context.mjs';

test('prepend waterfall preserves async next and does not run later handlers twice', async () => {
  const ctx = createContext({ sample: 1 });
  const order = [];
  ctx.on('approval', async () => { order.push('terminal'); return 'allowed'; });
  ctx.on('approval', async (request, next) => {
    order.push(request.id); const result = await next(); assert.equal(await next(), result); return result;
  }, { prepend: true });
  assert.equal(await ctx.waterfall('approval', { id: 'first' }), 'allowed');
  assert.deepEqual(order, ['first', 'terminal']);
  assert.equal(ctx.get('sample'), 1);
});

test('emit awaits listeners and effect disposal awaits asynchronous cleanups', async () => {
  const ctx = createContext(); const seen = [];
  ctx.on('event', async (a, b) => { await Promise.resolve(); seen.push(a + b); });
  await ctx.emit('event', 1, 2);
  ctx.effect(async () => { await Promise.resolve(); return async () => { await Promise.resolve(); seen.push('disposed'); }; });
  await ctx.dispose(); await ctx.dispose();
  assert.deepEqual(seen, [3, 'disposed']);
});

test('inject starts once dependencies exist and is disposed', async () => {
  const ctx = createContext(); const seen = [];
  ctx.inject(['a', 'b'], (bound) => { seen.push(bound.get('a')); return () => seen.push('end'); });
  ctx.set('a', 42); assert.deepEqual(seen, []);
  ctx.set('b', true); ctx.set('b', false);
  assert.deepEqual(seen, [42]);
  await ctx.dispose(); assert.deepEqual(seen, [42, 'end']);
});

test('dispose waits for an already-started effect cleanup', async () => {
  const ctx = createContext(); let release; let done = false;
  const stop = ctx.effect(() => async () => {
    await new Promise(resolve => { release = resolve; }); done = true;
  });
  const cleanup = stop(); await Promise.resolve();
  const disposal = ctx.dispose();
  let returned = false; disposal.then(() => { returned = true; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(returned, false);
  release(); await cleanup; await disposal; assert.equal(done, true);
});
