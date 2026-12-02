import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createContext } from '../host/context.mjs'
import { CodexHost } from '../host/codex-host.mjs'
import { resolveConfig } from '../host/main.mjs'

async function setup(t,{status='idle',turns=[],subscribe}={}) {
 const dir=await mkdtemp(path.join(os.tmpdir(),'shared-host-'))
 const ctx=createContext(),calls=[];let notify,requestHandler
 const rpc={ownsBackend:false,calls,onNotification(fn){notify=fn},onRequest(fn){requestHandler=fn},onFailure(fn){this.failure=fn},start:async()=>{},close:async()=>{rpc.closed=true},
 emit(method,params){return notify({method,params})},ask(method,params,id='approval1'){return requestHandler(method,params,id)},
 async subscribe(threadId){calls.push({method:'bridge/subscribe',params:{threadId}});await subscribe?.(rpc,threadId)},
 async request(method,params){calls.push({method,params});if(method==='config/read')throw Error('Forbidden shared config read');if(method==='model/list')return {data:[]};if(method==='thread/read')return {thread:{id:params.threadId,cwd:'/project',status:{type:status},turns}};if(method==='thread/start')return {thread:{id:'new1',cwd:'/project'}};if(method==='turn/start')return {turn:{id:'local1'}};return {}}}
 const catalog={listWorkspaces:()=>[{path:'/project'}],threads:()=>[{id:'old1',cwd:'/project',title:'Existing',createdAt:1}],readMessages:()=>[]}
 const host=new CodexHost(ctx,{rpc,catalog,stateDir:dir,web:{origin:'http://localhost',token:'secret'},defaultModel:'override'})
 t.after(async()=>{await host.close();await rm(dir,{recursive:true,force:true})});await host.start();return {host,ctx,rpc}
}
const tick=()=>new Promise(r=>setImmediate(r))
test('explicit shared cancellation delegates proven descendants and preserves connection on failure',async t=>{
 const {host,rpc}=await setup(t);const h=await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'stop-turn'}});
 const request=rpc.request.bind(rpc);rpc.request=async(method,params)=>{if(method==='bridge/cancelTurn')throw Error('Child stop rejected');return request(method,params)};
 await assert.rejects(()=>h.agent.cancel(),/Child stop rejected/);assert.equal(host.closed,false);assert.equal(rpc.closed,undefined);
 rpc.request=request;await h.agent.cancel();assert.deepEqual(rpc.calls.at(-1),{method:'bridge/cancelTurn',params:{threadId:'old1',turnId:'stop-turn'}});
});
test('shared startup and loaded resume preserve desktop configuration',async t=>{
 const {host,rpc,ctx}=await setup(t);const h=await host.resume({resumeSessionId:'old1',agentOptions:{model:'override'}})
 assert.equal(rpc.calls.some(c=>c.method==='config/read'||c.method==='thread/resume'),false)
 assert.deepEqual(host.threadConfig('old1'),{})
 assert.throws(()=>ctx.get('permissionPresets').set(h.agent.session,'workspace-write'),/桌面/)
 h.agent.followup({role:'user',content:[{type:'text',text:'hello'}]});await tick()
 assert.deepEqual(rpc.calls.find(c=>c.method==='turn/start').params,{threadId:'old1',input:[{type:'text',text:'hello'}]})
})
test('shared attachment observes running desktop turn and external messages',async t=>{
 const {host,rpc,ctx}=await setup(t,{status:'active',turns:[{id:'external1',status:'inProgress'}]});const events=[];ctx.on('session/event',(_s,e)=>events.push(e))
 const h=await host.resume({resumeSessionId:'old1'});assert.equal(h.agent.active.nativeId,'external1')
 await rpc.emit('item/completed',{threadId:'old1',turnId:'external1',item:{id:'u1',type:'userMessage',content:[{type:'text',text:'desktop question'}]}})
 await rpc.emit('item/completed',{threadId:'old1',turnId:'external1',item:{id:'a1',type:'agentMessage',text:'answer'}})
 await rpc.emit('turn/completed',{threadId:'old1',turn:{id:'external1',status:'completed'}})
 assert.equal(h.agent.status,'idle');assert.deepEqual(h.agent.messages.map(m=>m.content[0].text),['desktop question','answer']);assert.ok(events.some(e=>e.type==='turn/end'))
 await rpc.emit('turn/started',{threadId:'old1',turn:{id:'external2',status:'inProgress'}});assert.equal(h.agent.active.nativeId,'external2')
})
test('shared unloaded resume sends only identity and excludeTurns; new chats subscribe',async t=>{
 const {host,rpc}=await setup(t,{status:'notLoaded'});await host.resume({resumeSessionId:'old1'})
 assert.deepEqual(rpc.calls.find(c=>c.method==='thread/resume').params,{threadId:'old1',excludeTurns:true})
 await host.create({sessionId:'alias',meta:{cwd:'/project'}});assert.ok(rpc.calls.some(c=>c.method==='bridge/subscribe'&&c.params.threadId==='new1'))
})
test('shared close and handle disposal detach without native interruption or denial',async t=>{
 const {host,rpc,ctx}=await setup(t);const h=await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'t1'}})
 ctx.on('approval/request',r=>new Promise(resolve=>r.signal.addEventListener('abort',()=>resolve('cancelled'),{once:true})))
 const pending=rpc.ask('item/commandExecution/requestApproval',{threadId:'old1',turnId:'t1',itemId:'c',command:'echo hi',cwd:'/project'});await tick();await h.dispose();assert.equal(await pending,undefined)
 assert.equal(rpc.calls.some(c=>c.method==='turn/interrupt'),false);await host.close();assert.ok(rpc.closed)
})
test('desktop approval resolution aborts local wait without a competing native answer',async t=>{
 const {host,rpc,ctx}=await setup(t);await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'t1'}})
 let signal;ctx.on('approval/request',r=>{signal=r.signal;return new Promise(resolve=>r.signal.addEventListener('abort',()=>resolve('cancelled'),{once:true}))})
 const pending=rpc.ask('item/commandExecution/requestApproval',{threadId:'old1',turnId:'t1',itemId:'c',command:'echo hi',cwd:'/project'});await tick()
 await rpc.emit('serverRequest/resolved',{requestId:'approval1'});assert.ok(signal.aborted);assert.equal(await pending,undefined)
})
test('subscription replay has an agent before native approval arrives and requires file preview',async t=>{
 let pending;const {host,ctx}=await setup(t,{subscribe:async(rpc,threadId)=>{
 await rpc.emit('item/started',{threadId,turnId:'t1',item:{id:'c',type:'commandExecution',command:'echo hi',cwd:'/project'}})
 pending=rpc.ask('item/commandExecution/requestApproval',{threadId,turnId:'t1',itemId:'c',command:'echo hi',cwd:'/project'})
 }})
 ctx.on('approval/request',()=> 'allowed-once');await host.resume({resumeSessionId:'old1'});assert.deepEqual(await pending,{decision:'accept'})
 await assert.rejects(()=>host.onRequest('item/fileChange/requestApproval',{threadId:'old1',turnId:'t1',itemId:'missing'},'file1'),/preview/)
})
test('desktop runtime path must be absolute',()=>{assert.throws(()=>resolveConfig({desktopRuntimePath:'relative.json'}),/完整路径/)})

test('empty native catalog titles preserve a named local chat for natural-language selection',async t=>{
 const {host}=await setup(t);await host.resume({resumeSessionId:'old1'});host.saved.old1.title='共享桌面联调'
 host.catalog.threads=()=>[{id:'old1',cwd:'/project',title:''}]
 assert.equal(host.threadRows().find(t=>t.id==='old1').title,'共享桌面联调')
})

test('releasing a shared handle allows attaching again to the same running turn',async t=>{
 const {host,rpc}=await setup(t);const h=await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'ongoing'}})
 await h.dispose();const again=await host.resume({resumeSessionId:'old1'});assert.equal(again.agent.active?.nativeId,'ongoing');assert.equal(again.agent.active.abort.signal.aborted,false)
})
test('shared connection failure abandons pending native approval without answering or interrupting',async t=>{
 const {host,rpc,ctx}=await setup(t);await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'t1'}})
 ctx.on('approval/request',r=>new Promise(resolve=>r.signal.addEventListener('abort',()=>resolve('cancelled'),{once:true})))
 const pending=rpc.ask('item/commandExecution/requestApproval',{threadId:'old1',turnId:'t1',itemId:'c',command:'echo hi',cwd:'/project'});await tick();await host.failBackend();assert.equal(await pending,undefined)
 assert.equal(rpc.calls.some(c=>c.method==='turn/interrupt'),false)
})

test('shared permissions show desktop management instead of a fabricated local mode',async t=>{
 const {host,ctx}=await setup(t);const h=await host.resume({resumeSessionId:'old1'});assert.equal(ctx.get('permissionPresets').current(h.agent.session),'由桌面端管理');assert.deepEqual(ctx.get('permissionPresets').names,[]);assert.equal(ctx.get('hostApi').settings().defaultPermission,'由桌面端管理')
})
test('native thread closure clears local interaction and permits a fresh resume',async t=>{
 const {host,rpc,ctx}=await setup(t);const h=await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'closed-turn'}})
 ctx.on('approval/request',r=>new Promise(resolve=>r.signal.addEventListener('abort',()=>resolve('cancelled'),{once:true})))
 const pending=rpc.ask('item/commandExecution/requestApproval',{threadId:'old1',turnId:'closed-turn',itemId:'c',command:'echo hi',cwd:'/project'});await tick()
 await rpc.emit('thread/closed',{threadId:'old1'});assert.equal(h.agent.active,null);assert.equal(await pending,undefined)
 const count=rpc.calls.filter(c=>c.method==='thread/read').length;await host.resume({resumeSessionId:'old1'});assert.equal(rpc.calls.filter(c=>c.method==='thread/read').length,count+1)
 assert.equal(rpc.calls.some(c=>c.method==='turn/interrupt'),false)
})
test('command approval replay without cached item still reaches local UI',async t=>{
 let pending;const {host,ctx}=await setup(t,{subscribe:async(rpc,threadId)=>{pending=rpc.ask('item/commandExecution/requestApproval',{threadId,turnId:'t1',itemId:'c',command:'echo hi',cwd:'/project'});pending.catch(()=>{})}})
 ctx.on('approval/request',()=> 'allowed-once');await host.resume({resumeSessionId:'old1'});assert.deepEqual(await pending,{decision:'accept'})
})
test('late attach hydrates native turn history and completes an item without duplicating it',async t=>{
 const {host,rpc}=await setup(t,{status:'active',turns:[{id:'t1',status:'inProgress',items:[{id:'u1',type:'userMessage',content:[{type:'text',text:'question'}]},{id:'a1',type:'agentMessage',text:'partial'}]}]})
 const h=await host.resume({resumeSessionId:'old1'});assert.deepEqual(h.agent.messages.map(m=>m.content[0].text),['question','partial']);assert.ok(h.agent.active.items.has('a1'))
 await rpc.emit('item/completed',{threadId:'old1',turnId:'t1',item:{id:'a1',type:'agentMessage',text:'partial final'}});assert.deepEqual(h.agent.messages.map(m=>m.content[0].text),['question','partial final'])
 await rpc.emit('item/completed',{threadId:'old1',turnId:'t1',item:{id:'a1',type:'agentMessage',text:'partial final'}});assert.equal(h.agent.messages.length,2)
})

test('shared model and reasoning changes reject before vendor persists preferences',async t=>{
 const {ctx}=await setup(t);const {WechatBridge}=await import('../vendor/dsh-wechat/lib/bridge.js');let saves=0
 const bridge={ctx,store:{state:{},saveState:async()=>{saves++}}}
 await assert.rejects(()=>WechatBridge.prototype.setModel.call(bridge,'chat','codex/other'),/桌面/)
 await assert.rejects(()=>WechatBridge.prototype.setReasoning.call(bridge,'chat','high'),/桌面/)
 assert.deepEqual(bridge.store.state,{});assert.equal(saves,0)
 assert.deepEqual((await WechatBridge.prototype.listModels.call(bridge)).entries,[])
 assert.deepEqual((await WechatBridge.prototype.listReasoningEfforts.call(bridge,'chat')).entries,[])
})

test('shared settings summary does not advertise old stored model or reasoning choices',async t=>{
 const {ctx}=await setup(t);const {WechatBridge}=await import('../vendor/dsh-wechat/lib/bridge.js')
 const bridge=new WechatBridge({ctx,config:{},store:{state:{models:{chat:{provider:'old',model:'old-model'}},reasoning:{chat:'old-effort'}}},logger:{}})
 const summary=await bridge.describeSettings('chat');assert.match(summary,/桌面/);assert.doesNotMatch(summary,/old-model|old-effort|\/model 2/)
})

test('bridge re-acquires its cached shared handle after native thread closure',async t=>{
 const {host,rpc,ctx}=await setup(t);const {WechatBridge}=await import('../vendor/dsh-wechat/lib/bridge.js')
 const bridge=new WechatBridge({ctx,config:{},store:{state:{},sessionFor:()=> 'old1'},logger:{}})
 bridge.isArchived=()=>false
 const first=await bridge.ensureAgent('chat','owner');await rpc.emit('thread/closed',{threadId:'old1'});assert.equal(host.live.has('old1'),false)
 const reads=rpc.calls.filter(c=>c.method==='thread/read').length;const next=await bridge.ensureAgent('chat','owner')
 assert.notEqual(next.agent,first.agent);assert.equal(host.live.get('old1'),next.agent);assert.equal(rpc.calls.filter(c=>c.method==='thread/read').length,reads+1)
 next.agent.followup({role:'user',content:[{type:'text',text:'continue'}]});await tick();assert.equal(next.agent.active.nativeId,'local1')
})

const mcpApproval=(overrides={})=>({threadId:'old1',turnId:'mcp-turn',serverName:'codex_wechat_desktop',mode:'form',requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'wechat_send_file',tool_params:{path:'/project/report.pdf',caption:'complete'},tool_params_display:'TRUNCATED'},...overrides})
test('shared native MCP tool consent shows full actual arguments and accepts only once',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});let preview
 ctx.on('approval/request',request=>{preview=request.displayReason;return 'allowed-once'})
 assert.deepEqual(await rpc.ask('mcpServer/elicitation/request',mcpApproval()),{action:'accept',content:{}})
 assert.match(preview,/codex_wechat_desktop/);assert.match(preview,/wechat_send_file/);assert.match(preview,/report.pdf/);assert.match(preview,/complete/);assert.doesNotMatch(preview,/TRUNCATED/)
})
test('shared native MCP consent maps explicit refusal and cancellation without durable grants',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});let answer='rejected';ctx.on('approval/request',()=>answer)
 for(const [value,action] of [['rejected','decline'],['cancelled','cancel'],['allowed-session','cancel']]){answer=value;assert.deepEqual(await rpc.ask('mcpServer/elicitation/request',mcpApproval()),{action,content:null})}
})
test('shared generic elicitation remains desktop-only and incomplete or oversized tool previews cannot approve',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});let prompts=0;ctx.on('approval/request',()=>{prompts++;return 'allowed-once'})
 assert.equal(await rpc.ask('mcpServer/elicitation/request',mcpApproval({mode:'url'})),undefined)
 assert.equal(await rpc.ask('mcpServer/elicitation/request',mcpApproval({requestedSchema:{type:'object',properties:{name:{type:'string'}}}})),undefined)
 const missing=mcpApproval();delete missing._meta.tool_params;assert.equal(await rpc.ask('mcpServer/elicitation/request',missing),undefined)
 const huge=mcpApproval();huge._meta.tool_params={data:'x'.repeat(100000)};await assert.rejects(()=>rpc.ask('mcpServer/elicitation/request',huge),/预览/);assert.equal(prompts,0)
})
test('native MCP consent resolved in desktop aborts local prompt without secondary answer',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});let signal
 ctx.on('approval/request',request=>{signal=request.signal;return new Promise(resolve=>signal.addEventListener('abort',()=>resolve('cancelled'),{once:true}))})
 const pending=rpc.ask('mcpServer/elicitation/request',mcpApproval());await tick();assert.ok(signal);await rpc.emit('serverRequest/resolved',{requestId:'approval1'});assert.equal(await pending,undefined);assert.equal(signal.aborted,true)
})

test('tool cancellation stays local to the invocation and rejects calls already cancelled',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'tools-turn'}})
 const signals=[];ctx.get('tools').register({name:'probe',execute:async()=>{signals.push(host.toolSignals?.getStore());await tick();return host.toolSignals?.getStore()}})
 const first=new AbortController(),second=new AbortController()
 const [a,b]=await Promise.all([host.callTool('old1','probe',{}, {signal:first.signal}),host.callTool('old1','probe',{}, {signal:second.signal})])
 assert.equal(a,first.signal);assert.equal(b,second.signal);first.abort();assert.equal(host.live.get('old1').active.abort.signal.aborted,false)
 await assert.rejects(()=>host.callTool('old1','probe',{}, {signal:first.signal}),/abort|cancel/i);assert.equal(signals.length,2)
})

test('only shared bridge-verified child ownership forwards a fresh child approval',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'parent-turn'}})
 await rpc.emit('bridge/childVerified',{threadId:'old1',turnId:'parent-turn',childThreadId:'child1'})
 await rpc.emit('turn/started',{threadId:'child1',turn:{id:'child-turn'}})
 ctx.on('approval/request',r=>{assert.equal(r.agent.id,'old1');return 'allowed-once'})
 assert.deepEqual(await rpc.ask('item/commandExecution/requestApproval',{threadId:'child1',turnId:'child-turn',itemId:'cmd',command:'echo child',cwd:'/project'}),{decision:'accept'})
})
test('plain subAgentActivity and bridge proof in independent mode cannot establish a child owner',async t=>{
 const {host,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'parent-turn'}})
 await rpc.emit('item/completed',{threadId:'old1',turnId:'parent-turn',item:{id:'activity',type:'subAgentActivity',status:'completed',receiverThreadIds:['unverified']}})
 await rpc.emit('turn/started',{threadId:'unverified',turn:{id:'child-turn'}});assert.equal(host.children.resolve('unverified','child-turn'),null)
 host.shared=false;await rpc.emit('bridge/childVerified',{threadId:'old1',turnId:'parent-turn',childThreadId:'unverified'});assert.equal(host.children.resolve('unverified','child-turn'),null);host.shared=true
})

test('shared cancellation rejects while offline without queuing a stop for reconnect',async t=>{
 const {host,ctx,rpc}=await setup(t);const {agent}=await host.resume({resumeSessionId:'old1'});await rpc.emit('turn/started',{threadId:'old1',turn:{id:'still-desktop'}})
 host.suspendShared();const before=rpc.calls.length
 await assert.rejects(()=>agent.cancel(),/连接/);await assert.rejects(()=>ctx.get('hostApi').stop('old1'),/连接/)
 assert.equal(rpc.calls.length,before);assert.equal(agent.queue.length,0)
 host.available=true;await tick();assert.equal(rpc.calls.length,before)
})
