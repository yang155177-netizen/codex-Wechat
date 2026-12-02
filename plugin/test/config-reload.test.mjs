import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {ConfigReload,readConfigFile} from '../host/config-reload.mjs';

const baseline={port:0,wechat:{progress:'brief'},mediaDir:'/media'};
function fixture(t,apply=async()=>true){
 let text=JSON.stringify(baseline);const statuses=[];
 const reload=new ConfigReload({current:baseline,read:async()=>text,normalize:v=>{if(v.wechat?.progress==='invalid')throw Error('private-value');return v},apply,onStatus:s=>statuses.push(s)});
 t.after(()=>reload.close());return {reload,statuses,set value(v){text=JSON.stringify(v)},set text(v){text=v}};
}
test('WeChat changes wait while busy and apply without treating media changes as backend replacement',async t=>{
 let busy=true,calls=0;const f=fixture(t,async(next,{stillCurrent})=>{calls++;assert.equal(await stillCurrent(),true);return !busy});
 await f.reload.check();assert.equal(calls,0);
 f.value={...baseline,wechat:{progress:'off',media:{dir:'/new'}},mediaDir:'/new'};
 await f.reload.check();assert.equal(f.reload.status.state,'pending');assert.equal(f.reload.current,baseline);
 busy=false;await f.reload.check();assert.equal(calls,2);assert.equal(f.reload.status.revision,1);assert.equal(f.reload.current.mediaDir,'/new');
 await f.reload.check();assert.equal(calls,2);
});
test('invalid and host-level changes retain current configuration without invoking the plugin',async t=>{
 let calls=0;const f=fixture(t,async()=>{calls++;return true});
 for(const text of ['{broken',JSON.stringify({...baseline,wechat:{progress:'invalid'}})]){f.text=text;await f.reload.check();assert.equal(f.reload.status.state,'invalid');assert.equal(JSON.stringify(f.reload.status).includes('private-value'),false)}
 f.value={...baseline,port:1234};await f.reload.check();assert.equal(f.reload.status.state,'restart-required');assert.equal(calls,0);
 f.value=baseline;await f.reload.check();assert.equal(f.reload.status.state,'idle');
});
test('an edit during quiescence supersedes the old proposal before it mutates state',async t=>{
 let release,entered;const started=new Promise(r=>{entered=r});const gate=new Promise(r=>{release=r});let accepted;
 const f=fixture(t,async(next,{stillCurrent})=>{entered();await gate;if(!await stillCurrent())return false;accepted=next;return true});
 f.value={...baseline,wechat:{progress:'off'}};const checking=f.reload.check();await started;
 f.value={...baseline,wechat:{progress:'verbose'}};release();await checking;assert.equal(accepted,undefined);assert.equal(f.reload.current,baseline);
 await f.reload.check();assert.equal(accepted.wechat.progress,'verbose');
});
test('failed reconfiguration is not automatically replayed until the file changes',async t=>{
 let calls=0;const f=fixture(t,async()=>{calls++;throw Error('private-value')});f.value={...baseline,wechat:false};
 await f.reload.check();await f.reload.check();assert.equal(calls,1);assert.equal(f.reload.status.state,'failed');assert.equal(f.reload.current,baseline);
 f.value={...baseline,wechat:{progress:'off'}};await f.reload.check();assert.equal(calls,2);
});
test('status distinguishes pending and failed proposals from the active generation',async t=>{
 let fail=false;const f=fixture(t,async()=>{if(fail)throw Error('failed');return false});
 await f.reload.check();assert.equal(f.reload.status.activeGeneration,0);
 f.value={...baseline,wechat:{progress:'off'}};await f.reload.check();const first=f.reload.status.requestedGeneration;
 f.value={...baseline,wechat:{progress:'verbose'}};await f.reload.check();assert.ok(f.reload.status.requestedGeneration>first);assert.equal(f.reload.status.activeGeneration,0);
 fail=true;await f.reload.check();const failed=f.reload.status.requestedGeneration;assert.equal(f.reload.status.state,'failed');
 await f.reload.check();assert.equal(f.reload.status.requestedGeneration,failed);
 f.text+=' ';await f.reload.check();assert.ok(f.reload.status.requestedGeneration>failed);assert.equal(f.reload.status.activeGeneration,0);
});
test('same configuration is reapplied when the previous instance could not be restored',async t=>{
 let available=false,calls=0;
 const reload=new ConfigReload({current:baseline,read:async()=>JSON.stringify(baseline),normalize:v=>v,isAvailable:()=>available,
   apply:async()=>{calls++;available=true;return true}});t.after(()=>reload.close());
 await reload.check();assert.equal(calls,1);assert.equal(reload.status.state,'idle');assert.equal(reload.status.activeAvailable,true);
});
test('checks are serialized and close aborts and awaits a running transition',async t=>{
 let entered,finished=false;const started=new Promise(r=>{entered=r});let calls=0;
 const f=fixture(t,async(_next,{signal})=>{calls++;entered();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));finished=true;return false});
 f.value={...baseline,wechat:false};const a=f.reload.check();await started;const b=f.reload.check();
 await f.reload.close();await Promise.all([a,b]);assert.equal(finished,true);assert.equal(calls,1);assert.equal(f.reload.status.state,'stopped');
 await f.reload.check();assert.equal(calls,1);
});
test('config file reads are bounded and reject invalid UTF-8',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'wechat-config-read-'));t.after(()=>rm(dir,{recursive:true,force:true}));const file=path.join(dir,'config.json');
 await writeFile(file,'\ufeff{"wechat":false}');assert.equal(await readConfigFile(file),'{"wechat":false}');
 await writeFile(file,Buffer.alloc(256*1024+1));await assert.rejects(()=>readConfigFile(file));
 await writeFile(file,Buffer.from([0xff]));await assert.rejects(()=>readConfigFile(file));
});
