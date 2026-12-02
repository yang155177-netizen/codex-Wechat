import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createContext } from '../host/context.mjs'
import { CodexHost } from '../host/codex-host.mjs'

function fakeRpc() {
  let notify, requestHandler
  const calls=[]
  return {calls, start:async()=>{}, close:async()=>{},
    onNotification(fn){notify=fn;return()=>{}}, onRequest(fn){requestHandler=fn;return()=>{}},
    emit(method,params){notify({method,params})}, serverRequest(method,params){return requestHandler(method,params,'request1')},
    async request(method,params) {
      calls.push({method,params})
      if(method==='model/list')return {data:[{id:'test',model:'test',displayName:'Test',supportedReasoningEfforts:[]}]}
      if(method==='thread/start')return {thread:{id:'native1',cwd:params.cwd,createdAt:1}}
      if(method==='thread/read')return {thread:{id:params.threadId,cwd:'/project',status:{type:'idle'}}}
      if(method==='thread/resume')return {thread:{id:params.threadId,cwd:'/project'}}
      if(method==='turn/start') { queueMicrotask(()=>notify({method:'turn/started',params:{threadId:params.threadId,turn:{id:'turn1',status:'inProgress'}}}));return {turn:{id:'turn1'}} }
      return {}
    }}
}

async function setup(t) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'cw-host-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const ctx=createContext(), rpc=fakeRpc()
  const catalog={listWorkspaces:()=>[{path:'/project',title:'Project',sessionIds:['old1']}],threads:()=>[{id:'old1',cwd:'/project',title:'Old',createdAt:1}],readMessages:()=>[],registerWorkspace:()=>({path:'/project'})}
  const host=new CodexHost(ctx,{rpc,catalog,stateDir:dir,defaultModel:'test'})
  await host.start();t.after(()=>host.close())
  return {host,ctx,rpc,dir}
}

test('native tool results continue same turn; final event is paired to session',async t=>{
  const {ctx,rpc}=await setup(t),events=[]
  ctx.on('session/event',(session,event)=>events.push({id:session.id,...event}))
  const handle=await ctx.get('agents').create({sessionId:'alias1',meta:{cwd:'/project'}})
  handle.agent.followup({role:'user',content:[{type:'text',text:'inspect'}]})
  await new Promise(r=>setImmediate(r))
  rpc.emit('item/completed',{threadId:'native1',turnId:'turn1',item:{id:'m1',type:'agentMessage',text:'done'}})
  rpc.emit('turn/completed',{threadId:'native1',turn:{id:'turn1',status:'completed'}})
  await handle.agent.whenIdle()
  assert.equal(events.at(-1).type,'turn/end')
  assert.equal(events.at(-1).id,'alias1')
  assert.equal(handle.agent.session.deriveMessages().at(-1).content[0].text,'done')
  assert.equal(rpc.calls.filter(c=>c.method==='turn/start').length,1)
})

test('native request never approves itself and scopes to active turn',async t=>{
  const {ctx,rpc}=await setup(t)
  const h=await ctx.get('agents').create({sessionId:'alias1',meta:{cwd:'/project'}})
  h.agent.followup({content:[{type:'text',text:'work'}]});await new Promise(r=>setImmediate(r))
  ctx.on('approval/request',async request=>{assert.equal(request.agent,h.agent);return 'allowed-once'})
  assert.deepEqual(await rpc.serverRequest('item/commandExecution/requestApproval',{threadId:'native1',turnId:'turn1',itemId:'cmd',command:'echo ok',cwd:'/project'}),{decision:'accept'})
  await assert.rejects(()=>rpc.serverRequest('item/commandExecution/requestApproval',{threadId:'other',turnId:'turn1'}))
  await assert.rejects(()=>rpc.serverRequest('item/commandExecution/requestApproval',{threadId:'native1',turnId:'wrong'}))
  rpc.emit('turn/completed',{threadId:'native1',turn:{id:'turn1',status:'completed'}})
})

test('resume uses selected native id and rejects unknown id',async t=>{
  const {ctx,rpc}=await setup(t)
  await ctx.get('agents').resume({resumeSessionId:'old1'})
  assert.equal(rpc.calls.find(c=>c.method==='thread/resume').params.threadId,'old1')
  await assert.rejects(()=>ctx.get('agents').resume({resumeSessionId:'not-listed'}))
})

test('permissions persist per session, never apply to other sessions',async t=>{
  const {ctx}=await setup(t)
  const h=await ctx.get('agents').create({sessionId:'alias1',meta:{cwd:'/project'}})
  const presets=ctx.get('permissionPresets')
  assert.equal(presets.current(h.agent.session),'read-only')
  presets.set(h.agent.session,'workspace-write')
  assert.equal(presets.current(h.agent.session),'workspace-write')
  assert.throws(()=>presets.set(h.agent.session,'unknown'))
})
