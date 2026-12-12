import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,mkdir,writeFile,readFile,rm,readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { CodexHost } from '../host/codex-host.mjs'
import { createContext } from '../host/context.mjs'
import { WechatBridge } from '../vendor/dsh-wechat/lib/bridge.js'
import { createWechatTools } from '../vendor/dsh-wechat/lib/tools.js'
import { createFakeClient, createTempStore } from '../vendor/dsh-wechat/test/helpers.mjs'
import { createLogger } from '../vendor/dsh-wechat/lib/log.js'
async function fixture(t){
 const dir=await mkdtemp(path.join(os.tmpdir(),'cw-outside-')),project=path.join(dir,'project'),stateDir=path.join(dir,'state'),privateDir=path.join(dir,'private')
 for(const p of [project,stateDir,privateDir])await mkdir(p)
 const ctx=createContext(),host=new CodexHost(ctx,{rpc:{close:async()=>{}},catalog:{},stateDir,privateRoots:[privateDir]})
 const agent={id:'owner',session:{id:'owner'},active:{abort:new AbortController()},queue:[],idleWaiters:[]}
 host.live.set(agent.id,agent);host.saved.owner={cwd:project}
 const file=path.join(dir,'report.txt');await writeFile(file,'approved bytes')
 let sent=0,frozen
 ctx.get('tools').register({name:'wechat_send_file',execute:async args=>{sent++;frozen=args.path;return readFile(args.path,'utf8')}})
 t.after(async()=>{await ctx.dispose();await rm(dir,{recursive:true,force:true})})
 return {ctx,host,agent,dir,project,stateDir,privateDir,file,get sent(){return sent},get frozen(){return frozen},call:(args={})=>host.callTool(agent.id,'wechat_send_file',{path:file,...args})}
}
test('outside approval freezes bytes, previews exact destination and cleans only snapshot',async t=>{
 const f=await fixture(t)
 f.ctx.on('approval/request',async r=>{
  assert.equal(r.agent,f.agent);assert.equal(f.host.pendingRequests.size,1)
  for(const value of [f.file,'report.txt','14',createHash('sha256').update('approved bytes').digest('hex'),'target-user'])assert.ok(r.displayReason.includes(value)||r.displayReason.includes(JSON.stringify(value).slice(1,-1)),value)
  await writeFile(f.file,'changed later');return 'allowed-once'
 })
 assert.equal(await f.call({toUserId:'target-user'}),'approved bytes');assert.equal(f.sent,1)
 assert.equal(await readFile(f.file,'utf8'),'changed later');assert.deepEqual(await readdir(path.dirname(f.frozen)).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e)),[])
 assert.equal(f.host.pendingRequests.size,0)
})
for(const answer of ['rejected','cancelled','allowed','allowed-always',undefined])test(`outside ${answer} never delivers`,async t=>{const f=await fixture(t);f.ctx.on('approval/request',()=>answer);await assert.rejects(f.call(),/审批|批准|取消/);assert.equal(f.sent,0)})
test('without interactive route outside file is clearly refused',async t=>{const f=await fixture(t);f.host.web={origin:'fixture'};await assert.rejects(f.call(),/审批|批准/);assert.equal(f.sent,0)})
for(const action of ['cancel','replace','tool-cancel'])test(`outside ${action} blocks delivery`,async t=>{
 const f=await fixture(t),controller=new AbortController()
 f.ctx.on('approval/request',r=>{if(action==='cancel')f.agent.active.abort.abort();if(action==='replace')f.agent.active={abort:new AbortController()};if(action==='tool-cancel')controller.abort();return 'allowed-once'})
 await assert.rejects(f.host.callTool('owner','wechat_send_file',{path:f.file},{signal:controller.signal}),/cancel|active turn/);assert.equal(f.sent,0)
})
test('private roots denied but ordinary project config and received media pass without approval',async t=>{
 const f=await fixture(t);let approvals=0;f.ctx.on('approval/request',()=>{approvals++;return 'allowed-once'})
 for(const root of [f.privateDir,f.stateDir]){const file=path.join(root,'data.json');await writeFile(file,'private');await assert.rejects(f.call({path:file}),/私有|凭据/)}
 for(const file of [path.join(f.project,'config.json'),path.join(f.host.mediaDir,'received.txt')]){await mkdir(path.dirname(file),{recursive:true});await writeFile(file,'ordinary');assert.equal(await f.call({path:file}),'ordinary')}
 assert.equal(approvals,0)
})

test('preview fences a filename containing Markdown fences and links',async t=>{
 const f=await fixture(t),file=path.join(f.dir,'```[secret](target).txt');await writeFile(file,'test')
 f.ctx.on('approval/request',r=>{assert.match(r.displayReason,/\n````json\n/);assert.ok(r.displayReason.includes(JSON.stringify(file).slice(1,-1)));assert.ok(r.displayReason.endsWith('\n````'));return 'allowed-once'})
 assert.equal(await f.call({path:file}),'test')
})

import { link,symlink } from 'node:fs/promises'
test('private bridge credentials and desktop state cannot be approved for export',async t=>{
 const f=await fixture(t)
 for(const dir of ['.codexbridge','Codex-Wechat-Desktop']){
  const folder=path.join(f.dir,dir)
  await mkdir(folder)
  const file=path.join(folder,'private.json')
  await writeFile(file,'private')
  await assert.rejects(f.call({path:file}),/私有|凭据/)
 }
})
test('reject Windows network and device paths before filesystem access',{skip:process.platform!=='win32'},async t=>{
 const f=await fixture(t)
 for(const file of ['//./NUL','//?/C:/report.txt','/root-relative.txt'])
  await assert.rejects(f.call({path:file}),/local drive/)
})
for(const kind of ['hardlink','junction'])test(`outside ${kind} is refused before requesting approval`,async t=>{
 const f=await fixture(t);let approvals=0;f.ctx.on('approval/request',()=>{approvals++;return 'allowed-once'})
 let file
 if(kind==='hardlink'){file=path.join(f.dir,'hard.txt');await link(f.file,file)}
 else{const linked=path.join(f.dir,'linked');await symlink(f.project,linked,'junction');await writeFile(path.join(f.project,'report.txt'),'test');file=path.join(linked,'report.txt')}
 await assert.rejects(f.call({path:file}),/Invalid/);assert.equal(approvals,0);assert.equal(f.sent,0)
})
test('cancelled pending approval settles even when answerer never responds, and removes snapshot',async t=>{
 const f=await fixture(t);let ready;const waiting=new Promise(r=>ready=r)
 f.ctx.on('approval/request',()=>{ready();return new Promise(()=>{})})
 const call=f.call();await waiting;f.agent.active.abort.abort();await assert.rejects(call,/cancel/)
 assert.equal(f.host.pendingRequests.size,0);assert.deepEqual(await readdir(path.join(f.stateDir,'outbound')),[]);assert.equal(await readFile(f.file,'utf8'),'approved bytes')
})
test('delivery failure cleans the snapshot after the delivery settles',async t=>{
 const f=await fixture(t);let frozen,settle
 f.host.tools.set('wechat_send_file',{execute:args=>{frozen=args.path;return new Promise((resolve,reject)=>{settle=()=>reject(Error('fake upload failure'))})}})
 f.ctx.on('approval/request',()=> 'allowed-once')
 const call=f.call();await new Promise(r=>setImmediate(r));assert.equal(await readFile(frozen,'utf8'),'approved bytes');settle()
 await assert.rejects(call,/fake upload/);await assert.rejects(readFile(frozen),{code:'ENOENT'});assert.equal(await readFile(f.file,'utf8'),'approved bytes')
})

test('host approval and the real WeChat queue deliver only the approved file to the bound conversation',async t=>{
 const f=await fixture(t), temp=await createTempStore(), client=createFakeClient()
 t.after(()=>temp.cleanup())
 const bridge=new WechatBridge({ctx:f.ctx,config:temp.config,store:temp.store,client,logger:createLogger('silent')})
 const chat='p2p:owner@im.wechat'
 await temp.store.setSession(chat,f.agent.session.id)
 bridge.setConnected(true,'bot-a')
 const tool=createWechatTools({ctx:f.ctx,bridge}).find(t=>t.name==='wechat_send_file')
 f.host.tools.set(tool.name,tool)
 let approvals=0
 f.ctx.on('approval/request',async r=>{
  assert.ok(r.displayReason.includes(chat))
  assert.equal(client.uploads.length,0)
  if(++approvals===1)return 'rejected'
  await writeFile(f.file,'edited after approval')
  return 'allowed-once'
 })
 await assert.rejects(f.call(),/未获/)
 assert.equal(client.sent.length,0)
 await f.call()
 assert.equal(approvals,2)
 assert.equal(client.sent.length,1)
 assert.equal(client.sent[0].toUserId,'owner@im.wechat')
 assert.equal(client.sent[0].item.file_item.file_name,'report.txt')
 assert.equal(client.uploads[0].rawMd5,createHash('md5').update('approved bytes').digest('hex'))
 assert.deepEqual(await readdir(path.join(f.stateDir,'outbound')),[])
})
