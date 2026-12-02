import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startDesktopProxy} from '../host/desktop-proxy.mjs';
import {DesktopRpc} from '../host/desktop-rpc.mjs';

test('shared RPC observes selected native approval, suppresses losing answer, and closes only its connection',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'desktop-rpc-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const fixture=path.join(root,'native.mjs');
  writeFileSync(fixture,`import readline from 'node:readline';const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');let answers=[];
readline.createInterface({input:process.stdin}).on('line',s=>{const m=JSON.parse(s);
if(!m.method){answers.push(m);send({method:'serverRequest/resolved',params:{requestId:m.id}});}
else if(m.method==='initialize')send({id:m.id,result:{userAgent:'fixture'}});
else if(m.method==='thread/read')send({id:m.id,result:{thread:{id:m.params.threadId}}});
else if(m.method==='turn/start'){send({id:m.id,result:{turn:{id:'turn-1'}}});send({id:22,method:'item/fileChange/requestApproval',params:{threadId:m.params.threadId,turnId:'turn-1',itemId:'patch'}});}
else if(m.method==='test/answers')send({id:m.id,result:answers});
else if(m.method==='model/list')send({id:m.id,result:{pid:process.pid}});
});`);
  const input=new PassThrough(),output=new PassThrough();let buffer='';const messages=[];
  output.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\n'))>=0){messages.push(JSON.parse(buffer.slice(0,end)));buffer=buffer.slice(end+1)}});
  const waitFor=async predicate=>{for(let i=0;i<300;i++){const found=messages.find(predicate);if(found)return found;await new Promise(r=>setTimeout(r,10));}throw Error('Timed out waiting for desktop message')};
  const send=m=>input.write(JSON.stringify(m)+'\n');
  const proxy=await startDesktopProxy({nativeExecutable:process.execPath,nativeArgs:[fixture],stateDir:path.join(root,'private'),desktopExecutable:process.execPath,desktopUserData:root,input,output,errorOutput:new PassThrough()});t.after(()=>proxy.close());
  send({id:1,method:'initialize',params:{}});await waitFor(m=>m.id===1);send({method:'initialized'});
  const rpc=new DesktopRpc({runtimePath:proxy.runtimePath});t.after(()=>rpc.close());
  assert.equal(rpc.ownsBackend,false);await rpc.start();
  assert.deepEqual(rpc.desktopLaunch,{desktopExecutable:process.execPath,desktopUserData:root});
  await rpc.subscribe('selected');
  let release,requested;const seen=new Promise(r=>requested=r);
  rpc.onRequest((method,params,id)=>{requested({method,params,id});return new Promise(r=>release=r)});
  let resolved;const resolution=new Promise(r=>resolved=r);rpc.onNotification(m=>{if(m.method==='serverRequest/resolved')resolved(m)});
  await rpc.request('turn/start',{threadId:'selected',input:[]});
  assert.equal((await seen).method,'item/fileChange/requestApproval');
  send({id:22,result:{decision:'decline'}});await resolution;
  release({decision:'accept'});await new Promise(r=>setImmediate(r));
  send({id:5,method:'test/answers',params:{}});assert.deepEqual((await waitFor(m=>m.id===5)).result,[{id:22,result:{decision:'decline'}}]);
  const pid=(await rpc.request('model/list')).pid;
  await rpc.close();
  send({id:6,method:'model/list',params:{}});assert.equal((await waitFor(m=>m.id===6)).result.pid,pid);
});

test('shared RPC rejects nonlocal endpoints before sending any credential',async()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'desktop-rpc-invalid-'));
  try{const runtimePath=path.join(root,'runtime.json');writeFileSync(runtimePath,JSON.stringify({version:1,origin:'https://example.com',token:'a'.repeat(64)}));
    const rpc=new DesktopRpc({runtimePath});await assert.rejects(rpc.start(),/runtime|运行|endpoint|configuration/i);await rpc.close();
  }finally{rmSync(root,{recursive:true,force:true})}
});
