import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {DesktopRpc} from '../host/desktop-rpc.mjs';
import {DesktopConnection} from '../host/desktop-connection.mjs';

const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<100;i++){if(fn())return;await pause(10);}throw Error('Condition timed out');}
function fixture(t){
  const runtimeDir=mkdtempSync(path.join(os.tmpdir(),'desktop-discovery-'));
  t.after(()=>rmSync(runtimeDir,{recursive:true,force:true}));
  const endpoints=new Map(),instances=[];
  const record=(name,live=true)=>{const file=path.join(runtimeDir,`desktop-runtime-123-${name}.json`);writeFileSync(file,'{}');endpoints.set(file,live);return file;};
  const rpcFactory=({runtimePath})=>{
    const rpc={runtimePath,ready:false,closed:false,notifications:new Set(),failures:new Set(),calls:[],
      async start(){if(!endpoints.get(runtimePath))throw Error('secret unavailable');if(endpoints.get(runtimePath)==='initializing'){this.socket={};throw Error('primary not ready');}this.ready=true;return this;},
      onNotification(fn){this.notifications.add(fn);return ()=>this.notifications.delete(fn);},
      onRequest(fn){this.handler=fn;return ()=>{this.handler=null;};},
      onFailure(fn){this.failures.add(fn);return ()=>this.failures.delete(fn);},
      async request(method,params){this.calls.push({method,params});if(this.closed)throw Error('closed');return {method};},
      async subscribe(threadId){return this.request('bridge/subscribe',{threadId});},
      async close(){this.closed=true;this.ready=false;},
      fail(){this.closed=true;this.ready=false;for(const fn of this.failures)fn(Error('secret connection lost'));},
      notify(message){for(const fn of this.notifications)fn(message);}};
    instances.push(rpc);return rpc;
  };
  const connection=new DesktopConnection({runtimeDir,rpcFactory,retryMs:15,probeTimeoutMs:100});
  t.after(()=>connection.close());
  return {runtimeDir,endpoints,instances,record,connection};
}

test('waits for desktop, ignores failed stale records, and discovers a later runtime',async t=>{
  const f=fixture(t);f.record('stale',false);await f.connection.start();
  assert.equal(f.connection.ready,false);assert.equal(f.connection.state.status,'waiting');
  await assert.rejects(f.connection.request('turn/start'),/桌面/);
  const live=f.record('live');await until(()=>f.connection.ready);
  assert.equal(f.connection.current.runtimePath,live);assert.equal(f.connection.ownsBackend,false);
  assert.equal(f.instances.filter(r=>r.runtimePath.endsWith('stale.json')).every(r=>r.closed),true);
});

test('multiple authenticated initialized endpoints are ambiguous and every probe closes',async t=>{
  const f=fixture(t);f.record('one');f.record('two');await f.connection.start();
  assert.equal(f.connection.state.status,'ambiguous');assert.equal(f.connection.ready,false);
  assert.equal(f.instances.every(r=>r.closed),true);
  await assert.rejects(f.connection.request('thread/start'),/桌面/);
});

test('authenticated endpoint still awaiting primary initialization also makes discovery ambiguous',async t=>{
  const f=fixture(t);f.record('one');f.record('two','initializing');await f.connection.start();
  assert.equal(f.connection.state.state,'ambiguous');assert.equal(f.connection.ready,false);
  assert.equal(f.instances.every(r=>r.closed),true);
});

test('reconnect preserves handlers, fences old events, never replays requests, and closes only auxiliaries',async t=>{
  const f=fixture(t),oldFile=f.record('first'),events=[],disconnections=[],generations=[];
  f.connection.onNotification(m=>events.push(m));f.connection.onDisconnect(e=>disconnections.push(e));
  f.connection.onReconnect(info=>generations.push(info.generation));
  f.connection.onRequest(async()=>({decision:'decline'}));await f.connection.start();
  const old=f.connection.current;assert.deepEqual(await old.handler('approval',{},1),{decision:'decline'});
  await f.connection.request('turn/start',{threadId:'t'});f.endpoints.set(oldFile,false);old.fail();
  await assert.rejects(f.connection.request('turn/start'),/桌面/);
  f.record('second');await until(()=>f.connection.ready&&f.connection.current!==old);
  old.notify({method:'old'});f.connection.current.notify({method:'new'});
  assert.deepEqual(events,[{method:'new'}]);assert.equal(disconnections.length,1);
  assert.deepEqual(generations,[1,2]);assert.equal(f.instances.reduce((n,r)=>n+r.calls.filter(c=>c.method==='turn/start').length,0),1);
  assert.deepEqual(await f.connection.current.handler('approval',{},2),{decision:'decline'});
  await f.connection.close();const count=f.instances.length;await pause(45);
  assert.equal(f.instances.length,count);assert.equal(f.instances.every(r=>r.closed),true);
});

test('close cancels an in-flight discovery and cannot publish a late connection',async t=>{
  const f=fixture(t);f.record('slow');let release;
  f.connection.rpcFactory=options=>{const rpc={ready:false,closed:false,start:()=>new Promise(r=>release=()=>{rpc.ready=true;r(rpc);}),close:async()=>{rpc.closed=true;},onNotification:()=>()=>{},onRequest:()=>()=>{},onFailure:()=>()=>{}};return rpc;};
  const starting=f.connection.start();await until(()=>release);const closing=f.connection.close();release();
  await Promise.all([starting,closing]);assert.equal(f.connection.ready,false);assert.equal(f.connection.state.status,'closed');
});

test('real auxiliary transport retries primary initialization, rotates runtime, and does not replay an uncertain mutation',async t=>{
  const f=fixture(t),token='a'.repeat(64),sockets=new Set();let primaryReady=false,mutations=0,connections=0;
  const server=http.createServer();
  server.on('upgrade',(request,socket)=>{
    assert.equal(request.headers.authorization,'Bearer '+token);connections++;sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: codex-wechat\r\n\r\n');
    let buffer='';socket.on('data',data=>{buffer+=data;let end;while((end=buffer.indexOf('\n'))>=0){
      const message=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
      if(message.method==='turn/start'){mutations++;socket.destroy();continue;}
      socket.write(JSON.stringify(message.method==='initialize'&&!primaryReady?
        {id:message.id,error:{code:-32001,message:'Desktop backend is not ready'}}:
        {id:message.id,result:{ok:true}})+'\n');
    }});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});
  const record=()=>({version:1,origin:`http://127.0.0.1:${server.address().port}`,token});
  const oldFile=f.record('old');writeFileSync(oldFile,JSON.stringify(record()));
  f.connection.rpcFactory=options=>new DesktopRpc(options);
  await f.connection.start();assert.equal(f.connection.ready,false);
  primaryReady=true;await until(()=>f.connection.ready);assert.equal(f.connection.generation,1);
  await assert.rejects(f.connection.request('turn/start',{threadId:'selected'}));
  rmSync(oldFile);const next=f.record('new');writeFileSync(next,JSON.stringify(record()));
  await until(()=>f.connection.ready&&f.connection.generation===2);
  assert.equal(f.connection.current.runtimePath,next);assert.equal(mutations,1);
  assert.ok(connections>=3);await f.connection.close();assert.equal(server.listening,true);
});

test('bounded discovery refuses excess candidates before any network probe',async t=>{
  const f=fixture(t);for(let i=0;i<17;i++)f.record(String(i));
  await f.connection.start();assert.equal(f.connection.state.state,'ambiguous');assert.equal(f.instances.length,0);
});
