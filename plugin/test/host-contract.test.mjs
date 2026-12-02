import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createContext } from '../host/context.mjs'
import { CodexHost } from '../host/codex-host.mjs'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
async function fixture(t,{holdStart=false}={}) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'cw-contract-'))
  const cwd=path.join(base,'project');fs.mkdirSync(cwd)
  const stateDir=path.join(base,'host');fs.mkdirSync(stateDir)
  const ctx=createContext(),calls=[],rows=[{id:'old-native',cwd,title:'Old',createdAt:1,archived:false}]
  let notify,requestHandler,resolveStart,native=0
  const rpc={
    start:async()=>{},close:async()=>{},onNotification(fn){notify=fn},onRequest(fn){requestHandler=fn},
    emit(method,params){notify({method,params})},serverRequest(method,params){return requestHandler(method,params,'req')},
    async request(method,params){
      calls.push({method,params})
      if(method==='model/list')return {data:[]}
      if(method==='thread/start')return {thread:{id:'native-'+ ++native,cwd}}
      if(method==='thread/read'||method==='thread/resume')return {thread:{id:params.threadId,cwd,status:{type:'idle'}}}
      if(method==='turn/start'){
        if(holdStart)return new Promise(resolve=>{resolveStart=resolve})
        return {turn:{id:'turn-new'}}
      }
      return {}
    },
    releaseStart(){resolveStart({turn:{id:'turn-new'}})},
  }
  const catalog={
    threads:({archived=false}={})=>rows.filter(row=>row.archived===archived),
    listWorkspaces:()=>[{id:'project',path:cwd,title:'Project',sessionIds:['old-native']}],
    readMessages:()=>[{role:'user',text:'older question'},{role:'assistant',text:'older answer'}],
  }
  const host=new CodexHost(ctx,{rpc,catalog,stateDir})
  await host.start()
  t.after(async()=>{
    await host.close()
    assert.equal(path.dirname(path.resolve(base)),path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('cw-contract-'))
    fs.rmSync(base,{recursive:true,force:true})
  })
  const create=()=>host.create({sessionId:'wechat-alias',meta:{cwd}})
  const run=async agent=>{agent.followup({role:'user',content:[{type:'text',text:'new question'}]});await tick()}
  return {host,ctx,rpc,calls,rows,cwd,stateDir,create,run}
}

test('file tool refuses environment credential variants',async t=>{
  const f=await fixture(t),{agent}=await f.create()
  const secret=path.join(f.cwd,'.env.local');fs.writeFileSync(secret,'SECRET=fixture')
  let delivered=false
  f.ctx.get('tools').register({name:'wechat_send_file',execute:async()=>{delivered=true;return 'sent'}})
  await f.run(agent)
  await assert.rejects(()=>f.host.callTool(agent.id,'wechat_send_file',{path:secret}))
  assert.equal(delivered,false)
})

test('archive lookup maps native IDs back to plugin session aliases',async t=>{
  const f=await fixture(t);await f.create()
  f.rows.push({id:'native-1',cwd:f.cwd,title:'Archived',archived:true})
  assert.ok(f.ctx.get('workspaceRegistry').archivedSessionIds.includes('wechat-alias'))
  assert.ok(!f.host.threadRows().some(row=>row.id==='wechat-alias'))
})

test('cancel during turn start still interrupts when native turn becomes known',async t=>{
  const f=await fixture(t,{holdStart:true}),{agent}=await f.create()
  await f.run(agent);await agent.cancel()
  f.rpc.releaseStart();await tick()
  assert.ok(f.calls.some(call=>call.method==='turn/interrupt'&&call.params.turnId==='turn-new'))
})

test('late prior-turn completion cannot consume a new turn awaiting start response',async t=>{
  const f=await fixture(t,{holdStart:true}),{agent}=await f.create()
  await f.run(agent)
  f.rpc.emit('turn/completed',{threadId:'native-1',turn:{id:'turn-old',status:'completed'}})
  assert.ok(agent.active,'the new turn must remain active until its own result')
  f.rpc.releaseStart();await tick()
})

test('resumed conversation history retains earlier messages after a new input',async t=>{
  const f=await fixture(t),{agent}=await f.host.resume({resumeSessionId:'old-native'})
  await f.run(agent)
  assert.ok(f.host.history(agent.id).some(message=>message.text==='older question'))
  assert.ok(f.host.history(agent.id).some(message=>message.text==='new question'))
})

test('concurrent resumes share one agent and serialize both callers messages',async t=>{
  const f=await fixture(t),request=f.rpc.request.bind(f.rpc)
  let releaseRead
  const readGate=new Promise(resolve=>{releaseRead=resolve}),setups=[]
  f.rpc.request=async(method,params)=>{
    if(method==='thread/read')await readGate
    return request(method,params)
  }
  const first=f.host.resume({resumeSessionId:'old-native',setup:(_ctx,agent)=>{setups.push(agent)}})
  const second=f.host.resume({resumeSessionId:'old-native',setup:(_ctx,agent)=>{setups.push(agent)}})
  releaseRead()
  const [owner,shared]=await Promise.all([first,second])
  assert.equal(owner.agent,shared.agent)
  assert.deepEqual(setups,[owner.agent,owner.agent])
  assert.equal(f.calls.filter(call=>call.method==='thread/read').length,1)
  assert.equal(f.calls.filter(call=>call.method==='thread/resume').length,1)
  await shared.dispose()
  assert.equal(f.host.live.get('old-native'),owner.agent,'shared handle disposal cannot remove the agent')
  owner.agent.followup({role:'user',content:[{type:'text',text:'from webpage'}]})
  shared.agent.followup({role:'user',content:[{type:'text',text:'from WeChat'}]})
  await tick()
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1)
  assert.equal(owner.agent.queue.length,1)
  f.rpc.emit('turn/completed',{threadId:'old-native',turn:{id:'turn-new',status:'completed'}})
  await tick()
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,2)
  assert.equal(owner.agent.queue.length,0)
  assert.ok(f.host.history('old-native').some(message=>message.text==='from webpage'))
  assert.ok(f.host.history('old-native').some(message=>message.text==='from WeChat'))
})

test('plugin session aliases cannot collide with catalog native IDs',async t=>{
  const f=await fixture(t)
  await assert.rejects(()=>f.host.create({sessionId:'old-native',meta:{cwd:f.cwd}}))
})

test('unowned approval requests stay refused',async t=>{
  const f=await fixture(t),{agent}=await f.create();await f.run(agent)
  f.ctx.on('approval/request',async()=> 'allowed-once')
  await assert.rejects(()=>f.rpc.serverRequest('item/commandExecution/requestApproval',{
    threadId:'some-other-thread',turnId:'turn-new',itemId:'cmd',command:'echo fixture',cwd:f.cwd,
  }))
})

test('cancelled turns cannot keep issuing WeChat side effects before completion notification',async t=>{
  const f=await fixture(t),{agent}=await f.create();await f.run(agent)
  let delivered=false
  f.ctx.get('tools').register({name:'wechat_send_text',execute:async()=>{delivered=true;return 'sent'}})
  await agent.cancel()
  await assert.rejects(()=>f.host.callTool(agent.id,'wechat_send_text',{text:'late side effect'}))
  assert.equal(delivered,false)
})
