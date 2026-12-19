import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createApplication, resolveConfig, acquireLock } from '../host/main.mjs'
import { protectStateDirectory } from '../host/private-state.mjs'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
test('shared offline startup keeps a persisted followed chat and restores subscription when desktop arrives',async t=>{
  const f=fixture(t);let reconnect;
  protectStateDirectory(f.stateDir);fs.mkdirSync(path.join(f.stateDir,'wechat'));
  fs.writeFileSync(path.join(f.stateDir,'wechat','state.json'),JSON.stringify({version:2,sessions:{'p2p:fixture':'native'},follow:{'p2p:fixture':true}}));
  Object.assign(f.rpc,{ownsBackend:false,reconnecting:true,ready:false,generation:0,onDisconnect(){},onReconnect(fn){reconnect=fn},async start(){},async subscribe(){},
    async request(method,params){if(!this.ready)throw Error('offline');f.calls.push({method,params});if(method==='thread/read')return {thread:{id:'native',cwd:f.cwd,status:{type:'idle'},turns:[]}};return {}}
  });
  f.catalog.threads=options=>options?.archived?[]:[{id:'native',cwd:f.cwd,title:'Followed'}];
  const app=await createApplication({...f.config,wechat:{autoLogin:false,logLevel:'silent'}},{rpc:f.rpc,catalog:f.catalog});t.after(()=>app.close());
  assert.equal(app.host.available,false);assert.equal(app.host.tools.has('wechat_chat_info'),true);
  const settings=async()=>JSON.parse((await call(app,'/api/settings',{headers:{Authorization:'Bearer '+app.web.token}})).text);
  assert.equal((await settings()).sharedDesktop,true);
  assert.equal((await settings()).backendReady,false);
  assert.equal((await call(app,'/dsh-wechat/api/status',{headers:{Authorization:'Bearer '+app.web.token}})).status,200);
  f.rpc.ready=true;f.rpc.generation++;await reconnect({generation:f.rpc.generation});
  for(let i=0;i<20&&!app.host.live.has('native');i++)await tick();
  assert.equal((await settings()).backendReady,true);
  assert.equal(app.host.live.has('native'),true);assert.equal(f.calls.some(c=>['thread/start','turn/start'].includes(c.method)),false);
  const stored=JSON.parse(fs.readFileSync(path.join(f.stateDir,'wechat','state.json'),'utf8'));assert.equal(stored.sessions['p2p:fixture'],'native');
});
test('configuration reload preserves host and waits for tasks before replacing plugin and media root',async t=>{
  const f=fixture(t),file=path.join(f.base,'config.json'),events=[];
  const initial={...f.config,wechat:{progress:'brief'}};fs.writeFileSync(file,JSON.stringify(initial));
  const applyWechat=(ctx,options)=>{
    events.push('start:'+options.progress);ctx.effect(()=>()=>{events.push('stop:'+options.progress)});
    return {ready:Promise.resolve(),isBusy:()=>false,quiesce:async busy=>!busy(),resumeIngress:async()=>{events.push('resume')}};
  };
  const app=await createApplication(initial,{rpc:f.rpc,catalog:f.catalog,configFile:file,applyWechat,reloadIntervalMs:60000});t.after(()=>app.close());
  await app.reload.check();const origin=app.web.origin;
  const agent={active:{},queue:[]};app.host.live.set('busy',agent);
  const next={...initial,wechat:{progress:'off',media:{dir:path.join(f.base,'media'),maxOutboundBytes:1024}}};fs.writeFileSync(file,JSON.stringify(next));
  await app.reload.check();assert.equal(app.reload.status.state,'pending');assert.deepEqual(events,['start:brief']);
  app.host.live.delete('busy');await app.reload.check();
  assert.deepEqual(events,['start:brief','stop:brief','start:off','resume']);assert.equal(app.config.wechat.progress,'off');
  assert.equal(app.host.mediaDir,next.wechat.media.dir);assert.equal(app.host.maxOutboundBytes,1024);assert.equal(app.web.origin,origin);assert.equal(f.closeCount,0);
  const settings=JSON.parse((await call(app,'/api/settings',{headers:{Authorization:'Bearer '+app.web.token}})).text);
  assert.equal(settings.configuration.revision,1);
  await app.close();assert.equal(f.closeCount,1);assert.equal(events.at(-1),'stop:off');
});
test('failed plugin replacement restores previous settings and invalid file never disposes active plugin',async t=>{
  const f=fixture(t),file=path.join(f.base,'config.json'),events=[];
  const initial={...f.config,wechat:{progress:'brief'}};fs.writeFileSync(file,JSON.stringify(initial));
  const app=await createApplication(initial,{rpc:f.rpc,catalog:f.catalog,configFile:file,reloadIntervalMs:60000,
    applyWechat:(ctx,options)=>{events.push(options.progress);ctx.effect(()=>()=>events.push('disposed:'+options.progress));return {
      ready:options.progress==='off'?Promise.reject(Error('fixture failure')):Promise.resolve(),isBusy:()=>false,quiesce:async()=>true,resumeIngress:async()=>{},
    }}});t.after(()=>app.close());await app.reload.check();
  fs.writeFileSync(file,'{broken');await app.reload.check();assert.equal(app.reload.status.state,'invalid');assert.deepEqual(events,['brief']);
  fs.writeFileSync(file,JSON.stringify({...initial,wechat:{progress:'off'}}));await app.reload.check();
  assert.equal(app.reload.status.state,'failed');assert.equal(app.config.wechat.progress,'brief');assert.deepEqual(events,['brief','disposed:brief','off','disposed:off','brief']);
  await app.reload.check();assert.equal(events.length,5);assert.equal(f.closeCount,0);
});
test('real plugin can be repeatedly enabled and disabled without restarting backend or leaking registrations',async t=>{
  const f=fixture(t),file=path.join(f.base,'config.json');fs.writeFileSync(file,JSON.stringify(f.config));
  const app=await createApplication(f.config,{rpc:f.rpc,catalog:f.catalog,configFile:file,reloadIntervalMs:60000});t.after(()=>app.close());
  await app.reload.check();const tools=app.host.tools.size,headers={Authorization:'Bearer '+app.web.token};
  for(let i=0;i<3;i++){
    fs.writeFileSync(file,JSON.stringify({...f.config,wechat:{progress:'off',autoLogin:false,logLevel:'silent'}}));await app.reload.check();
    assert.equal(app.reload.status.state,'idle');assert.equal(app.host.tools.has('wechat_chat_info'),true);
    assert.equal((await call(app,'/dsh-wechat/api/status',{headers})).status,200);
    fs.writeFileSync(file,JSON.stringify(f.config));await app.reload.check();
    assert.equal(app.reload.status.state,'idle');assert.equal(app.host.tools.size,tools);
    assert.equal((await call(app,'/dsh-wechat/api/status',{headers})).status,404);
  }
  assert.equal(app.reload.status.revision,6);assert.equal(f.closeCount,0);
});
test('CLI no-WeChat override remains enforced after config edits',async t=>{
  const f=fixture(t),file=path.join(f.base,'config.json');fs.writeFileSync(file,JSON.stringify({...f.config,wechat:{autoLogin:true}}));
  const app=await createApplication(f.config,{rpc:f.rpc,catalog:f.catalog,configFile:file,forceNoWechat:true,reloadIntervalMs:60000});t.after(()=>app.close());
  await app.reload.check();assert.equal(app.config.wechat,false);assert.equal(app.host.tools.has('wechat_chat_info'),false);assert.equal(app.reload.status.state,'idle');
});
test('saving original configuration recovers when replacement and rollback both failed',async t=>{
  const f=fixture(t),file=path.join(f.base,'config.json');let fail=false,live=0;
  const initial={...f.config,wechat:{progress:'brief'}};fs.writeFileSync(file,JSON.stringify(initial));
  const app=await createApplication(initial,{rpc:f.rpc,catalog:f.catalog,configFile:file,reloadIntervalMs:60000,
    applyWechat:ctx=>{const failed=fail;ctx.effect(()=>{if(!failed)live++;return ()=>{if(!failed)live--}});return {
      ready:failed?Promise.reject(Error('temporary fixture fault')):Promise.resolve(),isBusy:()=>false,quiesce:async()=>true,resumeIngress:async()=>{},
    }}});t.after(()=>app.close());await app.reload.check();fail=true;
  fs.writeFileSync(file,JSON.stringify({...initial,wechat:{progress:'off'}}));await app.reload.check();
  assert.equal(app.reload.status.state,'failed');assert.equal(app.reload.status.activeAvailable,false);assert.equal(live,0);
  fail=false;fs.writeFileSync(file,JSON.stringify(initial));await app.reload.check();
  assert.equal(app.reload.status.state,'idle');assert.equal(app.reload.status.activeAvailable,true);assert.equal(live,1);
});
test('shutdown awaits replacement startup and does not restart ingress afterwards',async t=>{
  const f=fixture(t),file=path.join(f.base,'config.json'),events=[];let release,entered;
  const ready=new Promise(r=>{release=r}),started=new Promise(r=>{entered=r});
  const initial={...f.config,wechat:{progress:'brief'}};fs.writeFileSync(file,JSON.stringify(initial));
  const app=await createApplication(initial,{rpc:f.rpc,catalog:f.catalog,configFile:file,reloadIntervalMs:60000,
    applyWechat:(ctx,options)=>{ctx.effect(()=>()=>events.push('dispose:'+options.progress));if(options.progress==='off')entered();return {
      ready:options.progress==='off'?ready:Promise.resolve(),isBusy:()=>false,quiesce:async()=>true,resumeIngress:async()=>events.push('resume'),
    }}});t.after(()=>app.close());await app.reload.check();
  fs.writeFileSync(file,JSON.stringify({...initial,wechat:{progress:'off'}}));const check=app.reload.check();await started;
  let closed=false;const closing=app.close().then(()=>{closed=true});await tick();assert.equal(closed,false);
  release();await Promise.all([check,closing]);assert.equal(closed,true);assert.equal(app.reload.status.state,'stopped');
  assert.deepEqual(events,['dispose:brief','dispose:off']);assert.equal(f.closeCount,1);
});
test('offline backend defers reload without pausing the working WeChat ingress',async t=>{
  const f=fixture(t),file=path.join(f.base,'config.json');let paused=false;
  const initial={...f.config,wechat:{progress:'brief'}};fs.writeFileSync(file,JSON.stringify(initial));
  const app=await createApplication(initial,{rpc:f.rpc,catalog:f.catalog,configFile:file,reloadIntervalMs:60000,
    applyWechat:()=>({ready:Promise.resolve(),isBusy:()=>false,quiesce:async()=>{paused=true;return true},resumeIngress:async()=>{paused=false}})});
  t.after(()=>app.close());await app.reload.check();app.host.available=false;
  fs.writeFileSync(file,JSON.stringify({...initial,wechat:{progress:'off'}}));await app.reload.check();
  assert.equal(paused,false);assert.equal(app.reload.status.state,'pending');
  app.host.available=true;await app.reload.check();assert.equal(app.reload.status.state,'idle');assert.equal(paused,false);
});
test('host validates WeChat settings before plugin fallback can select unrelated state',()=>{
  assert.throws(()=>resolveConfig({wechat:{media:{maxOutboundBytes:Number.MAX_SAFE_INTEGER+1}}}),/大小限制/)
  assert.throws(()=>resolveConfig({wechat:{progress:'not-a-mode'}}),/progress/)
  assert.throws(()=>resolveConfig({wechat:[]}),/微信/)
  assert.equal(resolveConfig({wechat:{enabled:'false'}}).wechat.enabled,false)
  assert.equal(resolveConfig({}).wechat.autoLogin,false)
  assert.equal(resolveConfig(resolveConfig({})).wechat.media.dir,null)
  assert.equal(resolveConfig({wechat:{autoLogin:true,qrInCard:false}}).wechat.qrInCard,false)
})
test('disabled WeChat configuration keeps the local host available without waiting for plugin tools',async t=>{
  const f=fixture(t)
  const app=await createApplication({...f.config,wechat:{enabled:false}},{rpc:f.rpc,catalog:f.catalog})
  t.after(()=>app.close())
  assert.equal(app.host.tools.has('wechat_chat_info'),false)
  assert.equal((await call(app,'/api/chats',{headers:{Authorization:'Bearer '+app.web.token}})).status,200)
  assert.equal(f.closeCount,0)
})
test('explicit upstream card and automatic-login settings are not overwritten',async t=>{
  const f=fixture(t);let requested=false
  t.mock.method(globalThis,'fetch',async()=>{requested=true;throw Error('Fixture network disabled')})
  const app=await createApplication({...f.config,wechat:{qrInCard:false,autoLogin:true,logLevel:'silent'}},{rpc:f.rpc,catalog:f.catalog})
  t.after(()=>app.close());await tick()
  assert.equal(requested,true,'explicit automatic login invokes the configured channel')
  assert.equal(app.host.tools.has('wechat_chat_info'),true)
  assert.equal((await call(app,'/dsh-wechat/api/status',{headers:{Authorization:'Bearer '+app.web.token}})).status,404)
})
test('desktop connection directory is explicit, absolute, and mutually exclusive with a pinned runtime',()=>{
  assert.throws(()=>resolveConfig({desktopRuntimeDir:'relative'}),/完整路径/)
  assert.throws(()=>resolveConfig({desktopRuntimeDir:path.resolve('one'),desktopRuntimePath:path.resolve('two.json')}),/同时/)
  assert.equal(resolveConfig({desktopRuntimeDir:path.resolve('one')}).desktopRuntimeDir,path.resolve('one'))
})

test('pinned desktop endpoint also keeps a recoverable page when the desktop is offline',async t=>{
  const f=fixture(t)
  const app=await createApplication({...f.config,desktopRuntimePath:path.join(f.base,'offline-runtime.json')},{catalog:f.catalog})
  t.after(()=>app.close())
  assert.equal(app.host.rpc.reconnecting,true)
  assert.equal(app.host.available,false)
  assert.equal(app.host.closed,false)
  assert.equal((await call(app,'/api/chats',{headers:{Authorization:'Bearer '+app.web.token}})).status,200)
  await app.close()
})
function fixture(t,{failStart=false}={}) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'cw-main-'))
  const stateDir=path.join(base,'state'),codexHome=path.join(base,'codex'),cwd=path.join(base,'project')
  fs.mkdirSync(codexHome);fs.mkdirSync(cwd)
  let closeCount=0
  const calls=[]
  const rpc={
    options:{},onNotification(){},onRequest(){},onFailure(){},
    async start(){if(failStart)throw Error('fixture startup failure')},
    async close(){closeCount++},
    async request(method,params){
      calls.push({method,params})
      if(method==='config/read')return {config:{}}
      if(method==='model/list')return {data:[]}
      if(method==='thread/start')return {thread:{id:'fixture-native',cwd}}
      if(method==='turn/start')return {turn:{id:'fixture-turn'}}
      return {}
    },
  }
  const catalog={threads:()=>[],listWorkspaces:()=>[{id:'fixture-project',path:cwd,title:'Test',sessionIds:[]}],readMessages:()=>[],registerWorkspace:()=>{}}
  let app
  t.after(async()=>{
    await app?.close()
    assert.equal(path.dirname(path.resolve(base)),path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('cw-main-'))
    fs.rmSync(base,{recursive:true,force:true})
  })
  return {base,stateDir,codexHome,cwd,rpc,calls,catalog,get closeCount(){return closeCount},
    config:{stateDir,codexHome,wechat:false},
    async boot(){app=await createApplication(this.config,{rpc,catalog});return app},
  }
}
function call(app,url,{method='GET',headers={},body}={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request(app.web.origin+url,{method,headers},res=>{
      let text='';res.on('data',chunk=>text+=chunk)
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}))
    });req.on('error',reject);req.end(body)
  })
}

test('fake app boot binds only loopback, protects private routes, writes runtime and releases lock',async t=>{
  const f=fixture(t),app=await f.boot()
  assert.match(app.web.origin,/^http:\/\/127\.0\.0\.1:\d+$/)
  const record=JSON.parse(fs.readFileSync(path.join(f.stateDir,'runtime.json'),'utf8'))
  assert.equal(record.pid,process.pid);assert.equal(record.url,app.web.url)
  assert.equal((await call(app,'/api/projects')).status,401)
  const authenticated=await call(app,'/api/projects',{headers:{Authorization:'Bearer '+app.web.token}})
  assert.equal(authenticated.status,200)
  assert.equal(JSON.parse(authenticated.text)[0].path,f.cwd)
  assert.ok(!(await call(app,'/')).text.includes(app.web.token))
  assert.ok(f.calls.some(x=>x.method==='config/read'))
  await app.close()
  assert.equal(f.closeCount,1)
  assert.equal(fs.existsSync(path.join(f.stateDir,'runtime.json')),false)
  assert.equal(fs.existsSync(path.join(f.stateDir,'instance.lock')),false)
})

test('duplicate instance cannot replace current runtime and unauthenticated shutdown cannot stop it',async t=>{
  const f=fixture(t),app=await f.boot(),before=fs.readFileSync(path.join(f.stateDir,'runtime.json'),'utf8')
  await assert.rejects(()=>createApplication(f.config,{rpc:f.rpc,catalog:f.catalog}),/已经运行/)
  assert.equal(fs.readFileSync(path.join(f.stateDir,'runtime.json'),'utf8'),before)
  assert.equal((await call(app,'/api/shutdown',{method:'POST'})).status,401)
  assert.equal(f.closeCount,0)
  assert.equal((await call(app,'/api/shutdown',{method:'POST',headers:{Authorization:'Bearer '+app.web.token,Origin:'https://other.example'}})).status,403)
  assert.equal(f.closeCount,0)
  assert.equal((await call(app,'/api/shutdown',{method:'POST',headers:{Authorization:'Bearer '+app.web.token}})).status,200)
  for(let i=0;i<30&&fs.existsSync(path.join(f.stateDir,'instance.lock'));i++)await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal(f.closeCount,1)
  assert.equal(fs.existsSync(path.join(f.stateDir,'instance.lock')),false)
})

test('boot failure closes fake RPC and leaves no runtime or lock',async t=>{
  const f=fixture(t,{failStart:true})
  await assert.rejects(()=>f.boot(),/fixture startup failure/)
  assert.equal(f.closeCount,1)
  assert.equal(fs.existsSync(path.join(f.stateDir,'instance.lock')),false)
  assert.equal(fs.existsSync(path.join(f.stateDir,'runtime.json')),false)
})

test('host question tool reaches authenticated page and resolves once to caller',async t=>{
  const f=fixture(t),app=await f.boot()
  const {agent}=await app.host.create({sessionId:'fixture-alias',meta:{cwd:f.cwd}})
  agent.followup({role:'user',content:[{type:'text',text:'ask me'}]});await tick()
  const result=app.host.callTool(agent.id,'wechat_ask_user',{question:'Which?',options:['A','B']})
  await tick()
  const headers={Authorization:'Bearer '+app.web.token}
  const pending=JSON.parse((await call(app,'/api/pending',{headers})).text)
  assert.equal(pending.length,1);assert.equal(pending[0].sessionId,agent.id)
  const answer={answers:[{id:'owner',selected:['A']}]}
  const body=JSON.stringify({id:pending[0].id,answer})
  assert.equal((await call(app,'/api/answer',{method:'POST',headers,body})).status,200)
  assert.deepEqual(JSON.parse(await result),answer)
  assert.equal((await call(app,'/api/answer',{method:'POST',headers,body})).status,409)
  await assert.rejects(()=>app.host.callTool(agent.id,'wechat_ask_user',{question:'',options:[]}))
})

test('shared application registers the native-attributed global MCP question tool',async t=>{
  const f=fixture(t);f.rpc.ownsBackend=false;f.rpc.subscribe=async()=>{}
  const app=await f.boot(),headers={Authorization:'Bearer '+app.web.token,'Content-Type':'application/json'}
  const listing=await call(app,'/desktop-mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})})
  assert.equal(listing.status,200)
  assert.ok(JSON.parse(listing.text).result.tools.some(tool=>tool.name==='wechat_ask_user'))
  const {agent}=await app.host.create({sessionId:'shared-fixture',meta:{cwd:f.cwd}})
  agent.followup({role:'user',content:[{type:'text',text:'ask via shared MCP'}]});await tick()
  const result=call(app,'/desktop-mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'wechat_ask_user',arguments:{question:'Shared question?',options:['A','B']},_meta:{threadId:'fixture-native',turnId:'fixture-turn',callId:'shared-question-1'}}})})
  let pending=[]
  for(let i=0;i<100&&!pending.length;i++){
    pending=JSON.parse((await call(app,'/api/pending',{headers})).text)
    if(!pending.length)await new Promise(resolve=>setTimeout(resolve,10))
  }
  assert.equal(pending.length,1);assert.equal(pending[0].sessionId,agent.id)
  const answer={answers:[{id:'owner',selected:['B']}]}
  await call(app,'/api/answer',{method:'POST',headers,body:JSON.stringify({id:pending[0].id,answer})})
  const reply=JSON.parse((await result).text).result
  assert.equal(reply.isError,false);assert.deepEqual(JSON.parse(reply.content[0].text),answer)
})

test('concurrent closes await the same full teardown',async t=>{
  const f=fixture(t),app=await f.boot()
  let release
  f.rpc.close=()=>new Promise(resolve=>{release=resolve})
  const first=app.close();await tick()
  let completed=false
  const second=app.close().then(()=>{completed=true})
  await tick()
  const early=completed
  release();await Promise.all([first,second])
  assert.equal(early,false,'a concurrent close must wait until resources and lock are released')
})

test('configuration refuses relative private paths and full-access startup default',t=>{
  const f=fixture(t)
  assert.throws(()=>resolveConfig({...f.config,stateDir:'relative'}))
  assert.throws(()=>resolveConfig({...f.config,stateDir:path.join(f.codexHome,'bridge')}))
  assert.throws(()=>resolveConfig({...f.config,defaultPermission:'danger-full-access'}))
  assert.throws(()=>resolveConfig({...f.config,port:65536}))
  assert.equal(resolveConfig(f.config).defaultPermission,'read-only')
})

test('malformed instance lock fails closed without overwriting the record',t=>{
  const f=fixture(t);fs.mkdirSync(f.stateDir)
  const file=path.join(f.stateDir,'instance.lock');fs.writeFileSync(file,'not-json')
  assert.throws(()=>acquireLock(f.stateDir))
  assert.equal(fs.readFileSync(file,'utf8'),'not-json')
})

test('custom media folder is protected and shared by host and WeChat storage',async t=>{
  const f=fixture(t),mediaDir=path.join(f.base,'附件缓存')
  f.config.wechat={media:{dir:mediaDir}}
  const app=await f.boot()
  assert.equal(app.host.mediaDir,mediaDir)
  assert.equal(fs.readFileSync(path.join(mediaDir,'.codex-wechat-state'),'utf8'),'codex-wechat-private-v1')
  assert.throws(()=>resolveConfig({...f.config,wechat:{media:{dir:'relative'}}}),/完整路径/)
})

test('cancelling one question tool removes its page prompt without cancelling the turn',async t=>{
 const f=fixture(t),app=await f.boot();const {agent}=await app.host.create({sessionId:'cancel-question',meta:{cwd:f.cwd}})
 agent.followup({role:'user',content:[{type:'text',text:'ask'}]});await tick()
 const controller=new AbortController();const pending=app.host.callTool(agent.id,'wechat_ask_user',{question:'First?'},{signal:controller.signal})
 await tick();const headers={Authorization:'Bearer '+app.web.token}
 assert.equal(JSON.parse((await call(app,'/api/pending',{headers})).text).length,1)
 controller.abort();const outcome=await Promise.race([pending.catch(error=>error.message),new Promise(resolve=>setTimeout(()=>resolve('not cancelled'),100))]);assert.equal(outcome,'Interaction cancelled');await tick()
 assert.equal(JSON.parse((await call(app,'/api/pending',{headers})).text).length,0)
 assert.equal(agent.active.abort.signal.aborted,false);assert.equal(agent.status,'running')
 const next=app.host.callTool(agent.id,'wechat_ask_user',{question:'Second?'})
 await tick();const rows=JSON.parse((await call(app,'/api/pending',{headers})).text);assert.equal(rows.length,1)
 await call(app,'/api/answer',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({id:rows[0].id,answer:{answers:[{id:'owner',selected:[],custom:'ok'}]}})})
 await next
})

test('upgrade exits only when authenticated and idle, including web approvals', async t=>{
  const f=fixture(t), app=await f.boot()
  const request=()=>call(app,'/api/prepare-update',{method:'POST',headers:{Authorization:'Bearer '+app.web.token}})
  assert.equal((await call(app,'/api/prepare-update',{method:'POST'})).status,401)
  app.host.live.set('busy',{queue:[{}]})
  assert.equal((await request()).status,409)
  app.host.live.delete('busy')
  const abort=new AbortController()
  const card=app.web.interaction({kind:'approval',signal:abort.signal}).catch(()=>{})
  assert.equal((await request()).status,409)
  assert.equal(f.closeCount,0)
  abort.abort()
  await card
  assert.equal((await request()).status,200)
  for(let i=0;i<30&&!f.closeCount;i++)await new Promise(r=>setTimeout(r,10))
  assert.equal(f.closeCount,1)
})

test('idle upgrade after shared desktop shuts down does not require a live connection', async t=>{
  const f=fixture(t)
  f.rpc.ownsBackend=false
  const app=await f.boot()
  app.host.suspendShared()
  assert.equal(app.host.available,false)
  assert.throws(()=>app.host.beginPluginReload(),/桌面连接/)
  const result=await call(app,'/api/prepare-update',{method:'POST',headers:{Authorization:'Bearer '+app.web.token}})
  assert.equal(result.status,200)
  assert.equal(JSON.parse(result.text).ok,true)
  for(let i=0;i<30&&!f.closeCount;i++)await new Promise(r=>setTimeout(r,10))
  assert.equal(f.closeCount,1)
})

test('idle upgrade resumes ingress if transition cannot start', async t=>{
  const f=fixture(t),events=[]
  const app=await createApplication({...f.config,wechat:{}},{rpc:f.rpc,catalog:f.catalog,
    applyWechat:()=>({ready:Promise.resolve(),isBusy:()=>false,quiesce:async()=>{events.push('pause');return true},
      resumeIngress:async()=>{events.push('resume')}})})
  t.after(()=>app.close())
  app.host.pluginTransition.begin=()=>{throw Error('transition unavailable')}
  const result=await call(app,'/api/prepare-update',{method:'POST',headers:{Authorization:'Bearer '+app.web.token}})
  assert.equal(result.status,409)
  assert.deepEqual(events,['pause','resume'])
  assert.equal(f.closeCount,0)
})
