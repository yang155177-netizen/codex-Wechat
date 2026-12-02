import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DesktopProjects} from '../host/desktop-projects.mjs';
import {CodexCatalog} from '../host/catalog.mjs';

function fixture(t){
  const base=mkdtempSync(path.join(os.tmpdir(),'desktop-projects-'));
  const home=path.join(base,'home'),folder=path.join(base,'Chinese space folder'),profile=path.join(base,'profile'),exe=path.join(base,'Codex.exe');
  for(const dir of [home,folder,profile])mkdirSync(dir);writeFileSync(exe,'fixture');
  t.after(()=>{assert.equal(path.dirname(base),path.resolve(os.tmpdir()));assert.ok(path.basename(base).startsWith('desktop-projects-'));rmSync(base,{recursive:true,force:true})});
  const catalog=new CodexCatalog({codexHome:home,stateDir:path.join(base,'state')});
  let result=null,connection={ready:true,generation:1,desktopExecutable:exe,desktopUserData:profile},polls=0;
  catalog.findNativeProject=()=>result;
  const calls=[],child=new EventEmitter();child.unref=()=>{};
  const adapter=new DesktopProjects({catalog,getConnection:()=>connection,timeoutMs:30,pollMs:10,
    spawn:(...args)=>{calls.push(args);return child},sleep:async()=>{polls++;}});
  return {adapter,catalog,folder,exe,profile,calls,child,set result(value){result=value},set connection(value){connection=value},get connection(){return connection},get polls(){return polls}};
}
test('registration uses official argument vector and confirms native identity, preserving profile',async t=>{
  const f=fixture(t);let reads=0;
  f.catalog.findNativeProject=()=>++reads>=3?{id:'native',nativeProjectId:'native',path:f.folder,title:'Desktop name'}:null;
  const result=await f.adapter.registerWorkspace(f.folder,'Requested name');
  assert.equal(result.nativeProjectId,'native');assert.equal(result.title,'Desktop name');
  assert.equal(f.calls.length,1);const [exe,args,options]=f.calls[0];
  assert.equal(exe,f.exe);assert.deepEqual(args,[`--user-data-dir=${f.profile}`,'--open-project',f.folder]);assert.equal(options.shell,false);assert.equal(options.windowsHide,true);assert.equal(options.env.CODEX_ELECTRON_USER_DATA_PATH,f.profile);
});
test('existing native registration returns without launching and local-only timeout is explicit',async t=>{
  const f=fixture(t);f.result={nativeProjectId:'present',path:f.folder,title:'Existing'};
  assert.equal((await f.adapter.registerWorkspace(f.folder,'Name')).nativeProjectId,'present');assert.equal(f.calls.length,0);
  f.result=null;await assert.rejects(f.adapter.registerWorkspace(f.folder,'Name'),{code:'DESKTOP_PROJECT_PENDING'});
  assert.equal(f.calls.length,1);assert.equal(f.polls,3);
});
test('unavailable metadata and invalid directories fail before any launch',async t=>{
  const f=fixture(t);f.connection={ready:true,generation:1};
  await assert.rejects(f.adapter.registerWorkspace(f.folder,'Name'),{code:'DESKTOP_PROJECT_UNSUPPORTED'});
  await assert.rejects(f.adapter.registerWorkspace('../relative','Name'));assert.equal(f.calls.length,0);
});
test('generation change and process error reject without replaying or terminating desktop',async t=>{
  const f=fixture(t);f.adapter.sleep=async()=>{f.connection={...f.connection,generation:2}};
  await assert.rejects(f.adapter.registerWorkspace(f.folder,'Name'),{code:'DESKTOP_DISCONNECTED'});assert.equal(f.calls.length,1);
  f.adapter.sleep=async()=>{f.child.emit('error',Error('fixture'))};
  await assert.rejects(f.adapter.registerWorkspace(f.folder,'Name'),{code:'DESKTOP_PROJECT_LAUNCH_FAILED'});assert.equal(f.calls.length,2);
});
test('same-path concurrent requests share one launch and ambiguous identity never succeeds',async t=>{
  const f=fixture(t);let release;f.adapter.sleep=()=>new Promise(r=>{release=r});
  const first=f.adapter.registerWorkspace(f.folder,'One'),second=f.adapter.registerWorkspace(f.folder,'Two');
  assert.equal(f.calls.length,1);f.result={nativeProjectId:'native',path:f.folder};release();
  assert.equal((await first).nativeProjectId,'native');assert.equal((await second).nativeProjectId,'native');
  f.catalog.findNativeProject=()=>{throw Object.assign(Error('ambiguous'),{code:'DESKTOP_PROJECT_AMBIGUOUS'})};
  await assert.rejects(f.adapter.registerWorkspace(f.folder,'One'),{code:'DESKTOP_PROJECT_AMBIGUOUS'});assert.equal(f.calls.length,1);
});

test('default desktop profile clears inherited override and non-executable metadata cannot launch',async t=>{
  const f=fixture(t),previous=process.env.CODEX_ELECTRON_USER_DATA_PATH,previousBridge=process.env.CODEX_WECHAT_DESKTOP_USER_DATA;
  process.env.CODEX_ELECTRON_USER_DATA_PATH=f.profile;
  process.env.CODEX_WECHAT_DESKTOP_USER_DATA=f.profile;
  try{
    f.connection={...f.connection,desktopUserData:undefined};
    f.adapter.sleep=async()=>{f.result={nativeProjectId:'native',path:f.folder}};
    await f.adapter.registerWorkspace(f.folder,'Name');
    assert.equal(Object.hasOwn(f.calls[0][2].env,'CODEX_ELECTRON_USER_DATA_PATH'),false);
    assert.equal(Object.hasOwn(f.calls[0][2].env,'CODEX_WECHAT_DESKTOP_USER_DATA'),false);
    assert.deepEqual(f.calls[0][1],['--open-project',f.folder]);
  }finally{if(previous===undefined)delete process.env.CODEX_ELECTRON_USER_DATA_PATH;else process.env.CODEX_ELECTRON_USER_DATA_PATH=previous;if(previousBridge===undefined)delete process.env.CODEX_WECHAT_DESKTOP_USER_DATA;else process.env.CODEX_WECHAT_DESKTOP_USER_DATA=previousBridge;}
  f.result=null;f.connection={...f.connection,desktopExecutable:f.folder};
  await assert.rejects(f.adapter.registerWorkspace(f.folder,'Name'),{code:'DESKTOP_PROJECT_UNSUPPORTED'});assert.equal(f.calls.length,1);
});
