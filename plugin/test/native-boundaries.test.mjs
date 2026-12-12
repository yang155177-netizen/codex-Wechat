import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, open, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createContext } from '../host/context.mjs'
import { CodexHost } from '../host/codex-host.mjs'

async function fixture(t, {httpOnly=false,customMedia=false,maxOutboundBytes}={}) {
  const directory=await mkdtemp(path.join(os.tmpdir(),'cw-boundaries-'))
  const project=path.join(directory,'project'),stateDir=path.join(directory,'state')
  const media=customMedia?path.join(directory,'自定义附件'):path.join(stateDir,'wechat','media')
  await mkdir(project,{recursive:true});await mkdir(media,{recursive:true})
  const calls=[];let notifications,requests
  const rpc={options:{httpOnly},start:async()=>{},close:async()=>{},onFailure:()=>()=>{},
    onNotification(fn){notifications=fn;return()=>{}},onRequest(fn){requests=fn;return()=>{}},
    serverRequest:(method,params)=>requests(method,params,'approval-1'),
    request:async(method,params)=>{
      calls.push({method,params})
      if(method==='config/read')return {config:{mcp_servers:{external:{url:'http://invalid'},private_external:{command:'fake'},codex_wechat:{url:'http://old.invalid'}}}}
      if(method==='model/list')return {data:[]}
      if(method==='thread/start')return {thread:{id:'native-1',cwd:project}}
      if(method==='thread/read')return {thread:{id:params.threadId,cwd:project,status:{type:'notLoaded'}}}
      if(method==='thread/resume')return {thread:{id:params.threadId,cwd:project}}
      if(method==='turn/start'){
        queueMicrotask(()=>notifications({method:'turn/started',params:{threadId:params.threadId,turn:{id:'turn-1'}}}))
        return {turn:{id:'turn-1'}}
      }
      return {}
    }}
  const ctx=createContext()
  const catalog={listWorkspaces:()=>[{path:project,title:'Fixture'}],
    threads:()=>[{id:'native-old',cwd:project,title:'Old fixture'}],readMessages:()=>[]}
  const host=new CodexHost(ctx,{rpc,catalog,stateDir,mediaDir:media,maxOutboundBytes,web:{origin:'http://127.0.0.1:43210',token:'test-only-token'}})
  await host.start()
  t.after(async()=>{await host.close();await ctx.dispose();await rm(directory,{recursive:true,force:true})})
  async function active(input={content:[{type:'text',text:'test'}]}) {
    const {agent}=await host.create({sessionId:'alias-a',meta:{cwd:project}})
    agent.followup(input);await new Promise(resolve=>setImmediate(resolve));return agent
  }
  return {host,ctx,rpc,calls,directory,project,stateDir,media,active}
}

test('host discovers inherited MCPs then disables them on new and resumed threads',async t=>{
  const {host,calls,project}=await fixture(t)
  await host.create({sessionId:'alias-a',meta:{cwd:project}})
  await host.resume({resumeSessionId:'native-old'})
  assert.equal(calls[0].method,'config/read')
  for(const method of ['thread/start','thread/resume']){
    const config=calls.find(call=>call.method===method).params.config
    assert.equal(config['mcp_servers.external.enabled'],false)
    assert.equal(config['mcp_servers.private_external.enabled'],false)
    assert.equal(config['mcp_servers.codex_wechat.enabled'],undefined)
    assert.equal(config['mcp_servers.codex_wechat'].enabled,true)
    assert.equal(config['mcp_servers.codex_wechat'].required,true)
    assert.match(config['mcp_servers.codex_wechat'].url,/\/mcp\/(alias-a|native-old)$/)
  }
  assert.ok(!calls.some(call=>call.method==='config/value/write'||call.method==='config/batchWrite'))
})

test('explicit HTTP choice is forwarded when resuming an existing native thread',async t=>{
  const {host,calls}=await fixture(t,{httpOnly:true})
  await host.resume({resumeSessionId:'native-old'})
  const resume=calls.find(call=>call.method==='thread/resume').params
  assert.equal(resume.threadId,'native-old');assert.equal(resume.modelProvider,'wechat_http')
  assert.equal(calls.find(call=>call.method==='thread/read').params.includeTurns,false)
})

test('MCP approval accepts only the owned server and current turn without persistence',async t=>{
  const {rpc,active}=await fixture(t);await active()
  const request={threadId:'native-1',turnId:'turn-1',serverName:'codex_wechat',mode:'form',
    _meta:{codex_approval_kind:'mcp_tool_call',persist:['session','always']},requestedSchema:{type:'object',properties:{}}}
  assert.deepEqual(await rpc.serverRequest('mcpServer/elicitation/request',request),{action:'accept',content:{}})
  for(const change of [
    {serverName:'external'}, {mode:'url'}, {_meta:{codex_approval_kind:'unknown'}},
    {requestedSchema:{type:'object',properties:{password:{type:'string'}}}},
    {requestedSchema:undefined},
  ]){
    const result=await rpc.serverRequest('mcpServer/elicitation/request',{...request,...change})
    assert.equal(result.action,'decline')
  }
  for(const change of [{threadId:'other-native'},{turnId:'other-turn'},{turnId:null}])
    await assert.rejects(rpc.serverRequest('mcpServer/elicitation/request',{...request,...change}),/active turn/)
})

test('trusted downloaded images become native localImage input',async t=>{
  const {media,active,calls}=await fixture(t)
  const image=path.join(media,'downloaded.png');await writeFile(image,Buffer.from([137,80,78,71]))
  await active({content:[{type:'text',text:'describe'}],attachments:[{type:2,path:image}]})
  const input=calls.find(call=>call.method==='turn/start').params.input
  assert.deepEqual(input.filter(item=>item.type==='localImage'),[{type:'localImage',path:image}])
})

test('outside images and untrusted file types cannot become localImage input',async t=>{
  const {host,project,media}=await fixture(t)
  const outside=path.join(project,'outside.png');await writeFile(outside,'fixture')
  assert.throws(()=>host.imageInputs([{type:2,path:outside}]),/图片/)
  const inside=path.join(media,'file.txt');await writeFile(inside,'fixture')
  assert.deepEqual(host.imageInputs([{type:4,path:inside}]),[])
})

test('configured outbound size permits a 51 MiB file and rejects files above the chosen limit',async t=>{
  const size=51*1024*1024;const {host,ctx,project,active}=await fixture(t,{maxOutboundBytes:size});const agent=await active();
  const file=path.join(project,'synthetic-large.bin'),handle=await open(file,'w');await handle.truncate(size);await handle.close();
  let sent=0;ctx.get('tools').register({name:'wechat_send_file',execute:async args=>{sent++;return (await stat(args.path)).size}});
  assert.equal(await host.callTool(agent.id,'wechat_send_file',{path:file}),size);
  host.maxOutboundBytes=size-1;await assert.rejects(host.callTool(agent.id,'wechat_send_file',{path:file}),/Invalid|limit|大小/);assert.equal(sent,1);
});

test('configured media directory supports image input and frozen attachment return',async t=>{
  const {host,ctx,media,directory,active,calls}=await fixture(t,{customMedia:true})
  const file=path.join(media,'received.png');await writeFile(file,'synthetic-image')
  const agent=await active({content:[{type:'text',text:'return attachment'}],attachments:[{type:2,path:file}]})
  const turn=calls.find(call=>call.method==='turn/start')
  assert.ok(turn,'a downloaded image in the configured media directory must reach Codex')
  assert.deepEqual(turn.params.input.filter(x=>x.type==='localImage'),[{type:'localImage',path:file}])
  let delivered
  ctx.get('tools').register({name:'wechat_send_file',execute:async args=>{delivered=args.path;return readFile(args.path,'utf8')}})
  assert.equal(await host.callTool(agent.id,'wechat_send_file',{path:file}),'synthetic-image')
  assert.notEqual(delivered,file)
  const outside=path.join(directory,'outside.png');await writeFile(outside,'outside')
  assert.throws(()=>host.imageInputs([{type:2,path:outside}]),/图片/)
  await assert.rejects(host.callTool(agent.id,'wechat_send_file',{path:outside}),/批准|审批/)
})

test('cancellation blocks both tools and further approval responses',async t=>{
  const {host,ctx,rpc,calls,active}=await fixture(t);const agent=await active();let executions=0
  ctx.get('tools').register({name:'wechat_send_text',execute:async()=>{executions++;return 'sent'}})
  await agent.cancel()
  await assert.rejects(host.callTool(agent.id,'wechat_send_text',{text:'must not send'}),/active turn/)
  await assert.rejects(rpc.serverRequest('mcpServer/elicitation/request',{threadId:'native-1',turnId:'turn-1',serverName:'codex_wechat',mode:'form',_meta:{codex_approval_kind:'mcp_tool_call'},requestedSchema:{type:'object',properties:{}}}),/active turn/)
  assert.equal(executions,0)
  assert.ok(calls.some(call=>call.method==='turn/interrupt'&&call.params.turnId==='turn-1'))
})

for(const filename of ['.npmrc','signing.key'])test(`outbound ${filename} is rejected before delivery`,async t=>{
  const {host,ctx,project,active}=await fixture(t);const agent=await active();let sent=0
  ctx.get('tools').register({name:'wechat_send_file',execute:async()=>{sent++;return 'sent'}})
  const file=path.join(project,filename);await writeFile(file,'synthetic-test-secret')
  await assert.rejects(host.callTool(agent.id,'wechat_send_file',{path:file}),/凭据|私有|拒绝|Invalid|secret/i)
  assert.equal(sent,0)
})

test('Windows alternate data stream cannot be exported', {skip:process.platform!=='win32'},async t=>{
  const {host,ctx,project,active}=await fixture(t);const agent=await active();let sent=0
  ctx.get('tools').register({name:'wechat_send_file',execute:async()=>{sent++;return 'sent'}})
  const base=path.join(project,'report.txt');await writeFile(base,'ordinary report')
  const ads=base+':hidden';await writeFile(ads,'synthetic-stream-secret')
  await assert.rejects(host.callTool(agent.id,'wechat_send_file',{path:ads}),/凭据|私有|拒绝|Invalid|ADS|stream|路径/i)
  assert.equal(sent,0)
})
