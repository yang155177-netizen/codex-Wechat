import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createContext} from '../host/context.mjs'
import {CodexHost} from '../host/codex-host.mjs'

const tick=()=>new Promise(r=>setImmediate(r))
async function fixture(t,{online=true}={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'shared-reconnect-')),ctx=createContext(),calls=[]
  let notify,ask,disconnect,reconnect
  const rpc={ownsBackend:false,reconnecting:true,ready:online,generation:online?1:0,closed:false,turns:[],
    onNotification(fn){notify=fn},onRequest(fn){ask=fn},onFailure(){throw Error('Reconnect transport must use recoverable lifecycle')},
    onDisconnect(fn){disconnect=fn},onReconnect(fn){reconnect=fn},
    async start(){if(this.ready)await reconnect({generation:this.generation,rpc:this});return this},
    async close(){this.closed=true;this.ready=false},
    async subscribe(id){calls.push({method:'bridge/subscribe',params:{threadId:id}})},
    async request(method,params){if(!this.ready)throw Error('offline');calls.push({method,params});
      if(method==='model/list')return {data:[]}
      if(method==='thread/read'){await this.readGate?.();return {thread:{id:params.threadId,cwd:'/project',status:{type:this.turns.some(t=>t.status==='inProgress')?'active':'idle'},turns:this.turns}}}
      if(method==='thread/start')return {thread:{id:'new',cwd:'/project'}}
      if(method==='turn/start')return {turn:{id:'sent'}}
      return {}
    },
    emit:(method,params)=>notify({method,params}),ask:(method,params,id)=>ask(method,params,id),
    async drop(){this.ready=false;await disconnect(Error('fixture lost'))},
    async connect(){this.generation++;this.ready=true;await reconnect({generation:this.generation,rpc:this})},
  }
  const catalog={threads:()=>[{id:'native',cwd:'/project',title:'Existing'}],listWorkspaces:()=>[{path:'/project'}],readMessages:()=>[]}
  const host=new CodexHost(ctx,{rpc,catalog,stateDir:dir})
  t.after(async()=>{await host.close();await rm(dir,{recursive:true,force:true})})
  await host.start();return {host,rpc,calls,ctx}
}

test('replacement never replays observations from a disconnected generation',async t=>{
  const {host,rpc}=await fixture(t);const {agent}=await host.resume({resumeSessionId:'native'});
  const end=host.beginPluginReload();await rpc.emit('turn/started',{threadId:'native',turn:{id:'obsolete'}});
  await rpc.drop();await rpc.connect();await end();assert.equal(agent.active,null);
});

test('desktop can start offline and reject work until the same service connects',async t=>{
  const {host,rpc,ctx,calls}=await fixture(t,{online:false})
  assert.equal(ctx.get('backendCapabilities').available,false)
  let availableEvents=0;ctx.on('backend/available',()=>{availableEvents++;assert.equal(host.available,true)})
  assert.equal(host.closed,false)
  assert.match(ctx.get('hostApi').settings().desktopConcurrency,/等待|断开|连接中/)
  await assert.rejects(()=>host.create({meta:{cwd:'/project'}}),/桌面|连接/)
  await assert.rejects(()=>host.resume({resumeSessionId:'native'}),/桌面|连接/)
  assert.equal(calls.length,0)
  await rpc.connect();assert.equal(ctx.get('backendCapabilities').available,true);assert.equal(availableEvents,1)
  const handle=await host.resume({resumeSessionId:'native'})
  handle.agent.followup({role:'user',content:[{type:'text',text:'now'}]});await tick()
  assert.equal(calls.filter(c=>c.method==='turn/start').length,1)
})

test('disconnect preserves cached agent identity and restores the same in-progress turn without replay',async t=>{
  const {host,rpc,calls}=await fixture(t);const handle=await host.resume({resumeSessionId:'native'}),agent=handle.agent
  rpc.turns=[{id:'ongoing',status:'inProgress',items:[{id:'a1',type:'agentMessage',text:'partial'}]}]
  await rpc.emit('turn/started',{threadId:'native',turn:{id:'ongoing'}})
  agent.followup({role:'user',content:[{type:'text',text:'queued-not-replayed'}]})
  await rpc.drop();assert.equal(host.closed,false);assert.equal(host.live.get('native'),agent)
  assert.equal(agent.active,null);assert.equal(agent.queue.length,0);assert.equal(host.retiredTurns.has('ongoing'),false)
  assert.throws(()=>agent.followup({role:'user',content:[]}),/桌面|连接/)
  assert.equal(calls.some(c=>c.method==='turn/interrupt'),false)
  await rpc.connect();assert.equal(host.live.get('native'),agent);assert.equal(agent.active.nativeId,'ongoing')
  assert.equal(agent.messages[0].content[0].text,'partial');assert.equal(calls.some(c=>c.method==='turn/start'),false)
  await rpc.emit('turn/completed',{threadId:'native',turn:{id:'ongoing',status:'completed'}})
  agent.followup({role:'user',content:[{type:'text',text:'new-explicit-request'}]});await tick()
  assert.equal(calls.filter(c=>c.method==='turn/start').length,1)
})

test('disconnect abandons only local approval and close never interrupts native desktop',async t=>{
  const {host,rpc,calls,ctx}=await fixture(t);await host.resume({resumeSessionId:'native'})
  await rpc.emit('turn/started',{threadId:'native',turn:{id:'approval-turn'}})
  ctx.on('approval/request',r=>new Promise(resolve=>r.signal.addEventListener('abort',()=>resolve('cancelled'),{once:true})))
  const pending=rpc.ask('item/commandExecution/requestApproval',{threadId:'native',turnId:'approval-turn',itemId:'c',command:'echo test',cwd:'/project'},'same-id')
  await tick();await rpc.drop();assert.equal(await pending,undefined);assert.equal(host.pendingRequests.size,0)
  await rpc.connect();await host.close();assert.equal(rpc.closed,true);assert.equal(calls.some(c=>c.method==='turn/interrupt'),false)
})

test('an obsolete restore snapshot cannot make a disconnected host ready or revive a turn',async t=>{
  const {host,rpc}=await fixture(t);const handle=await host.resume({resumeSessionId:'native'});await rpc.drop()
  let release,entered;const reading=new Promise(r=>entered=r)
  rpc.turns=[{id:'stale',status:'inProgress',items:[]}];rpc.readGate=()=>new Promise(r=>{release=r;entered()})
  const restoring=rpc.connect();await reading;await rpc.drop();release();await restoring
  assert.equal(handle.agent.active,null)
  assert.throws(()=>handle.agent.followup({role:'user',content:[]}),/桌面|连接/)
})

test('reconnect refreshes old partial history while retaining notifications from the new connection',async t=>{
  const {host,rpc}=await fixture(t)
  rpc.turns=[{id:'history',status:'inProgress',items:[{id:'a1',type:'agentMessage',text:'partial'}]}]
  const {agent}=await host.resume({resumeSessionId:'native'})
  await rpc.drop()
  rpc.turns=[{id:'history',status:'completed',items:[{id:'a1',type:'agentMessage',text:'completed while offline'}]}]
  await rpc.connect();assert.equal(agent.messages[0].content[0].text,'completed while offline')
  await rpc.drop()
  rpc.turns=[{id:'next',status:'inProgress',items:[{id:'a2',type:'agentMessage',text:'snapshot older than event'}]}]
  rpc.readGate=async()=>{await rpc.emit('turn/started',{threadId:'native',turn:{id:'next'}});await rpc.emit('item/completed',{threadId:'native',turnId:'next',item:{id:'a2',type:'agentMessage',text:'new connection live event'}})}
  await rpc.connect();assert.equal(agent.messages[0].content[0].text,'new connection live event')
})

test('reconnect refreshes paginated history locally without replaying a native turn',async t=>{
  const {host,rpc,calls}=await fixture(t)
  const threads=host.catalog.threads
  host.catalog.threads=()=>threads().map(r=>({...r,historyMode:'paginated'}))
  let latest='first'
  host.catalog.readMessages=()=>[{role:'assistant',text:latest}]
  const {agent}=await host.resume({resumeSessionId:'native'})
  assert.equal(agent.messages[0].content[0].text,'first')
  await rpc.drop()
  latest='completed offline'
  await rpc.connect()
  assert.equal(host.live.get('native'),agent)
  assert.equal(agent.messages.at(-1).content[0].text,'completed offline')
  assert.equal(calls.filter(c=>c.method==='thread/read'&&!c.params.includeTurns).length,2)
  assert.ok(!calls.some(c=>c.method==='turn/start'))
})
