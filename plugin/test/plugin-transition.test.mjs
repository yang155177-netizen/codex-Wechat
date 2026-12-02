import test from 'node:test'
import assert from 'node:assert/strict'
import { PluginTransition } from '../host/plugin-transition.mjs'

test('dispatch stays synchronous while ready and drains serially before requests resume',async()=>{
  const gate=new PluginTransition(),seen=[]
  gate.dispatch(n=>seen.push(n),0);assert.deepEqual(seen,[0])
  const end=gate.begin();let release
  gate.dispatch(async n=>{seen.push(n);await new Promise(r=>release=r);seen.push('done')},1)
  gate.dispatch(n=>seen.push(n),2)
  const waiter=gate.wait().then(()=>seen.push('ready'))
  assert.deepEqual(seen,[0]);assert.throws(()=>gate.begin(),/progress/)
  const draining=end();await Promise.resolve()
  gate.dispatch(n=>seen.push(n),3)
  assert.deepEqual(seen,[0,1]);release();await draining;await waiter
  assert.deepEqual(seen,[0,1,'done',2,3,'ready']);await end()
})
test('aborted waits never resume and close rejects outstanding work',async()=>{
  const gate=new PluginTransition(),end=gate.begin(),abort=new AbortController()
  const canceled=assert.rejects(gate.wait(abort.signal),/cancelled/);abort.abort(Error('cancelled'));await canceled
  const pending=assert.rejects(gate.wait(),/closed/);gate.close();await pending
  await assert.rejects(end(),/closed/);await assert.rejects(gate.wait(),/closed/)
})
test('count overflow fails closed, reports once, and cannot claim successful drain',async()=>{
  const errors=[],seen=[],gate=new PluginTransition({maxEvents:1,onOverflow:e=>errors.push(e)})
  const end=gate.begin(),pending=assert.rejects(gate.wait(),/capacity/)
  gate.dispatch(n=>seen.push(n),1);gate.dispatch(n=>seen.push(n),2)
  gate.dispatch(n=>seen.push(n),3)
  await pending;await assert.rejects(end(),/capacity/)
  assert.equal(errors.length,1);assert.deepEqual(seen,[])
})
test('byte bounds count UTF-8 and invalid serialization also fails closed',async()=>{
  const gate=new PluginTransition({maxBytes:5}),end=gate.begin()
  gate.dispatch(()=>assert.fail('must not dispatch'),'汉字')
  await assert.rejects(end(),/capacity/)
  const other=new PluginTransition(),finish=other.begin(),cycle={};cycle.self=cycle
  other.dispatch(()=>assert.fail('must not dispatch'),cycle)
  await assert.rejects(finish(),/serializ/)
})
test('failed dispatch prevents later observations and readiness',async()=>{
  const gate=new PluginTransition(),end=gate.begin(),seen=[]
  gate.dispatch(()=>{throw Error('delivery failed')},{})
  gate.dispatch(()=>seen.push('late'),{})
  await assert.rejects(end(),/delivery failed/);await assert.rejects(gate.wait(),/delivery failed/)
  assert.deepEqual(seen,[])
})
