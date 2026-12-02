import test from 'node:test'
import assert from 'node:assert/strict'
import {ChildThreads} from '../host/child-threads.mjs'

const spawned=(parent,turn,children,tool='spawnAgent')=>({method:'item/completed',params:{threadId:parent,turnId:turn,
  item:{id:'spawn',type:'collabAgentToolCall',tool,status:'completed',senderThreadId:parent,receiverThreadIds:children,agentsStates:{}}}})
const started=(threadId,turnId)=>({method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress'}}})

test('only an observed spawn in an owned current parent turn establishes ownership',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{}}),owner={alias:'wechat-a'}
  tree.registerRoot('root','root-turn',owner)
  await tree.observe(started('child','child-turn'))
  assert.equal(tree.resolve('child','child-turn'),null)
  await tree.observe(spawned('root','root-turn',['child'],'sendInput'))
  assert.equal(tree.resolve('child','child-turn'),null)
  await tree.observe(spawned('root','old-turn',['child']))
  assert.equal(tree.resolve('child','child-turn'),null)
  await tree.observe(spawned('root','root-turn',['child']))
  assert.equal(tree.resolve('child','child-turn').owner,owner)
  assert.equal(tree.resolve('child','old-child-turn'),null)
  assert.equal(tree.resolve('unrelated','child-turn'),null)
})

test('request can wait for out-of-order parent proof without authorizing unknown threads',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{}});tree.registerRoot('root','rt','a')
  const waiting=tree.waitForOwner({threadId:'child',turnId:'ct'},{timeoutMs:200})
  await tree.observe(started('child','ct'));await tree.observe(spawned('root','rt',['child']))
  assert.equal((await waiting).owner,'a')
  await assert.rejects(tree.waitForOwner({threadId:'stranger',turnId:'ct'},{timeoutMs:10}),/not verified/)
})

test('nested children remain scoped to the original owner despite notification races',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{}});tree.registerRoot('root','rt','a')
  await tree.observe(started('grandchild','gt'))
  await tree.observe(started('child','ct'))
  await tree.observe(spawned('child','ct',['grandchild']))
  await tree.observe(spawned('root','rt',['child']))
  assert.equal(tree.resolve('grandchild','gt').owner,'a')
  assert.equal(tree.resolve('grandchild','gt').parentThreadId,'child')
})

test('different bot roots cannot claim each other or reparent verified descendants',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{}})
  tree.registerRoot('root-a','at','a');tree.registerRoot('root-b','bt','b')
  await tree.observe(spawned('root-a','at',['child']));await tree.observe(started('child','ct'))
  await tree.observe(spawned('root-b','bt',['child','root-a']))
  assert.equal(tree.resolve('child','ct').owner,'a');assert.equal(tree.resolve('root-a','at').owner,'a')
  const spoof=spawned('root-a','at',['intruder']);spoof.params.item.senderThreadId='root-b'
  await tree.observe(spoof);await tree.observe(started('intruder','it'))
  assert.equal(tree.resolve('intruder','it'),null)
})

test('root stop revokes ownership immediately and interrupts every current descendant',async()=>{
  const interrupted=[];let release
  const gate=new Promise(resolve=>{release=resolve})
  const tree=new ChildThreads({interrupt:async target=>{interrupted.push(target);await gate}})
  tree.registerRoot('root','rt','a')
  await tree.observe(spawned('root','rt',['child']));await tree.observe(started('child','ct'))
  await tree.observe(spawned('child','ct',['grandchild']));await tree.observe(started('grandchild','gt'))
  const stopping=tree.stopRoot('root','rt')
  assert.equal(tree.resolve('child','ct'),null)
  await assert.rejects(tree.waitForOwner({threadId:'child',turnId:'ct'}),/stopped/)
  release();await stopping
  assert.deepEqual(interrupted,[{threadId:'child',turnId:'ct'},{threadId:'grandchild',turnId:'gt'}])
})

test('late spawn proof and child turn after root completion are stopped',async()=>{
  const interrupted=[];const tree=new ChildThreads({interrupt:async p=>interrupted.push(p)})
  tree.registerRoot('root','rt','a');await tree.completeRoot('root','rt')
  await tree.observe(started('late-child','ct'));await tree.observe(spawned('root','rt',['late-child']))
  assert.equal(tree.resolve('late-child','ct'),null)
  assert.deepEqual(interrupted,[{threadId:'late-child',turnId:'ct'}])
})

test('new root turn does not inherit approval authority over old children',async()=>{
  const interrupted=[];const tree=new ChildThreads({interrupt:async p=>interrupted.push(p)})
  tree.registerRoot('root','rt1','a');await tree.observe(spawned('root','rt1',['old-child']))
  await tree.stopRoot('root','rt1');tree.registerRoot('root','rt2','a')
  await tree.observe(started('old-child','late-turn'))
  assert.equal(tree.resolve('old-child','late-turn'),null)
  assert.deepEqual(interrupted,[{threadId:'old-child',turnId:'late-turn'}])
})

test('completed child turns and abort signals cannot authorize pending approvals',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{}});tree.registerRoot('root','rt','a')
  await tree.observe(spawned('root','rt',['child']));await tree.observe(started('child','ct'))
  await tree.observe({method:'turn/completed',params:{threadId:'child',turn:{id:'ct',status:'completed'}}})
  assert.equal(tree.resolve('child','ct'),null)
  const abort=new AbortController();const pending=tree.waitForOwner({threadId:'unknown',turnId:'ut'},{signal:abort.signal})
  abort.abort();await assert.rejects(pending,/aborted/)
})

test('unknown-parent observations are bounded and interruption failure remains visible',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{throw Error('interrupt unavailable')},maxPending:2})
  tree.registerRoot('root','rt','a')
  await tree.observe(started('unknown1','u1'));await tree.observe(started('unknown2','u2'))
  await assert.rejects(tree.observe(started('unknown3','u3')),/limit/)
  await tree.observe(spawned('root','rt',['unknown1']))
  await assert.rejects(tree.stopRoot('root','rt'),/interrupt unavailable/)
  assert.equal(tree.resolve('unknown1','u1'),null)
})

test('finished grandparent turn cannot leak a late descendant into a newer turn',async()=>{
  const stopped=[];const tree=new ChildThreads({interrupt:async target=>stopped.push(target)})
  tree.registerRoot('root','old','a');await tree.stopRoot('root','old');tree.registerRoot('root','new','a')
  await tree.observe(started('late','lt'));await tree.observe(spawned('root','old',['late']))
  assert.equal(tree.resolve('late','lt'),null)
  assert.equal(tree.resolve('root','new').owner,'a')
  assert.deepEqual(stopped,[{threadId:'late',turnId:'lt'}])
})

test('hundreds of ordinary completed turns do not consume the active thread budget',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{},maxThreads:4,maxRetired:4})
  for(let i=0;i<600;i++){
    tree.registerRoot('root',`turn-${i}`,'owner')
    await tree.completeRoot('root',`turn-${i}`)
  }
  tree.registerRoot('root','current','owner')
  await tree.observe(spawned('root','turn-0',['ancient-child']))
  await tree.observe(started('ancient-child','ancient-turn'))
  assert.equal(tree.resolve('ancient-child','ancient-turn'),null)
  assert.equal(tree.resolve('root','current').owner,'owner')
  assert.equal(tree.pendingSpawns.size,0)
  assert.ok(tree.generations.size<=5)
})

test('finished descendants and old root handles are bounded across separate chats',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{},maxThreads:4,maxRetired:6})
  for(let i=0;i<100;i++){
    tree.registerRoot(`root-${i}`,'rt','owner')
    await tree.observe(spawned(`root-${i}`,'rt',[`child-${i}`]))
    await tree.observe(started(`child-${i}`,'ct'))
    await tree.observe({method:'turn/completed',params:{threadId:`child-${i}`,turn:{id:'ct'}}})
    await tree.completeRoot(`root-${i}`,'rt')
  }
  assert.ok(tree.generations.size+tree.children.size<=6)
  assert.ok(tree.roots.size<=6)
  assert.equal(tree.resolve('child-0','ct'),null)
})

test('an already surfaced interruption failure does not poison unrelated notifications',async()=>{
  const tree=new ChildThreads({interrupt:async()=>{throw Error('stop failed')}})
  tree.registerRoot('root','rt','owner');await tree.observe(spawned('root','rt',['child']))
  await tree.observe(started('child','ct'))
  await assert.rejects(tree.stopRoot('root','rt'),/stop failed/)
  // The caller must close its owned backend after the first failed stop. Further
  // notifications arriving during that teardown must not repeatedly throw it.
  await tree.observe({method:'turn/completed',params:{threadId:'unrelated',turn:{id:'ut'}}})
  assert.equal(tree.resolve('child','ct'),null)
  assert.throws(()=>tree.registerRoot('another-root','another-turn','owner'),/close the owned backend/)
})

test('source-verified proof can resume the same parent child only after the previous root turn retires',async()=>{
 const tree=new ChildThreads({interrupt:async()=>{}}),owner={}
 tree.registerRoot('root','first',owner);await tree.observe(spawned('root','first',['child']));await tree.observe(started('child','old-child-turn'))
 await tree.completeRoot('root','first');tree.registerRoot('root','second',owner)
 await tree.verifyChild({threadId:'root',turnId:'second',childThreadId:'child'})
 assert.equal(tree.resolve('child','old-child-turn'),null)
 await tree.observe(started('child','new-child-turn'));assert.equal(tree.resolve('child','new-child-turn')?.rootTurnId,'second')
 await tree.observe(started('child','old-child-turn'));assert.equal(tree.resolve('child','old-child-turn'),null)
})
test('source-verified reuse cannot transfer live or foreign child ownership',async()=>{
 const tree=new ChildThreads({interrupt:async()=>{}}),a={},b={}
 tree.registerRoot('a','at',a);tree.registerRoot('b','bt',b);await tree.observe(spawned('a','at',['child']));await tree.observe(started('child','ct'))
 await tree.verifyChild({threadId:'b',turnId:'bt',childThreadId:'child'});assert.equal(tree.resolve('child','ct')?.owner,a)
 await tree.completeRoot('a','at');await tree.verifyChild({threadId:'b',turnId:'bt',childThreadId:'child'});await tree.observe(started('child','ct2'));assert.equal(tree.resolve('child','ct2'),null)
 tree.registerRoot('a','at2',b);await tree.verifyChild({threadId:'a',turnId:'at2',childThreadId:'child'});assert.equal(tree.resolve('child','ct2'),null)
})
