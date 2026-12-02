import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {createContext} from '../host/context.mjs'
import {apply} from '../vendor/dsh-wechat/lib/index.js'

test('login route works immediately when registered during asynchronous boot',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'wechat-boot-race-'));let respond
 const response=new Promise(resolve=>{respond=resolve})
 const ctx=createContext({agents:{},sessions:{},connection:{requestRejection:()=>undefined},tools:{register:()=>()=>{}},webServer:{register(route){
  const res={writeHead(status){this.status=status},end(body){respond({status:this.status,body})}}
  route.handler({url:'/dsh-wechat/api/add',method:'POST',headers:{}},res).catch(error=>respond({error}))
  return ()=>{}
 }}})
 t.after(async()=>{await ctx.dispose();await rm(dir,{recursive:true,force:true})})
 t.mock.method(globalThis,'fetch',async()=>{throw Error('Network disabled for boot test')})
 apply(ctx,{stateDir:dir,autoLogin:false,qrInCard:true,logLevel:'silent'})
 const result=await response;assert.equal(result.error,undefined);assert.equal(result.status,200)
 await new Promise(resolve=>setImmediate(resolve))
})

test('disposal during boot does not publish routes or tools afterward',async t=>{
 const fsPromises=(await import('node:fs/promises')).default
 const {syncBuiltinESMExports}=await import('node:module')
 const read=fsPromises.readFile;let reads=0,entered,release,cleanup
 const paused=new Promise(resolve=>{entered=resolve}),gate=new Promise(resolve=>{release=resolve})
 t.mock.method(fsPromises,'readFile',async(file,...args)=>{
  const data=await read(file,...args)
  if(String(file).endsWith('/dsh-wechat/package.json')&&++reads===2){entered();await gate}
  return data
 });syncBuiltinESMExports()
 const dir=await mkdtemp(path.join(tmpdir(),'wechat-stop-boot-'));const routes=[],tools=[]
 const services={webServer:{register:r=>{routes.push(r);return ()=>{}}},tools:{register:r=>{tools.push(r);return ()=>{}}},connection:{requestRejection:()=>undefined}}
 // Keep host services available after plugin disposal, as a shared host does.
 const ctx={get:name=>services[name],on:()=>()=>{},effect:start=>{cleanup=start()}}
 t.after(async()=>{release();await cleanup?.();t.mock.restoreAll();syncBuiltinESMExports();await rm(dir,{recursive:true,force:true})})
 apply(ctx,{stateDir:dir,autoLogin:false,qrInCard:true,logLevel:'silent'})
 await paused
 let disposed=false;const stopping=Promise.resolve(cleanup()).then(()=>{disposed=true})
 await new Promise(resolve=>setImmediate(resolve));assert.equal(disposed,false,'cleanup awaits the boot task before releasing its resources')
 release();await stopping;await new Promise(resolve=>setImmediate(resolve))
 assert.equal(routes.length,0);assert.equal(tools.length,0)
})
