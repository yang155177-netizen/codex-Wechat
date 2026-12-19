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
 async request(method,params){calls.push({method,params});if(method==='config/read')throw Error('Forbidden shared config read');if(method==='model/list')return {data:[]};if(method==='thread/read')return {thread:{id:params.threadId,cwd:'/project',status:{type:status},turns}};if(method==='thread/resume')return {thread:{id:params.threadId,cwd:'/project',status:{type:'idle'}}};if(method==='thread/start')return {thread:{id:'new1',cwd:'/project'}};if(method==='turn/start')return {turn:{id:'local1'}};return {}}}
 const catalog={listWorkspaces:()=>[{path:'/project'}],threads:()=>[{id:'old1',cwd:'/project',title:'Existing',createdAt:1}],readMessages:()=>[]}
 const host=new CodexHost(ctx,{rpc,catalog,stateDir:dir,web:{origin:'http://localhost',token:'secret'},defaultModel:'override'})
 t.after(async()=>{await host.close();await rm(dir,{recursive:true,force:true})});await host.start();return {host,ctx,rpc}
}
const tick=()=>new Promise(r=>setImmediate(r))

test('plugin replacement freezes native state, keeps handles and delivers observations to new listeners',async t=>{
 const {host,ctx,rpc}=await setup(t),handle=await host.resume({resumeSessionId:'old1'}),seen=[];
 const end=host.beginPluginReload();await handle.dispose();assert.equal(host.live.get('old1'),handle.agent);
 await rpc.emit('turn/started',{threadId:'old1',turn:{id:'during-swap'}});
 await rpc.emit('item/completed',{threadId:'old1',turnId:'during-swap',item:{id:'msg',type:'agentMessage',text:'preserved'}});
 assert.equal(handle.agent.active,null);assert.equal(handle.agent.messages.length,0);
 ctx.on('session/event',(_session,event)=>seen.push(event.type));
 assert.throws(()=>ctx.get('hostApi').registerProject({path:'/project'}),/配置/);
 await assert.rejects(host.sendFromWeb({sessionId:'old1',text:'blocked'}),/配置/);
 await rpc.emit('thread/settings/updated',{threadId:'old1',threadSettings:{approvalPolicy:'never'}});
 assert.equal(host.sharedChoices.get('old1').approvalPolicy,'never');
 await end();assert.equal(handle.agent.active.nativeId,'during-swap');assert.deepEqual(seen,['turn/start','assistant/message']);
 assert.equal(ctx.get('hostApi').settings().sharedDesktop,true);
 ctx.set('configReload',{status:{phase:'idle'}});assert.deepEqual(ctx.get('hostApi').settings().configuration,{phase:'idle'});
 assert.throws(()=>host.beginPluginReload(),/busy/);
});

test('resolved native requests waiting on replacement never reach a new approval handler',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});
 const end=host.beginPluginReload();let asked=0;ctx.on('user-questions/request',()=>{asked++;return {answers:[]}});
 const pending=rpc.ask('item/tool/requestUserInput',{threadId:'old1',turnId:'during-swap',questions:[]},'waiting');
 await rpc.emit('serverRequest/resolved',{requestId:'waiting'});await end();await pending;
 assert.equal(asked,0);assert.equal(host.live.get('old1').active,null);
});

test('busy detection covers provisioning, resumes, project registration and settings',async t=>{
 const {host}=await setup(t);const {agent}=await host.resume({resumeSessionId:'old1'});
 for(const map of [host.provisioning,host.resuming,host.pendingRequests]){map.set('pending',{});assert.equal(host.isPluginBusy(),true);map.clear()}
 host.desktopProjects={pending:new Map([['pending',{}]])};assert.equal(host.isPluginBusy(),true);host.desktopProjects.pending.clear();
 agent.settingsUpdate={cancel(){}};assert.equal(host.isPluginBusy(),true);delete agent.settingsUpdate;
 assert.equal(host.isPluginBusy(),false);
});

test('shared workspace entry points await desktop registration, never write a private substitute',async t=>{
 const {host,ctx}=await setup(t);const calls=[];const project={path:'/project',title:'Desktop',nativeProjectId:'project1'};
 host.catalog.registerWorkspace=()=>{throw Error('Local substitute forbidden')};
 host.desktopProjects={async registerWorkspace(...args){calls.push(args);return project}};
 assert.equal(await ctx.get('workspaceRegistry').create('/project','Desktop'),project);
 assert.equal(await ctx.get('hostApi').registerProject({path:'/project',title:'Desktop'}),project);
 assert.deepEqual(calls,[['/project','Desktop'],['/project','Desktop']]);
});

test('shared new chat carries the unique native project identity',async t=>{
 const {host,rpc}=await setup(t);host.catalog.findNativeProject=()=>({nativeProjectId:'project1'});
 await host.create({sessionId:'project-chat',meta:{cwd:'/project'}});
 assert.deepEqual(rpc.calls.find(x=>x.method==='thread/start').params,{cwd:'/project',projectId:'project1'});
});

test('shared new chat registers a local-only project before starting and refuses ambiguity',async t=>{
 const {host,rpc}=await setup(t);let registered=false;
 host.catalog.findNativeProject=()=>registered?{nativeProjectId:'project2'}:null;
 host.desktopProjects={async registerWorkspace(p){assert.equal(p,'/project');assert.equal(rpc.calls.some(x=>x.method==='thread/start'),false);registered=true}};
 await host.create({sessionId:'registered-chat',meta:{cwd:'/project'}});
 assert.equal(rpc.calls.find(x=>x.method==='thread/start').params.projectId,'project2');
 host.catalog.findNativeProject=()=>{throw Error('Ambiguous project')};
 const before=rpc.calls.length;await assert.rejects(()=>host.create({sessionId:'ambiguous-chat',meta:{cwd:'/project'}}),/Ambiguous/);
 assert.equal(rpc.calls.length,before);assert.equal(host.provisioning.has('ambiguous-chat'),false);
});

test('shared registration failure creates no chat and releases its provisioning slot',async t=>{
 const {host,rpc}=await setup(t);host.catalog.findNativeProject=()=>null;
 host.desktopProjects={async registerWorkspace(){throw Error('Desktop consent pending')}};
 await assert.rejects(()=>host.create({sessionId:'pending-project',meta:{cwd:'/project'}}),/consent pending/);
 assert.equal(rpc.calls.some(x=>x.method==='thread/start'),false);assert.equal(host.provisioning.has('pending-project'),false);assert.equal(host.saved['pending-project'],undefined);
});

test('project registration cannot hand a new chat to a reconnected desktop',async t=>{
 const {host,rpc}=await setup(t);rpc.generation=1;let registered=false;
 host.catalog.findNativeProject=()=>registered?{nativeProjectId:'project1'}:null;
 host.desktopProjects={async registerWorkspace(){registered=true;queueMicrotask(()=>{rpc.generation=2;host.connectionEpoch++})}};
 await assert.rejects(()=>host.create({sessionId:'reconnected-project',meta:{cwd:'/project'}}),/连接/);
 assert.equal(rpc.calls.some(x=>x.method==='thread/start'),false);assert.equal(host.provisioning.size,0);
});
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
 assert.equal(rpc.calls.some(c=>c.method==='thread/settings/update'),false)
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
 const {host,ctx}=await setup(t);const h=await host.resume({resumeSessionId:'old1'});assert.match(ctx.get('permissionPresets').current(h.agent.session),/未知/);assert.deepEqual(ctx.get('permissionPresets').names,['read-only','workspace-write','danger-full-access']);assert.equal(ctx.get('hostApi').settings().defaultPermission,'由桌面端管理')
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
 assert.equal((await WechatBridge.prototype.listModels.call(bridge)).entries[0].label,'codex')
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

test('shared settings service reads observed values, acknowledges mutations and rejects busy/offline',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});const service=ctx.get('sharedSettings');assert.ok(service);
 let settings={model:'native-model',effort:'high',sandboxPolicy:{type:'readOnly'},approvalPolicy:'on-request'};
 const original=rpc.request.bind(rpc);rpc.request=async(method,params)=>{if(method==='bridge/getSettings')return {threadSettings:settings};if(method==='thread/settings/update'){settings={...settings,...params};await rpc.emit('thread/settings/updated',{threadId:params.threadId,threadSettings:settings});return {}}return original(method,params)};
 assert.equal((await service.read('old1')).model,'native-model');await service.update('old1',{effort:'low'});assert.equal(service.current('old1').effort,'low');assert.deepEqual(host.saved.old1.options,{});
 await rpc.emit('turn/started',{threadId:'old1',turn:{id:'busy'}});await assert.rejects(()=>service.update('old1',{effort:'high'}),/回合/);
 host.available=false;await assert.rejects(()=>service.update('old1',{effort:'high'}),/连接/);
});

test('vendor shared choices apply bound chat only without saving independent defaults',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});const {WechatBridge}=await import('../vendor/dsh-wechat/lib/bridge.js');const calls=[];
 ctx.set('sharedSettings',{update:async(id,patch)=>calls.push({id,patch}),current:()=>({model:'native',effort:'low'})});
 const bridge=new WechatBridge({ctx,config:{},store:{state:{},sessionFor:()=> 'old1',saveState:async()=>{throw Error('Must not save')}},logger:{}});
 assert.equal(await bridge.setModel('chat','codex/native'),'codex/native');assert.equal(await bridge.setReasoning('chat','low'),'low');assert.deepEqual(calls,[{id:'old1',patch:{model:'native'}},{id:'old1',patch:{effort:'low'}}]);
});

test('native settings notifications synchronize values and close invalidates cached choices',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});const shared=ctx.get('sharedSettings');
 await rpc.emit('thread/settings/updated',{threadId:'old1',threadSettings:{model:'desktop-change',effort:'high'}});assert.equal(shared.current('old1').model,'desktop-change');
 await rpc.emit('thread/closed',{threadId:'old1'});assert.equal(shared.current('old1'),null);
});

test('stale settings snapshot cannot overwrite a later native notification',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});const shared=ctx.get('sharedSettings');let resolve;
 const request=rpc.request.bind(rpc);rpc.request=(method,params)=>method==='bridge/getSettings'?new Promise(r=>{resolve=r}):request(method,params);
 const pending=shared.read('old1');await rpc.emit('thread/settings/updated',{threadId:'old1',threadSettings:{model:'newer'}});resolve({threadSettings:{model:'stale'}});
 assert.equal((await pending).model,'newer');assert.equal(shared.current('old1').model,'newer');
});

test('stale settings reads and failures cannot repopulate or clear a new connection cache',async t=>{
 for(const failure of [false,true]){
  const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});const shared=ctx.get('sharedSettings');let resolve,reject;
  const request=rpc.request.bind(rpc);rpc.request=(method,params)=>method==='bridge/getSettings'?new Promise((a,b)=>{resolve=a;reject=b}):request(method,params);
  const pending=host.readSharedSettingsAfterSubscribe('old1');host.suspendShared();host.available=true;
  await rpc.emit('thread/settings/updated',{threadId:'old1',threadSettings:{model:'reconnected'}});
  if(failure)reject(Error('old transport failed'));else resolve({threadSettings:{model:'obsolete'}});
  await pending;assert.equal(shared.current('old1').model,'reconnected');
 }
});

test('older concurrent settings read cannot replace the newer snapshot',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});const shared=ctx.get('sharedSettings'),resolvers=[];
 rpc.request=()=>new Promise(resolve=>resolvers.push(resolve));const first=shared.read('old1'),second=shared.read('old1');
 resolvers[1]({threadSettings:{model:'second'}});await second;resolvers[0]({threadSettings:{model:'first'}});
 assert.equal((await first).model,'second');assert.equal(shared.current('old1').model,'second');
});

test('settings update waits past native acknowledgement and stale cache until matching native notification',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});const service=ctx.get('sharedSettings');
 await rpc.emit('thread/settings/updated',{threadId:'old1',threadSettings:{sandboxPolicy:{type:'dangerFullAccess'},approvalPolicy:'never'}});
 const original=rpc.request.bind(rpc);rpc.request=async(method,params)=>method==='bridge/getSettings'?{threadSettings:service.current('old1')}:original(method,params);
 let settled=false;const pending=service.update('old1',{sandboxPolicy:{type:'readOnly'},approvalPolicy:'on-request'}).then(value=>{settled=true;return value});await tick();assert.equal(settled,false);
 await rpc.emit('thread/settings/updated',{threadId:'old1',threadSettings:{sandboxPolicy:{type:'readOnly',networkAccess:false},approvalPolicy:'on-request'}});
 assert.equal((await pending).sandboxPolicy.type,'readOnly');assert.equal(ctx.get('permissionPresets').current({id:'old1'}),'read-only');
});

test('settings update abandons notification wait when connection changes',async t=>{
 const {host,ctx}=await setup(t);await host.resume({resumeSessionId:'old1'});const pending=ctx.get('sharedSettings').update('old1',{effort:'low'});await tick();host.suspendShared();
 await assert.rejects(()=>pending,/连接|确认/);
});

test('missing matching settings notification times out without claiming success or replaying',async t=>{
 const {host,ctx,rpc}=await setup(t);await host.resume({resumeSessionId:'old1'});const service=ctx.get('sharedSettings');
 const pending=service.update('old1',{effort:'low'});const rejected=assert.rejects(()=>pending,/尚未确认生效/);await tick();
 await assert.rejects(()=>service.update('old1',{effort:'high'}),/设置修改/);
 await rpc.emit('thread/settings/updated',{threadId:'old1',threadSettings:{effort:'high'}});await rejected;
 assert.equal(service.current('old1').effort,'high');assert.equal(rpc.calls.filter(c=>c.method==='thread/settings/update').length,1);assert.equal(host.live.get('old1').settingsUpdate,undefined);
});

test('shared permission presets request canonical profiles and await matching provenance',async t=>{
 const {host,ctx,rpc}=await setup(t);const handle=await host.resume({resumeSessionId:'old1'});let sent;const original=rpc.request.bind(rpc);
 rpc.request=async(method,params)=>{if(method==='thread/settings/update'){sent=params;return {}}return original(method,params)};
 const pending=ctx.get('permissionPresets').set(handle.agent.session,'workspace-write');await tick();assert.deepEqual(sent,{threadId:'old1',permissions:':workspace',approvalPolicy:'on-request',approvalsReviewer:'user'});
 await rpc.emit('thread/settings/updated',{threadId:'old1',threadSettings:{activePermissionProfile:{id:':workspace',extends:null},sandboxPolicy:{type:'workspaceWrite',networkAccess:false,writableRoots:[]},approvalPolicy:'on-request',approvalsReviewer:'user'}});await pending;
 assert.equal(ctx.get('permissionPresets').current(handle.agent.session),'workspace-write');
});
