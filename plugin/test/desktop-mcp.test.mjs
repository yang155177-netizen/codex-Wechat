import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createWebHost} from '../host/web.mjs';
import {registerDesktopMcp, nativeCallIdentity} from '../host/desktop-mcp.mjs';
import {readDesktopRuntime, startDesktopMcpStdio} from '../host/desktop-mcp-stdio.mjs';
import {PassThrough} from 'node:stream';
import {mkdtemp,writeFile,rm,symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PluginTransition} from '../host/plugin-transition.mjs';

const meta=(thread='native-a',turn='turn-a',call='call-a')=>({threadId:thread,'x-codex-turn-metadata':JSON.stringify({thread_id:thread,turn_id:turn}),callId:call});
async function fixture(t,options={}) {
  const services=new Map(),ctx={get:k=>services.get(k),set:(k,v)=>services.set(k,v)};
  const web=createWebHost(ctx);await web.start();
  const calls=[],host={saved:{a:{nativeId:'native-a'},b:{nativeId:'native-b'}},live:new Map(['a','b'].map(id=>[id,{id,active:{nativeId:'turn-'+id,abort:new AbortController()}}])),tools:new Map([['send',{name:'send',parameters:{type:'object'}}]]),callTool:async(...args)=>{calls.push(args);return 'sent';}};
  const close=registerDesktopMcp(ctx,host,web,options);
  t.after(async()=>{close();await web.close();});
  const post=(params,method='tools/call',headers={})=>fetch(web.origin+'/desktop-mcp',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+web.token,...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  const call=async(_meta=meta(),arguments_={})=>(await post({name:'send',arguments:arguments_,_meta})).json();
  return {ctx,services,host,web,calls,post,call,close};
}

test('native aliases agree, reject malformed/conflicting aliases and no session/env fallback',()=>{
  assert.deepEqual(nativeCallIdentity(meta()),{threadId:'native-a',turnId:'turn-a',callId:'call-a'});
  for(const bad of [{}, {sessionId:'native-a'}, {...meta(),thread_id:'native-b'}, {...meta(),turnId:'fake'}, {...meta(),call:{id:'fake'}}, {...meta(),threadId:3}, {...meta(),'x-codex-turn-metadata':'bad'}]) assert.throws(()=>nativeCallIdentity(bad));
});

test('desktop MCP queues readiness only and preserves deduplication through replacement',{timeout:3000},async t=>{
 const f=await fixture(t);f.host.pluginTransition=new PluginTransition();let entered;
 const waiting=new Promise(r=>entered=r);f.host.waitPluginReady=signal=>{entered();return f.host.pluginTransition.wait(signal)};
 const end=f.host.pluginTransition.begin(),pending=f.call();await waiting;assert.equal(f.calls.length,0);
 await end();assert.equal((await pending).result.isError,false);await f.call();assert.equal(f.calls.length,1);
});
test('two chats route only from native metadata and require active bound turns',async t=>{
  const f=await fixture(t);
  assert.equal((await f.call()).result.isError,false);
  assert.equal((await f.call(meta('native-b','turn-b','call-b'))).result.isError,false);
  assert.deepEqual(f.calls.map(x=>x[0]),['a','b']);
  for(const m of [meta('unknown'),meta('native-a','wrong'),{...meta(),callId:undefined},{...meta(),thread_id:'native-b'}]) assert.ok((await f.call(m)).error);
  f.host.live.get('a').active.cancelled=true;assert.ok((await f.call()).error);
  f.host.live.get('b').active.abort.abort();assert.ok((await f.call(meta('native-b','turn-b','other'))).error);
  assert.equal(f.calls.length,2);
});
test('authorization rechecked before listing and bounded HTTP input',async t=>{
  const f=await fixture(t);
  assert.equal((await f.post({},'tools/list',{Authorization:'wrong'})).status,401);
  assert.equal((await f.post({},'tools/list')).status,200);
  f.services.delete('connection');assert.equal((await f.post({},'tools/list')).status,503);
  assert.equal(f.calls.length,0);
});
test('dedup shares pending and completed results, conflicts rejected and active records never evicted',async t=>{
  const f=await fixture(t,{maxCalls:2});let resolve;
  f.host.callTool=(...args)=>{f.calls.push(args);return new Promise(r=>{resolve=r;});};
  const one=f.call();while(!resolve)await new Promise(r=>setTimeout(r,5));
  const two=f.call();assert.ok((await f.call(meta(),{different:true})).error);
  resolve('sent');assert.deepEqual(await one,await two);await f.call();assert.equal(f.calls.length,1);
  f.host.callTool=async(...args)=>{f.calls.push(args);return 'sent';};
  await f.call(meta('native-b','turn-b','b'));assert.ok((await f.call(meta('native-a','turn-a','overflow'))).error);
  await f.call();assert.equal(f.calls.length,2);
  f.host.live.get('b').active=null;await f.call(meta('native-a','turn-a','new'));assert.equal(f.calls.length,3);
});
test('stdio reads private runtime each request, negotiates locally, and forwards metadata',async t=>{
  const f=await fixture(t),dir=await mkdtemp(path.join(os.tmpdir(),'desktop-mcp-')),runtime=path.join(dir,'runtime.json');
  t.after(()=>rm(dir,{recursive:true,force:true}));await writeFile(runtime,JSON.stringify({origin:f.web.origin,url:f.web.url}));
  assert.equal((await readDesktopRuntime(runtime)).origin,f.web.origin);
  const input=new PassThrough(),output=new PassThrough(),messages=[];let buffer='';
  output.on('data',chunk=>{buffer+=chunk;let i;while((i=buffer.indexOf('\n'))>=0){messages.push(JSON.parse(buffer.slice(0,i)));buffer=buffer.slice(i+1);}});
  const adapter=startDesktopMcpStdio({runtimePath:runtime,input,output});t.after(()=>adapter.close());
  input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}})+'\n');
  input.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'send',arguments:{},_meta:meta()}})+'\n');
  for(let n=0;n<100&&!messages.some(x=>x.id===2);n++)await new Promise(r=>setTimeout(r,10));
  assert.equal(messages.find(x=>x.id===1).result.protocolVersion,'2025-03-26');assert.equal(messages.find(x=>x.id===2).result.isError,false);assert.equal(f.calls[0][0],'a');
  await writeFile(runtime,JSON.stringify({origin:'https://example.org',url:'https://example.org/#secret'}));await assert.rejects(readDesktopRuntime(runtime));
  await writeFile(runtime,'x'.repeat(65537));await assert.rejects(readDesktopRuntime(runtime));
});

test('ended turns cannot free capacity still occupied by pending work',async t=>{
  const f=await fixture(t,{maxCalls:1});let finish;
  f.host.callTool=()=>new Promise(resolve=>{finish??=resolve;});
  const first=f.call();while(!finish)await new Promise(r=>setTimeout(r,5));
  f.host.live.get('a').active=null;
  const result=await Promise.race([f.call(meta('native-b','turn-b','other')),new Promise(resolve=>setTimeout(()=>resolve({timeout:true}),100))]);
  finish('done');await first;assert.ok(result.error,'Pending work must retain its capacity slot');
});
test('HTTP rejects oversized inputs, wrong methods, missing identity and hides execution errors',async t=>{
  const f=await fixture(t);
  assert.equal((await fetch(f.web.origin+'/desktop-mcp',{headers:{Authorization:'Bearer '+f.web.token}})).status,405);
  assert.equal((await f.post({padding:'x'.repeat(65537)})).status,413);
  assert.ok((await f.call({}, {threadId:'native-a',turnId:'turn-a',callId:'fake'})).error);
  f.host.callTool=()=>{throw Error('private-secret');};
  const failed=await f.call();assert.equal(failed.result.isError,true);assert.ok(!JSON.stringify(failed).includes('private-secret'));
  f.close();assert.equal((await f.post({},'tools/list')).status,503);
});
test('all supported aliases normalize and reject conflicting fields in turn metadata',()=>{
  for(const [thread,turn,call] of [['openai/threadId','openai/turnId','openai/toolCallId'],['openai/thread_id','openai/turn_id','openai/tool_call_id'],['codexThreadId','codexTurnId','codexCallId'],['codex_thread_id','codex_turn_id','codex_call_id'],['thread_id','turn_id','call_id']]){
    assert.deepEqual(nativeCallIdentity({[thread]:'a',[turn]:'b',[call]:'c'}),{threadId:'a',turnId:'b',callId:'c'});
  }
  assert.deepEqual(nativeCallIdentity({thread:{id:'a'},turn:{id:'b'},call:{id:'c'}}),{threadId:'a',turnId:'b',callId:'c'});
  assert.throws(()=>nativeCallIdentity({...meta(),'x-codex-turn-metadata':{thread_id:'fake',turn_id:'turn-a'}}));
});
test('only proof-backed children of a live current root can invoke tools',async t=>{
  const f=await fixture(t);const child=meta('child-thread','child-turn','child-call');
  assert.ok((await f.call(child)).error);
  f.host.children={resolve:(thread,turn)=>thread==='child-thread'&&turn==='child-turn'?{owner:f.host.live.get('a'),rootThreadId:'native-a',rootTurnId:'turn-a'}:undefined};
  assert.equal((await f.call(child)).result?.isError,false);assert.equal(f.calls[0][0],'a');
  f.host.live.get('a').active={nativeId:'replacement',abort:new AbortController()};assert.ok((await f.call(child)).error);
  assert.equal(f.calls.length,1);
});
test('stdio cancellation aborts only its HTTP wait and concurrency is bounded',async t=>{
  const f=await fixture(t),dir=await mkdtemp(path.join(os.tmpdir(),'desktop-mcp-')),runtime=path.join(dir,'runtime.json');
  t.after(()=>rm(dir,{recursive:true,force:true}));await writeFile(runtime,JSON.stringify({origin:f.web.origin,url:f.web.url}));
  const input=new PassThrough(),output=new PassThrough(),messages=[];let buffer='',finish;
  f.host.callTool=()=>new Promise(resolve=>{finish=resolve;});
  output.on('data',chunk=>{buffer+=chunk;let i;while((i=buffer.indexOf('\n'))>=0){messages.push(JSON.parse(buffer.slice(0,i)));buffer=buffer.slice(i+1);}});
  const adapter=startDesktopMcpStdio({runtimePath:runtime,input,output,maxConcurrent:1});t.after(()=>adapter.close());
  const write=request=>input.write(JSON.stringify({jsonrpc:'2.0',...request})+'\n');
  write({id:1,method:'tools/call',params:{name:'send',arguments:{},_meta:meta()}});
  for(let n=0;n<100&&!finish;n++)await new Promise(r=>setTimeout(r,10));assert.ok(finish);
  write({id:2,method:'tools/list'});assert.ok(messages.find(x=>x.id===2)?.error);
  write({method:'notifications/cancelled',params:{requestId:1}});
  for(let n=0;n<100&&!messages.some(x=>x.id===1);n++)await new Promise(r=>setTimeout(r,10));
  assert.ok(messages.find(x=>x.id===1)?.error);assert.equal(f.host.live.get('a').active.abort.signal.aborted,false);finish('sent');
  await writeFile(runtime,JSON.stringify({origin:'http://example.org',url:'http://example.org/#abcdefghijklmnop'}));
  write({id:3,method:'tools/list'});
  for(let n=0;n<100&&!messages.some(x=>x.id===3);n++)await new Promise(r=>setTimeout(r,10));assert.ok(messages.find(x=>x.id===3)?.error);
});
test('runtime rejects credentials, query, alternate host and symlink fixtures',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'desktop-mcp-')),runtime=path.join(dir,'runtime.json');t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const value of [
    {origin:'http://127.0.0.1:8000',url:'http://u:p@127.0.0.1:8000/#abcdefghijklmnop'},
    {origin:'http://127.0.0.1:8000',url:'http://127.0.0.1:8000/?x=1#abcdefghijklmnop'},
    {origin:'http://localhost:8000',url:'http://localhost:8000/#abcdefghijklmnop'},
    {origin:'http://127.0.0.1:8000',url:'http://127.0.0.1:8001/#abcdefghijklmnop'},
  ]){await writeFile(runtime,JSON.stringify(value));await assert.rejects(readDesktopRuntime(runtime));}
  const linked=path.join(dir,'linked.json');
  try{await symlink(runtime,linked);}catch(error){if(error.code==='EPERM'){t.diagnostic('File symlink creation unavailable; path/URL rejection checks still ran');return;}throw error;}
  await assert.rejects(readDesktopRuntime(linked));
});
test('invalid authorization decisions fail closed',async t=>{
  const f=await fixture(t);let handler;
  f.services.set('webServer',{register:route=>{handler=route.handler;return ()=>{};}});
  const close=registerDesktopMcp(f.ctx,f.host,f.web);t.after(close);
  f.services.set('connection',{requestRejection:()=>null});
  let status;const res={writeHead:code=>{status=code;},end:()=>{}};
  await handler({method:'POST',url:'/desktop-mcp',headers:{}},res);assert.equal(status,403);
});
test('Windows runtime paths tolerate letter case while keeping canonical location', {skip:process.platform!=='win32'}, async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'desktop-mcp-')),runtime=path.join(dir,'runtime.json');t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(runtime,JSON.stringify({origin:'http://127.0.0.1:8000',url:'http://127.0.0.1:8000/#abcdefghijklmnop'}));
  assert.equal((await readDesktopRuntime(runtime.toUpperCase())).origin,'http://127.0.0.1:8000');
  assert.equal((await readDesktopRuntime(runtime.toLowerCase())).origin,'http://127.0.0.1:8000');
});
test('stdio rejects responses containing both result and error',async t=>{
  const f=await fixture(t);f.close();
  f.ctx.get('webServer').register({kind:'prefix',path:'/desktop-mcp',handler:async(req,res)=>{
    for await(const chunk of req){};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:1,result:{tools:[]},error:{code:-32000,message:'conflicting'}}));
  }});
  const dir=await mkdtemp(path.join(os.tmpdir(),'desktop-mcp-')),runtime=path.join(dir,'runtime.json');t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(runtime,JSON.stringify({origin:f.web.origin,url:f.web.url}));
  const input=new PassThrough(),output=new PassThrough(),received=new Promise(resolve=>output.once('data',chunk=>resolve(JSON.parse(chunk.toString()))));
  const adapter=startDesktopMcpStdio({runtimePath:runtime,input,output});t.after(()=>adapter.close());
  input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n');
  const response=await received;assert.ok(response.error);assert.equal(Object.hasOwn(response,'result'),false);
});

test('last HTTP waiter cancellation aborts only its tool and retry cannot resurrect it',async t=>{
  const f=await fixture(t);let signal,count=0;
  f.host.callTool=(_alias,_name,_args,options)=>{count++;signal=options?.signal;return new Promise((resolve,reject)=>{signal?.addEventListener('abort',()=>reject(Error('cancelled')),{once:true});});};
  const controller=new AbortController();
  const first=fetch(f.web.origin+'/desktop-mcp',{method:'POST',signal:controller.signal,headers:{'Content-Type':'application/json',Authorization:'Bearer '+f.web.token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'send',arguments:{},_meta:meta()}})}).catch(()=>null);
  for(let n=0;n<100&&!count;n++)await new Promise(r=>setTimeout(r,5));
  assert.ok(signal,'Host receives per-call abort signal');controller.abort();await first;
  for(let n=0;n<100&&!signal.aborted;n++)await new Promise(r=>setTimeout(r,5));
  assert.equal(signal.aborted,true);assert.equal(f.host.live.get('a').active.abort.signal.aborted,false);
  assert.equal((await f.call()).result.isError,true);assert.equal(count,1);
});
test('disconnecting one duplicate waiter preserves the other and unregister cancels pending tools only',async t=>{
  const f=await fixture(t);let signal,count=0,finish;
  f.host.callTool=(_alias,_name,_args,options)=>{count++;signal=options?.signal;return new Promise(resolve=>{finish=resolve;});};
  const controller=new AbortController();
  const first=fetch(f.web.origin+'/desktop-mcp',{method:'POST',signal:controller.signal,headers:{'Content-Type':'application/json',Authorization:'Bearer '+f.web.token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'send',arguments:{},_meta:meta()}})}).catch(()=>null);
  for(let n=0;n<100&&!count;n++)await new Promise(r=>setTimeout(r,5));assert.ok(signal);
  const duplicate=f.call();await new Promise(r=>setTimeout(r,40));controller.abort();await first;await new Promise(r=>setTimeout(r,20));
  assert.equal(signal.aborted,false);finish('sent');assert.equal((await duplicate).result.isError,false);assert.equal(count,1);
  const next=f.call(meta('native-a','turn-a','second'));for(let n=0;n<100&&count<2;n++)await new Promise(r=>setTimeout(r,5));
  assert.equal(signal.aborted,false);f.close();assert.equal(signal.aborted,true);assert.equal(f.host.live.get('a').active.abort.signal.aborted,false);finish('done');await next;
});
