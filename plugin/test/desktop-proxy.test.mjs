import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {startDesktopProxy,jsonLineChannel} from '../host/desktop-proxy.mjs';

function mailbox(stream) {
  let buffer='';const queue=[],waiters=[];
  stream.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\n'))>=0){
    const m=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
    if(waiters.length)waiters.shift()(m);else queue.push(m);
  }});
  return ()=>queue.length?Promise.resolve(queue.shift()):new Promise((resolve,reject)=>{
    const done=m=>{clearTimeout(timer);resolve(m)};
    const timer=setTimeout(()=>{const i=waiters.indexOf(done);if(i>=0)waiters.splice(i,1);reject(Error('Message timeout'))},3000);
    waiters.push(done);
  });
}
async function connect(runtime,extra={}) {
  return new Promise((resolve,reject)=>{
    const request=http.request(runtime.origin+'/rpc',{headers:{Connection:'Upgrade',Upgrade:'codex-wechat',Authorization:'Bearer '+runtime.token,...extra}});
    request.on('upgrade',(response,socket,head)=>{if(head.length)socket.unshift(head);resolve({socket,next:mailbox(socket)})});
    request.on('response',r=>{r.resume();resolve({status:r.statusCode})});request.on('error',reject);request.end();
  });
}
const send=(stream,m)=>stream.write(JSON.stringify(m)+'\n');

test('private authenticated auxiliary transport shares one backend and cannot own its lifetime',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'codex-desktop-proxy-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const fixture=path.join(root,'native.mjs');
  writeFileSync(fixture,`import readline from 'node:readline';
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
readline.createInterface({input:process.stdin}).on('line',s=>{const m=JSON.parse(s);
if(m.method==='initialize')send({id:m.id,result:{userAgent:'fixture',args:process.argv.slice(2),marker:process.env.DESKTOP_PROXY_TEST}});
else if(m.method==='thread/read')send({id:m.id,result:{thread:{id:m.params.threadId}}});
else if(m.method==='turn/start'){send({id:m.id,result:{turn:{id:'turn-1'}}});send({method:'turn/started',params:{threadId:m.params.threadId,turn:{id:'turn-1'}}});}
else if(m.id!==undefined&&m.method)send({id:m.id,result:{pid:process.pid}});
});`);
  const input=new PassThrough(),output=new PassThrough(),stderr=new PassThrough();const next=mailbox(output);
  const proxy=await startDesktopProxy({nativeExecutable:process.execPath,nativeArgs:[fixture,'中文 path','--test'],stateDir:path.join(root,'private'),desktopExecutable:process.execPath,input,output,errorOutput:stderr,env:{...process.env,DESKTOP_PROXY_TEST:'preserved',CODEX_WECHAT_DESKTOP_USER_DATA:root,CODEX_ELECTRON_USER_DATA_PATH:path.join(root,'wrong-profile')}});
  t.after(()=>proxy.close());
  const runtime=JSON.parse(readFileSync(proxy.runtimePath,'utf8'));
  assert.match(runtime.origin,/^http:\/\/127\.0\.0\.1:\d+$/);assert.ok(runtime.token.length>=40);
  assert.equal(runtime.desktopExecutable,process.execPath);assert.equal(runtime.desktopUserData,root);
  assert.equal(runtime.DESKTOP_PROXY_TEST,undefined);
  assert.equal((await connect(runtime,{Authorization:'Bearer wrong'})).status,401);
  assert.equal((await connect(runtime,{Origin:'https://untrusted.example'})).status,403);
  assert.equal((await connect(runtime,{Host:'untrusted.example'})).status,403);
  send(input,{id:1,method:'initialize',params:{clientInfo:{name:'desktop'}}});
  const initialized=await next();assert.deepEqual(initialized.result.args,['中文 path','--test']);assert.equal(initialized.result.marker,'preserved');
  send(input,{method:'initialized',params:{}});
  const aux=await connect(runtime);t.after(()=>aux.socket.destroy());
  send(aux.socket,{id:1,method:'initialize',params:{}});assert.deepEqual(await aux.next(),initialized);
  send(aux.socket,{id:2,method:'bridge/subscribe',params:{threadId:'selected'}});assert.equal((await aux.next()).result.threadId,'selected');
  send(input,{id:1,method:'model/list',params:{}});send(aux.socket,{id:1,method:'model/list',params:{}});
  const primaryResult=await next(),auxResult=await aux.next();assert.equal(primaryResult.result.pid,auxResult.result.pid);
  send(aux.socket,{id:3,method:'turn/start',params:{threadId:'selected',input:[]}});
  assert.equal((await aux.next()).id,3);assert.equal((await aux.next()).method,'turn/started');assert.equal((await next()).method,'turn/started');
  aux.socket.destroy();
  send(input,{id:4,method:'model/list',params:{}});assert.equal((await next()).result.pid,primaryResult.result.pid);
  const bad=await connect(runtime);bad.socket.write('{invalid json}\n');
  await new Promise(resolve=>bad.socket.once('close',resolve));
  send(input,{id:5,method:'model/list',params:{}});assert.equal((await next()).id,5);
  await proxy.close();assert.equal(existsSync(proxy.runtimePath),false);
});

test('framing rejects malformed UTF-8, oversized partial lines and bounded output backlogs',()=>{
  for(const bytes of [Buffer.from([0xff,10]),Buffer.from('x'.repeat(65)),Buffer.from('[]\n')]){
    const input=new PassThrough(),output=new PassThrough();let failures=0,received=0;
    jsonLineChannel(input,output,()=>received++,()=>failures++,{maxLine:64,maxQueue:128});input.write(bytes);
    assert.equal(failures,1);assert.equal(received,0);input.write('{}\n');assert.equal(received,0);
  }
  const output=new PassThrough({highWaterMark:1});let failures=0;
  const wire=jsonLineChannel(new PassThrough(),output,()=>{},()=>failures++,{maxLine:64,maxQueue:64});
  wire.send({text:'x'.repeat(35)});assert.throws(()=>wire.send({text:'x'.repeat(35)}),/limit/);assert.equal(failures,1);
});

test('native exit closes endpoint and runtime while primary input remains open',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'desktop-proxy-exit-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const proxy=await startDesktopProxy({nativeExecutable:process.execPath,nativeArgs:['-e','setTimeout(()=>process.exit(7),500)'],stateDir:path.join(root,'state'),input:new PassThrough(),output:new PassThrough(),errorOutput:new PassThrough()});
  t.after(()=>proxy.close());assert.equal((await proxy.done).code,7);assert.equal(existsSync(proxy.runtimePath),false);
});

test('auxiliary output admission reserves native capacity without closing the shared channel',()=>{
  const output=new PassThrough({highWaterMark:1});let failures=0;
  const wire=jsonLineChannel(new PassThrough(),output,()=>{},()=>failures++,{maxLine:128,maxQueue:256});
  wire.send({text:'x'.repeat(65)});
  assert.throws(()=>wire.send({text:'x'.repeat(65)},{maxBufferedBytes:128}),/auxiliary/i);
  assert.equal(failures,0);
  assert.doesNotThrow(()=>wire.send({method:'turn/interrupt',id:1}));
  assert.equal(failures,0);wire.close();
});

test('stalled native input detaches an overloaded auxiliary sender while desktop can still interrupt',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'desktop-proxy-stall-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const fixture=path.join(root,'native.mjs');
  writeFileSync(fixture,`import readline from 'node:readline';const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
const lines=readline.createInterface({input:process.stdin});lines.on('line',s=>{const m=JSON.parse(s);
if(m.method==='initialize')send({id:m.id,result:{ready:true}});
else if(m.method==='test/stall'){lines.pause();send({id:m.id,result:{paused:true}});setTimeout(()=>lines.resume(),1500);}
else if(m.method==='thread/read')send({id:m.id,result:{thread:{id:m.params.threadId}}});
else if(m.id!==undefined&&m.method)send({id:m.id,result:{ok:true}});
});`);
  const input=new PassThrough(),output=new PassThrough(),next=mailbox(output);
  const proxy=await startDesktopProxy({nativeExecutable:process.execPath,nativeArgs:[fixture],stateDir:path.join(root,'state'),input,output,errorOutput:new PassThrough()});t.after(()=>proxy.close());
  send(input,{id:1,method:'initialize',params:{}});await next();send(input,{method:'initialized'});
  const aux=await connect(JSON.parse(readFileSync(proxy.runtimePath,'utf8')));t.after(()=>aux.socket.destroy());
  send(aux.socket,{id:1,method:'initialize',params:{}});await aux.next();
  send(aux.socket,{id:2,method:'bridge/subscribe',params:{threadId:'selected'}});await aux.next();
  send(input,{id:2,method:'test/stall',params:{}});assert.equal((await next()).result.paused,true);
  const closed=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Auxiliary sender was not detached')),3000);aux.socket.once('close',()=>{clearTimeout(timer);resolve()});aux.socket.on('error',()=>{});});
  for(let i=0;i<18;i++)send(aux.socket,{id:10+i,method:'turn/start',params:{threadId:'selected',input:[{type:'text',text:'x'.repeat(1024*1024)}]}});
  await closed;
  send(input,{id:3,method:'turn/interrupt',params:{threadId:'selected',turnId:'native-turn'}});
  assert.deepEqual(await next(),{id:3,result:{ok:true}});
  assert.equal(existsSync(proxy.runtimePath),true);
});

test('native final protocol frame is drained before transport shutdown',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'desktop-proxy-drain-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const fixture=path.join(root,'native.mjs');
  writeFileSync(fixture,`process.stdout.write(JSON.stringify({method:'final/event',params:{text:'x'.repeat(1024*1024)}})+'\\n',()=>process.exit(9));`);
  const output=new PassThrough(),next=mailbox(output);
  const proxy=await startDesktopProxy({nativeExecutable:process.execPath,nativeArgs:[fixture],stateDir:path.join(root,'state'),input:new PassThrough(),output,errorOutput:new PassThrough()});t.after(()=>proxy.close());
  const message=await next();assert.equal(message.params.text.length,1024*1024);assert.equal((await proxy.done).code,9);
});
