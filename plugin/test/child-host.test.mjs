import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createContext} from '../host/context.mjs'
import {CodexHost} from '../host/codex-host.mjs'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
const commandMethod='item/commandExecution/requestApproval'
const started=(threadId,turnId)=>({method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress'}}})
const completed=(threadId,turnId)=>({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
const spawned=(threadId,turnId,receiverThreadIds)=>({method:'item/completed',params:{threadId,turnId,
  item:{id:'spawn',type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',senderThreadId:threadId,receiverThreadIds}}})

async function fixture(t){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'cw-child-host-'))
  const cwd=path.join(base,'project'),stateDir=path.join(base,'state')
  fs.mkdirSync(cwd);fs.mkdirSync(stateDir)
  const ctx=createContext(),calls=[],approvals=[]
  let notification,serverRequest,native=0,sequence=0
  const rpc={start:async()=>{},close:async()=>{},onNotification(fn){notification=fn},onRequest(fn){serverRequest=fn},
    async request(method,params){
      calls.push({method,params})
      if(method==='thread/start')return {thread:{id:'root-'+ ++native,cwd}}
      if(method==='turn/start')return {turn:{id:'turn-'+params.threadId}}
      if(method==='model/list')return {data:[]}
      return {}
    }}
  const catalog={threads:()=>[],listWorkspaces:()=>[{path:cwd,title:'Project'}],readMessages:()=>[]}
  const host=new CodexHost(ctx,{rpc,catalog,stateDir})
  await host.start()
  ctx.on('approval/request',async request=>{approvals.push(request);return 'allowed-once'})
  t.after(async()=>{
    await host.close();await ctx.dispose()
    assert.equal(path.dirname(path.resolve(base)),path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('cw-child-host-'))
    fs.rmSync(base,{recursive:true,force:true})
  })
  const owner=async id=>{
    const {agent}=await host.create({sessionId:id,meta:{cwd}})
    agent.followup({role:'user',content:[{type:'text',text:'fixture task'}]})
    await tick()
    return {agent,threadId:host.saved[id].nativeId,turnId:agent.active.nativeId}
  }
  const emit=event=>notification(event)
  const child=async(root,id='child',turn='child-turn')=>{
    await emit(spawned(root.threadId,root.turnId,[id]));await emit(started(id,turn))
    return {threadId:id,turnId:turn}
  }
  const approval=(scope,extra={},method=commandMethod)=>serverRequest(method,
    {...scope,itemId:'operation',command:'echo fixture',cwd,...extra},'request-'+ ++sequence)
  return {host,ctx,rpc,calls,approvals,owner,emit,child,approval,cwd}
}

test('verified child approvals route to their own bot and cannot be stolen by another active bot',async t=>{
  const f=await fixture(t),a=await f.owner('bot-a'),b=await f.owner('bot-b')
  const ca=await f.child(a,'child-a','turn-a'),cb=await f.child(b,'child-b','turn-b')
  await f.emit(spawned(b.threadId,b.turnId,['child-a',a.threadId]))
  assert.deepEqual(await f.approval(ca),{decision:'accept'})
  assert.deepEqual(await f.approval(cb),{decision:'accept'})
  assert.deepEqual(f.approvals.map(request=>request.agent),[a.agent,b.agent])
  assert.equal(a.agent.active.nativeId,a.turnId)
  assert.equal(b.agent.active.nativeId,b.turnId)
})

test('unknown child approval is denied without reaching either bot owner',async t=>{
  const f=await fixture(t);await f.owner('bot-a');await f.owner('bot-b')
  await f.emit(started('foreign-child','foreign-turn'))
  await assert.rejects(f.approval({threadId:'foreign-child',turnId:'foreign-turn'}),/active turn/)
  assert.equal(f.approvals.length,0)
})

test('child approval waits for out-of-order spawn proof before reaching the verified owner',async t=>{
  const f=await fixture(t),root=await f.owner('bot-a')
  const pending=f.approval({threadId:'late-child',turnId:'late-turn'})
  await tick();assert.equal(f.approvals.length,0)
  await f.emit(started('late-child','late-turn'))
  await tick();assert.equal(f.approvals.length,0)
  await f.emit(spawned(root.threadId,root.turnId,['late-child']))
  assert.deepEqual(await pending,{decision:'accept'})
  assert.equal(f.approvals[0].agent,root.agent)
})

test('root cancellation interrupts its child and root without stopping another bot',async t=>{
  const f=await fixture(t),a=await f.owner('bot-a'),b=await f.owner('bot-b')
  const ca=await f.child(a,'child-a','turn-a');await f.child(b,'child-b','turn-b')
  await a.agent.cancel()
  const interrupted=f.calls.filter(call=>call.method==='turn/interrupt').map(call=>call.params)
  assert.deepEqual(interrupted,[ca,{threadId:a.threadId,turnId:a.turnId}])
  await assert.rejects(f.approval(ca),/active turn/)
  assert.equal(b.agent.active.cancelled,undefined)
})

test('root completion revokes child approval authority and stops the surviving child',async t=>{
  const f=await fixture(t),root=await f.owner('bot-a'),child=await f.child(root)
  await f.emit(completed(root.threadId,root.turnId));await tick()
  assert.equal(root.agent.active,null)
  await assert.rejects(f.approval(child),/active turn/)
  assert.equal(f.approvals.length,0)
  assert.ok(f.calls.some(call=>call.method==='turn/interrupt'&&call.params.threadId===child.threadId))
})

test('child completion cannot finish its running root or another bot turn',async t=>{
  const f=await fixture(t),a=await f.owner('bot-a'),b=await f.owner('bot-b'),child=await f.child(a)
  await f.emit(completed(child.threadId,child.turnId))
  assert.equal(a.agent.active.nativeId,a.turnId)
  assert.equal(b.agent.active.nativeId,b.turnId)
  assert.equal(f.calls.filter(call=>call.method==='turn/interrupt').length,0)
})

test('failed child interruption stops the backend and all owners including queued turns',async t=>{
  const f=await fixture(t),a=await f.owner('bot-a'),b=await f.owner('bot-b')
  await f.child(a)
  b.agent.followup({role:'user',content:[{type:'text',text:'must not run'}]})
  let closes=0
  f.rpc.close=async()=>{closes++}
  const request=f.rpc.request.bind(f.rpc)
  f.rpc.request=async(method,params)=>{
    if(method==='turn/interrupt'&&params.threadId==='child')throw Error('fixture interrupt failed')
    return request(method,params)
  }
  await assert.rejects(a.agent.cancel(),/fixture interrupt failed/)
  await tick()
  assert.equal(closes,1)
  assert.equal(f.host.closed,true)
  assert.equal(a.agent.active,null)
  assert.equal(b.agent.active,null)
  assert.equal(b.agent.queue.length,0)
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,2)
})

test('late child interruption failure after root completion stops the other running owner',async t=>{
  const f=await fixture(t),a=await f.owner('bot-a'),b=await f.owner('bot-b')
  await f.emit(completed(a.threadId,a.turnId))
  let closes=0
  f.rpc.close=async()=>{closes++}
  const request=f.rpc.request.bind(f.rpc)
  f.rpc.request=async(method,params)=>{
    if(method==='turn/interrupt'&&params.threadId==='late-child')throw Error('late interrupt failed')
    return request(method,params)
  }
  await f.emit(started('late-child','late-turn'))
  await assert.rejects(f.emit(spawned(a.threadId,a.turnId,['late-child'])),/late interrupt failed/)
  await tick()
  assert.equal(closes,1)
  assert.equal(b.agent.active,null)
  assert.equal(f.host.closed,true)
})

test('child cleanup failure during normal root completion clears every owner without recursive shutdown',async t=>{
  const f=await fixture(t),a=await f.owner('bot-a'),b=await f.owner('bot-b')
  await f.child(a)
  b.agent.followup({role:'user',content:[{type:'text',text:'queued work'}]})
  const idle=b.agent.whenIdle()
  let closes=0
  f.rpc.close=async()=>{closes++;void f.host.failBackend()}
  const request=f.rpc.request.bind(f.rpc)
  f.rpc.request=async(method,params)=>{
    if(method==='turn/interrupt'&&params.threadId==='child')throw Error('completion cleanup failed')
    return request(method,params)
  }
  await f.emit(completed(a.threadId,a.turnId))
  await tick();await idle
  assert.equal(closes,1)
  assert.equal(a.agent.active,null)
  assert.equal(b.agent.active,null)
  assert.equal(b.agent.queue.length,0)
  assert.equal(f.host.closed,true)
  assert.throws(()=>b.agent.followup({role:'user',content:[]}),/Host closed/)
})

test('child file approvals use the item cached under the exact child turn, not another bot item ID',async t=>{
  const f=await fixture(t),a=await f.owner('bot-a'),b=await f.owner('bot-b')
  const ca=await f.child(a,'child-a','turn-a'),cb=await f.child(b,'child-b','turn-b')
  for(const [scope,filename,diff]of [[ca,'a.txt','+owner A'],[cb,'b.txt','+owner B']]){
    await f.emit({method:'item/started',params:{...scope,item:{id:'same-item',type:'fileChange',
      changes:[{path:path.join(f.cwd,filename),kind:{type:'add'},diff}]}}})
  }
  assert.deepEqual(await f.approval(ca,{itemId:'same-item'},'item/fileChange/requestApproval'),{decision:'accept'})
  assert.equal(f.approvals[0].agent,a.agent)
  assert.match(f.approvals[0].reason,/a\.txt/)
  assert.match(f.approvals[0].reason,/\+owner A/)
  assert.doesNotMatch(f.approvals[0].reason,/b\.txt|\+owner B/)
  await assert.rejects(f.approval(cb,{itemId:'missing-item'},'item/fileChange/requestApproval'),/Missing file change preview/)
  assert.equal(f.approvals.length,1)
})
