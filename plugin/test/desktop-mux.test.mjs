import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesktopMux} from '../host/desktop-mux.mjs';

function fixture(options={}) {
  const desktop=[], native=[], received=[];
  const mux=createDesktopMux({sendPrimary:m=>desktop.push(m),sendBackend:m=>native.push(m),...options});
  const peer=mux.connectAux(m=>received.push(m));
  const reply=(result={})=>mux.backend({id:native.at(-1).id,result});
  const ready=()=>{mux.primary({id:0,method:'initialize',params:{clientInfo:{name:'desktop'}}});reply({userAgent:'native'});mux.primary({method:'initialized'});peer.message({id:0,method:'initialize'});peer.message({method:'initialized'});};
  const subscribe=(id='a')=>{peer.message({id:100,method:'bridge/subscribe',params:{threadId:id}});reply({thread:{id}});};
  return {mux,peer,desktop,native,received,reply,ready,subscribe};
}
const approval=(id=9,threadId='a')=>({id,method:'item/commandExecution/requestApproval',params:{threadId,turnId:'turn',command:'full preview',availableDecisions:['accept','decline','cancel']}});

test('auxiliary chat creation accepts project identity without configuration overrides',()=>{
 const f=fixture();f.ready();
 const params={cwd:'C:/project',projectId:'project1'};f.peer.message({id:40,method:'thread/start',params});assert.deepEqual(f.native.at(-1).params,params);f.reply({thread:{id:'new'}});
 for(const params of [{cwd:'C:/project',projectId:''},{cwd:'C:/project',projectId:4},{cwd:'C:/project',config:{x:1}},{cwd:'C:/project',approvalPolicy:'never'},{cwd:'C:/project',developerInstructions:'override'},{projectId:'project1'},null]){
  const before=f.native.length;f.peer.message({id:41,method:'thread/start',params});assert.equal(f.native.length,before);assert.ok(f.received.at(-1).error);
 }
});

test('readiness requires both native success and primary initialized',()=>{
 const f=fixture();f.peer.message({id:1,method:'initialize'});assert.equal(f.received.at(-1).error.code,-32001);
 f.mux.primary({id:2,method:'initialize',params:{x:1}});assert.deepEqual(f.native.at(-1).params,{x:1});f.reply({ok:true});
 f.peer.message({id:3,method:'initialize'});assert.equal(f.received.at(-1).error.code,-32001);
 f.mux.primary({method:'initialized'});f.peer.message({id:4,method:'initialize'});assert.deepEqual(f.received.at(-1).result,{ok:true});
});
test('colliding IDs are namespaced and restore exact types without leaking',()=>{
 const f=fixture();f.ready();f.mux.primary({id:1,method:'anything'});const a=f.native.at(-1).id;
 f.peer.message({id:1,method:'model/list'});const b=f.native.at(-1).id;
 f.peer.message({id:'1',method:'thread/list'});const c=f.native.at(-1).id;assert.equal(new Set([a,b,c]).size,3);
 f.mux.backend({id:c,result:'c'});assert.deepEqual(f.received.at(-1),{id:'1',result:'c'});
 f.mux.backend({id:a,result:'a'});assert.deepEqual(f.desktop.at(-1),{id:1,result:'a'});
 f.mux.backend({id:b,result:'b'});assert.deepEqual(f.received.at(-1),{id:1,result:'b'});
});
test('only validated subscription receives scoped events and can start turns',()=>{
 const f=fixture();f.ready();f.peer.message({id:1,method:'bridge/subscribe',params:{threadId:'a'}});
 assert.equal(f.native.at(-1).method,'thread/read');f.mux.backend({id:f.native.at(-1).id,error:{code:1,message:'missing'}});
 let n=f.received.length;f.mux.backend({method:'turn/started',params:{threadId:'a'}});assert.equal(f.received.length,n);
 f.peer.message({id:2,method:'turn/start',params:{threadId:'a'}});assert.ok(f.received.at(-1).error);
 f.subscribe();n=f.received.length;
 for(const params of [{threadId:'b'},{},{thread:{id:'b'}}])f.mux.backend({method:'thread/started',params});
 assert.equal(f.received.length,n);f.mux.backend({method:'thread/started',params:{thread:{id:'a'}}});assert.equal(f.received.length,n+1);
 f.peer.message({id:3,method:'turn/start',params:{threadId:'a',input:[]}});assert.equal(f.native.at(-1).method,'turn/start');
 f.peer.message({id:4,method:'thread/resume',params:{threadId:'a',approvalPolicy:'never'}});assert.ok(f.received.at(-1).error);
 f.peer.message({id:5,method:'thread/resume',params:{threadId:'a',excludeTurns:true}});assert.equal(f.native.at(-1).method,'thread/resume');
});
test('complete approval is mirrored; invalid and duplicate answers cannot win',()=>{
 const f=fixture();f.ready();f.subscribe();const req=approval();f.mux.backend(req);assert.deepEqual(f.received.at(-1),req);assert.deepEqual(f.desktop.at(-1),req);
 const n=f.native.length;for(const result of [{decision:'acceptForSession'},{decision:{acceptWithExecpolicyAmendment:{}}},{decision:'accept',extra:true}])f.peer.message({id:9,result});
 assert.equal(f.native.length,n);f.peer.message({id:9,result:{decision:'accept'}});assert.deepEqual(f.native.at(-1),{id:9,result:{decision:'accept'}});
 f.mux.primary({id:9,result:{decision:'decline'}});f.peer.message({id:9,result:{decision:'cancel'}});assert.equal(f.native.length,n+1);
});
test('primary retains native decisions; numeric and string server IDs are distinct',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(approval(9));f.mux.backend(approval('9'));
 f.mux.primary({id:9,result:{decision:'acceptForSession'}});assert.equal(f.native.at(-1).result.decision,'acceptForSession');
 f.peer.message({id:'9',result:{decision:'decline'}});assert.equal(f.native.at(-1).id,'9');
});
test('question answers require normal object schema and exact question IDs',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend({id:8,method:'item/tool/requestUserInput',params:{threadId:'a',questions:[{id:'q'}]}});const n=f.native.length;
 for(const result of [{answers:[]},{answers:{other:{answers:['x']}}},{answers:{q:{answers:[1]}}}])f.peer.message({id:8,result});assert.equal(f.native.length,n);
 f.peer.message({id:8,result:{answers:{q:{answers:['x']}}}});assert.equal(f.native.length,n+1);
});
test('native resolution, turn completion and thread close retire approvals',()=>{
 for(const event of [{method:'serverRequest/resolved',params:{requestId:9}},{method:'turn/completed',params:{threadId:'a',turn:{id:'turn'}}},{method:'thread/closed',params:{threadId:'a'}}]){
 const f=fixture();f.ready();f.subscribe();f.mux.backend(approval());f.mux.backend(event);const n=f.native.length;
 f.peer.message({id:9,result:{decision:'accept'}});f.mux.primary({id:9,result:{decision:'accept'}});assert.equal(f.native.length,n);
 }
});
test('disconnect and failed auxiliary send never decline or stop native work',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(approval());const n=f.native.length;f.peer.disconnect();f.peer.message({id:9,result:{decision:'accept'}});assert.equal(f.native.length,n);
 f.mux.primary({id:9,result:{decision:'accept'}});assert.equal(f.native.length,n+1);
 const broken=f.mux.connectAux(()=>{throw Error('closed')});assert.doesNotThrow(()=>broken.message({id:1,method:'initialize'}));
});
test('limits reject excess input and pending requests without expiring primary work',()=>{
 let now=0;const f=fixture({maxPeers:1,maxPending:2,maxMessageBytes:2000,requestTimeoutMs:10,now:()=>now});f.ready();assert.throws(()=>f.mux.connectAux(()=>{}));
 f.mux.primary({id:1,method:'long'});const primaryId=f.native.at(-1).id;f.peer.message({id:2,method:'model/list'});const auxId=f.native.at(-1).id;
 f.peer.message({id:3,method:'model/list'});assert.ok(f.received.at(-1).error);now=11;f.mux.sweep();assert.ok(f.received.at(-1).error);
 f.mux.backend({id:primaryId,result:'still running'});assert.equal(f.desktop.at(-1).result,'still running');const n=f.received.length;f.mux.backend({id:auxId,result:'late'});assert.equal(f.received.length,n);
 f.peer.message({id:4,method:'model/list',params:{blob:'x'.repeat(3000)}});assert.ok(f.received.at(-1).error);
});
test('native resolution still reaches mirrored peers after first answer',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(approval());f.peer.message({id:9,result:{decision:'accept'}});
 const event={method:'serverRequest/resolved',params:{requestId:9}};f.mux.backend(event);assert.deepEqual(f.received.at(-1),event);
});
test('synchronous desktop answer cannot cause a stale auxiliary approval',()=>{
 const f=fixture({sendPrimary:m=>{if(m.method?.endsWith('requestApproval'))f.mux.primary({id:m.id,result:{decision:'accept'}});}});
 f.ready();f.subscribe();const n=f.received.length;f.mux.backend(approval());assert.equal(f.received.length,n);
});
test('duplicate client IDs and wrong-thread subscription results are rejected',()=>{
 const f=fixture();f.ready();f.peer.message({id:3,method:'model/list'});const id=f.native.at(-1).id;const n=f.native.length;
 f.peer.message({id:3,method:'thread/list'});assert.equal(f.native.length,n);assert.ok(f.received.at(-1).error);
 f.mux.backend({id,result:{models:[]}});assert.equal(f.received.at(-1).id,3);
 f.peer.message({id:4,method:'bridge/subscribe',params:{threadId:'a'}});f.reply({thread:{id:'b'}});assert.ok(f.received.at(-1).error);
 const count=f.received.length;f.mux.backend(approval(9,'a'));f.mux.backend({id:10,method:'unrecognized',params:{threadId:'a'}});assert.equal(f.received.length,count);
});
test('shared turn operations cannot override native thread configuration',()=>{
 const f=fixture();f.ready();f.subscribe();
 for(const [method,params] of [
  ['turn/start',{threadId:'a',input:[],approvalPolicy:'never'}],
  ['turn/start',{threadId:'a',input:[],cwd:'elsewhere'}],
  ['turn/start',{threadId:'a',input:[],model:'other'}],
  ['turn/start',{threadId:'a',input:[],config:{}}],
  ['turn/start',{threadId:'a',input:[],developerInstructions:'override'}],
  ['turn/steer',{threadId:'a',input:[],expectedTurnId:'turn',sandboxPolicy:{}}],
  ['turn/interrupt',{threadId:'a',turnId:'turn',extra:true}],
  ['turn/start',null],['turn/start',[]],['turn/steer','a'],
  ['thread/start',{cwd:'/new',model:'new-model',approvalPolicy:'on-request'}],
 ]){
  const n=f.native.length;f.peer.message({id:200,method,params});assert.equal(f.native.length,n,method);assert.ok(f.received.at(-1).error);
 }
 for(const [method,params] of [
  ['turn/start',{threadId:'a',input:[]}],
  ['turn/steer',{threadId:'a',input:[],expectedTurnId:'turn'}],
  ['turn/interrupt',{threadId:'a',turnId:'turn'}],
  ['thread/start',{cwd:'/new'}],
 ]){
  const n=f.native.length;f.peer.message({id:201,method,params});assert.equal(f.native.length,n+1,method);assert.deepEqual(f.native.at(-1).params,params);f.reply({});
 }
});
test('auxiliary quotas preserve capacity for primary requests',()=>{
 const f=fixture({maxPending:3,maxAuxPending:3,maxPeerPending:1});f.ready();
 f.peer.message({id:1,method:'model/list'});let n=f.native.length;
 f.peer.message({id:2,method:'model/list'});assert.equal(f.native.length,n);assert.ok(f.received.at(-1).error);
 const messages=[];const second=f.mux.connectAux(m=>messages.push(m));second.message({id:0,method:'initialize'});second.message({id:1,method:'model/list'});
 const thirdMessages=[];const third=f.mux.connectAux(m=>thirdMessages.push(m));third.message({id:0,method:'initialize'});n=f.native.length;
 third.message({id:1,method:'model/list'});assert.equal(f.native.length,n);assert.ok(thirdMessages.at(-1).error);
 f.mux.primary({id:1,method:'desktop/work'});assert.equal(f.native.length,n+1);assert.equal(f.native.at(-1).method,'desktop/work');
});
test('backend writes carry primary ownership metadata for transport isolation',()=>{
 const writes=[];const f=fixture({sendBackend:(m,meta)=>writes.push({m,meta})});
 f.mux.primary({id:1,method:'initialize'});assert.deepEqual(writes.at(-1).meta,{primary:true});f.mux.backend({id:writes.at(-1).m.id,result:{}});
 f.mux.primary({method:'initialized'});assert.deepEqual(writes.at(-1).meta,{primary:true});
 f.peer.message({id:1,method:'initialize'});f.peer.message({id:2,method:'bridge/subscribe',params:{threadId:'a'}});assert.deepEqual(writes.at(-1).meta,{primary:false});f.mux.backend({id:writes.at(-1).m.id,result:{thread:{id:'a'}}});
 f.mux.backend(approval());f.peer.message({id:9,result:{decision:'accept'}});assert.deepEqual(writes.at(-1).meta,{primary:false});
 f.mux.backend(approval(10));f.mux.primary({id:10,result:{decision:'acceptForSession'}});assert.deepEqual(writes.at(-1).meta,{primary:true});
});
test('rejected auxiliary backend write frees request and preserves desktop approval',()=>{
 let reject=false;const writes=[];const f=fixture({sendBackend:(m,meta)=>{if(reject&&meta?.primary===false)throw Error('aux queue full');writes.push(m);}});
 f.mux.primary({id:1,method:'initialize'});f.mux.backend({id:writes.at(-1).id,result:{}});f.mux.primary({method:'initialized'});f.peer.message({id:1,method:'initialize'});
 f.peer.message({id:2,method:'bridge/subscribe',params:{threadId:'a'}});f.mux.backend({id:writes.at(-1).id,result:{thread:{id:'a'}}});
 reject=true;assert.throws(()=>f.peer.message({id:3,method:'model/list'}),/aux queue full/);reject=false;
 f.peer.message({id:3,method:'model/list'});assert.equal(writes.at(-1).method,'model/list');
 f.mux.backend(approval());reject=true;assert.throws(()=>f.peer.message({id:9,result:{decision:'accept'}}),/aux queue full/);
 f.mux.primary({id:9,result:{decision:'decline'}});assert.deepEqual(writes.at(-1),{id:9,result:{decision:'decline'}});
});
const itemEvent=(id='file',threadId='a',turnId='turn')=>({method:'item/started',params:{threadId,turnId,item:{id,type:'fileChange',changes:[{path:'file.txt',diff:'complete diff'}]}}});
const fileApproval=(id=9,itemId='file')=>({id,method:'item/fileChange/requestApproval',params:{threadId:'a',turnId:'turn',itemId}});
const mcpApproval=(id=29)=>({id,method:'mcpServer/elicitation/request',params:{threadId:'a',turnId:'turn',serverName:'codex_wechat_desktop',mode:'form',_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'wechat_ask_user',tool_params:{question:'Choose?',options:['A','B']},persist:['session','always']},requestedSchema:{type:'object',properties:{}}}});
test('narrow MCP tool approvals mirror complete actual arguments and accept only once',()=>{
 const f=fixture();f.ready();f.subscribe();const request=mcpApproval();f.mux.backend(request);assert.deepEqual(f.received.at(-1),request);const n=f.native.length;
 for(const result of [{action:'accept',content:{},_meta:{persist:'session'}},{action:'accept',content:{persist:'always'}},{action:'acceptForSession',content:{}},{action:'decline',content:{}},{action:'cancel',content:null,persist:'always'}])f.peer.message({id:29,result});
 assert.equal(f.native.length,n);f.peer.message({id:29,result:{action:'accept',content:{}}});assert.deepEqual(f.native.at(-1),{id:29,result:{action:'accept',content:{}}});
 f.mux.primary({id:29,result:{action:'decline',content:null}});assert.equal(f.native.length,n+1);const resolved={method:'serverRequest/resolved',params:{requestId:29}};f.mux.backend(resolved);assert.deepEqual(f.received.at(-1),resolved);
 for(const action of ['decline','cancel']){f.mux.backend(mcpApproval(action));f.peer.message({id:action,result:{action,content:null}});assert.deepEqual(f.native.at(-1),{id:action,result:{action,content:null}});}
});
test('general elicitation, unknown schemas and incomplete tool metadata stay primary-only',()=>{
 const f=fixture();f.ready();f.subscribe();
 for(const mutate of [p=>p.mode='url',p=>p._meta.codex_approval_kind='permissions',p=>delete p._meta.tool_params,p=>p._meta.tool_params=[],p=>p._meta.tool_name='',p=>p.serverName='',p=>p.requestedSchema.properties={answer:{type:'string'}},p=>p.requestedSchema.required=['answer'],p=>p.requestedSchema={type:'object'}]){
  const request=mcpApproval();mutate(request.params);const n=f.received.length;f.mux.backend(request);assert.equal(f.received.length,n);assert.deepEqual(f.desktop.at(-1),request);f.mux.primary({id:29,result:{action:'cancel',content:null}});
 }
});
test('MCP approval supports late attachment, native resolution and desktop winner',()=>{
 const f=fixture();f.ready();const request=mcpApproval();f.mux.backend(request);f.subscribe();assert.deepEqual(f.received.at(-1),request);
 f.mux.primary({id:29,result:{action:'accept',content:{},_meta:{persist:'session'}}});const n=f.native.length;f.peer.message({id:29,result:{action:'accept',content:{}}});assert.equal(f.native.length,n);
 const resolved={method:'serverRequest/resolved',params:{requestId:29}};f.mux.backend(resolved);assert.deepEqual(f.received.at(-1),resolved);
});
test('MCP approvals follow child proof ordering and survive rejected auxiliary writes',()=>{
 const writes=[];let reject=false;const f=fixture({sendBackend:(m,meta)=>{if(reject&&!meta.primary)throw Error('full');writes.push(m);}});
 f.mux.primary({id:0,method:'initialize'});f.mux.backend({id:writes.at(-1).id,result:{}});f.mux.primary({method:'initialized'});f.peer.message({id:0,method:'initialize'});
 f.peer.message({id:1,method:'bridge/subscribe',params:{threadId:'a'}});f.mux.backend({id:writes.at(-1).id,result:{thread:{id:'a'}}});
 f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));const request=mcpApproval();request.params.threadId='child';request.params.turnId='ct';const n=f.received.length;f.mux.backend(request);assert.equal(f.received.length,n);
 f.mux.backend(spawn());assert.deepEqual(f.received.at(-1),request);reject=true;assert.throws(()=>f.peer.message({id:29,result:{action:'accept',content:{}}}),/full/);
 f.mux.primary({id:29,result:{action:'decline',content:null}});assert.deepEqual(writes.at(-1),{id:29,result:{action:'decline',content:null}});
});
const started=(threadId,turnId)=>({method:'turn/started',params:{threadId,turn:{id:turnId}}});
const spawn=(parent='a',turn='turn',child='child',id='spawn')=>({method:'item/completed',params:{threadId:parent,turnId:turn,item:{id,type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',senderThreadId:parent,receiverThreadIds:[child]}}});
const activity=(kind='started')=>({method:'item/completed',params:{threadId:'a',turnId:'turn',item:{id:'call_actual',type:'subAgentActivity',kind,agentThreadId:'child',agentPath:'/root/untrusted_name',startedAtMs:1,completedAtMs:1}}});
const childSource=()=>({thread:{id:'child',parentThreadId:'a',source:{subAgent:{thread_spawn:{parent_thread_id:'a',depth:1,agent_path:'/root/name'}}}}});
test('native subAgentActivity requires source read before child replay',()=>{
 for(const kind of ['started','interacted']){
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));const request={...approval(),params:{threadId:'child',turnId:'ct',command:'echo'}};f.mux.backend(request);
 f.mux.backend(activity(kind));const read=f.native.at(-1);assert.equal(read.method,'thread/read');assert.deepEqual(read.params,{threadId:'child',includeTurns:false});assert.equal(f.received.some(m=>m.id===9&&m.method),false);
 const desktop=f.desktop.length,n=f.received.length;f.mux.backend({id:read.id,result:childSource()});assert.equal(f.desktop.length,desktop);
 assert.deepEqual(f.received.slice(n),[{method:'bridge/childVerified',params:{threadId:'a',turnId:'turn',childThreadId:'child'}},started('child','ct'),request]);
 }
});
test('native source verification rejects wrong parents, errors and retired parent turns',()=>{
 for(const mode of ['source','parentField','id','error','retired','timeout']){
 let now=0;const f=fixture({now:()=>now,requestTimeoutMs:10});f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(activity());const id=f.native.at(-1).id,result=childSource();
 if(mode==='source')result.thread.source.subAgent.thread_spawn.parent_thread_id='other';if(mode==='parentField')result.thread.parentThreadId='other';if(mode==='id')result.thread.id='other';
 if(mode==='retired')f.mux.backend({method:'turn/completed',params:{threadId:'a',turn:{id:'turn'}}});if(mode==='timeout'){now=11;f.mux.sweep();}
 const n=f.received.length,d=f.desktop.length;f.mux.backend(mode==='error'?{id,error:{code:1,message:'missing'}}:{id,result});f.mux.backend(approval(9,'child'));assert.equal(f.received.length,n);assert.equal(f.desktop.length,d+1);
 }
});
test('verified native child proofs replay on late attach without duplicate internal reads',()=>{
 const f=fixture();f.ready();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(activity());const n=f.native.length;f.mux.backend(activity());assert.equal(f.native.length,n);f.reply(childSource());f.mux.backend(activity());assert.equal(f.native.length,n);
 f.subscribe();assert.ok(f.received.some(m=>m.method==='bridge/childVerified'));assert.equal(f.received.at(-1).method,'turn/started');
});
test('internal verification preserves primary capacity and drops prequeue failures safely',()=>{
 const f=fixture({maxPending:2});f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(activity());const verification=f.native.at(-1).id,n=f.native.length;
 const another=activity();another.params.item.agentThreadId='another';assert.doesNotThrow(()=>f.mux.backend(another));assert.equal(f.native.length,n);
 f.mux.primary({id:verification,method:'desktop/work'});assert.equal(f.native.length,n+1);assert.notEqual(f.native.at(-1).id,verification);
 f.reply({ok:true});assert.deepEqual(f.desktop.at(-1),{id:verification,result:{ok:true}});
 const writes=[];let reject=false;const g=fixture({sendBackend:(m,meta)=>{if(reject&&!meta.primary)throw Error('aux full');writes.push(m);}});
 g.mux.primary({id:0,method:'initialize'});g.mux.backend({id:writes.at(-1).id,result:{}});g.mux.primary({method:'initialized'});g.mux.backend(started('a','turn'));reject=true;
 assert.doesNotThrow(()=>g.mux.backend(activity()));assert.deepEqual(g.desktop.at(-1),activity());reject=false;g.mux.backend(activity());assert.equal(writes.at(-1).method,'thread/read');
});
test('explicit root cancellation interrupts source-proven waiting child before root',()=>{
 const f=fixture({maxPending:2});f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(activity());f.reply(childSource());
 f.mux.backend({...approval(),params:{threadId:'child',turnId:'ct',command:'waiting'}});
 f.peer.message({id:55,method:'bridge/cancelTurn',params:{threadId:'a',turnId:'turn'}});assert.equal(f.native.at(-1).method,'turn/interrupt');assert.deepEqual(f.native.at(-1).params,{threadId:'child',turnId:'ct'});const childRequest=f.native.at(-1).id;
 f.mux.primary({id:55,method:'desktop/work'});const primaryId=f.native.at(-1).id;f.mux.backend({id:primaryId,result:{}});
 f.mux.backend({id:childRequest,result:{}});assert.deepEqual(f.native.at(-1).params,{threadId:'a',turnId:'turn'});f.reply({});assert.deepEqual(f.received.at(-1),{id:55,result:{}});
});
test('cancellation denies foreign or stale root identities and reports child interruption failure',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(spawn());
 for(const params of [{threadId:'child',turnId:'ct'},{threadId:'other',turnId:'turn'},{threadId:'a',turnId:'old'},{threadId:'a',turnId:'turn',extra:true}]){
 const n=f.native.length;f.peer.message({id:55,method:'bridge/cancelTurn',params});assert.equal(f.native.length,n);assert.ok(f.received.at(-1).error);
 }
 f.peer.message({id:55,method:'bridge/cancelTurn',params:{threadId:'a',turnId:'turn'}});assert.deepEqual(f.native.at(-1).params,{threadId:'child',turnId:'ct'});const n=f.native.length;
 f.mux.backend({id:f.native.at(-1).id,error:{code:1,message:'cannot interrupt'}});assert.equal(f.native.length,n);assert.equal(f.received.at(-1).error.message,'cannot interrupt');
 f.mux.primary({id:1,method:'desktop/still-working'});assert.equal(f.native.at(-1).method,'desktop/still-working');
});
test('cancellation queue rejection is an auxiliary error and disconnect halts further stops',()=>{
 let reject=false;const f=fixture({sendBackend:(m,meta)=>{if(reject&&!meta.primary)throw Error('queue full');f.native.push(m);}});f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(spawn());
 reject=true;assert.doesNotThrow(()=>f.peer.message({id:55,method:'bridge/cancelTurn',params:{threadId:'a',turnId:'turn'}}));assert.match(f.received.at(-1).error.message,/queued/);
 f.mux.primary({id:55,method:'desktop/work'});assert.equal(f.native.at(-1).method,'desktop/work');f.reply({});
 reject=false;f.peer.message({id:55,method:'bridge/cancelTurn',params:{threadId:'a',turnId:'turn'}});const n=f.native.length,id=f.native.at(-1).id;f.peer.disconnect();f.mux.backend({id,result:{}});assert.equal(f.native.length,n);
});
test('root completing during explicit child stop never interrupts a replacement turn',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(spawn());f.peer.message({id:55,method:'bridge/cancelTurn',params:{threadId:'a',turnId:'turn'}});const id=f.native.at(-1).id,n=f.native.length;
 f.mux.backend({method:'turn/completed',params:{threadId:'a',turn:{id:'turn'}}});f.mux.backend(started('a','new-turn'));f.mux.backend({id,result:{}});assert.equal(f.native.length,n);assert.deepEqual(f.received.at(-1),{id:55,result:{}});
});
test('explicit cancellation retains authorized sibling turns when root finishes mid-stop',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(started('sibling','st'));const proof=spawn();proof.params.item.receiverThreadIds.push('sibling');f.mux.backend(proof);
 f.peer.message({id:55,method:'bridge/cancelTurn',params:{threadId:'a',turnId:'turn'}});const id=f.native.at(-1).id;f.mux.backend({method:'turn/completed',params:{threadId:'a',turn:{id:'turn'}}});f.mux.backend({id,result:{}});
 assert.deepEqual(f.native.at(-1).params,{threadId:'sibling',turnId:'st'});f.reply({});assert.deepEqual(f.received.at(-1),{id:55,result:{}});
});
test('cancellation snapshot never follows a replacement child turn',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(started('sibling','st'));const proof=spawn();proof.params.item.receiverThreadIds.push('sibling');f.mux.backend(proof);
 f.peer.message({id:55,method:'bridge/cancelTurn',params:{threadId:'a',turnId:'turn'}});const id=f.native.at(-1).id,n=f.native.length;
 f.mux.backend({method:'turn/completed',params:{threadId:'sibling',turn:{id:'st'}}});f.mux.backend(started('sibling','replacement'));f.mux.backend({method:'turn/completed',params:{threadId:'a',turn:{id:'turn'}}});f.mux.backend({id,result:{}});
 assert.equal(f.native.length,n);assert.deepEqual(f.received.at(-1),{id:55,result:{}});
});
test('proven child replay orders parent proof, child turn, preview and approval',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));const item=itemEvent('file','child','ct');f.mux.backend(item);
 const req={...fileApproval(),params:{threadId:'child',turnId:'ct',itemId:'file'}};f.mux.backend(req);const n=f.received.length;const proof=spawn();f.mux.backend(proof);
 assert.deepEqual(f.received.slice(n),[proof,started('child','ct'),item,req]);
 f.mux.backend(proof);assert.equal(f.received.filter(m=>m.id===9&&m.method).length,1);
 f.peer.message({id:9,result:{decision:'accept'}});assert.equal(f.native.at(-1).id,9);
 f.mux.backend({method:'serverRequest/resolved',params:{requestId:9}});assert.equal(f.received.at(-1).method,'serverRequest/resolved');
 const before=f.native.length;f.peer.message({id:11,method:'turn/start',params:{threadId:'child',input:[]}});assert.equal(f.native.length,before);assert.ok(f.received.at(-1).error);
});
test('nested and late attached descendants require active native proof chains',()=>{
 const f=fixture();f.ready();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(started('grand','gt'));f.mux.backend(spawn('child','ct','grand','nested'));f.mux.backend(spawn());
 const req={...approval(),params:{threadId:'grand',turnId:'gt',command:'echo'}};f.mux.backend(req);f.subscribe();
 const methods=f.received.filter(m=>m.method);assert.deepEqual(methods.map(m=>m.method),['turn/started','item/completed','turn/started','item/completed','turn/started','item/commandExecution/requestApproval']);
 f.mux.backend({method:'turn/completed',params:{threadId:'a',turn:{id:'turn'}}});const n=f.received.length;f.mux.backend({method:'item/agentMessage/delta',params:{threadId:'grand',turnId:'gt',delta:'secret'}});assert.equal(f.received.length,n);
 const writes=f.native.length;f.peer.message({id:9,result:{decision:'accept'}});assert.equal(f.native.length,writes);
});
test('a child turn observed after its proof releases only its matching pending request',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));
 const req={...approval(),params:{threadId:'child',turnId:'ct',command:'echo'}};f.mux.backend(req);f.mux.backend(spawn());
 assert.equal(f.received.some(m=>m.id===9&&m.method),false);f.mux.backend(started('child','ct'));assert.deepEqual(f.received.at(-1),req);
});
test('selecting an existing derived chat removes it and nested children from other peers',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(started('grand','gt'));f.mux.backend(spawn());f.mux.backend(spawn('child','ct','grand','nested'));
 const other=[];const peer=f.mux.connectAux(m=>other.push(m));peer.message({id:0,method:'initialize'});peer.message({id:1,method:'bridge/subscribe',params:{threadId:'child'}});f.reply({thread:{id:'child'}});
 const n=f.received.length;const req={...approval(),params:{threadId:'grand',turnId:'gt',command:'echo'}};f.mux.backend(req);assert.equal(f.received.length,n);assert.deepEqual(other.at(-1),req);
});
test('spoofed, unrelated and retired proofs never authorize child delivery',()=>{
 const f=fixture();f.ready();f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));
 const invalid=[spawn('other','ot'),spawn('a','old'),spawn()];invalid[2].params.item.tool='sendInput';const sender=spawn();sender.params.item.senderThreadId='other';invalid.push(sender);
 for(const p of invalid)f.mux.backend(p);const n=f.received.length;f.mux.backend(approval(9,'child'));assert.equal(f.received.length,n);
 f.mux.backend({method:'turn/completed',params:{threadId:'a',turn:{id:'turn'}}});f.mux.backend(started('a','turn'));f.mux.backend(spawn());const count=f.received.length;f.mux.backend(approval(10,'child'));assert.equal(f.received.length,count);
});
test('explicit child roots cannot be stolen and child ledger overflow fails closed',()=>{
 const f=fixture();f.ready();f.subscribe();const other=[];const peer=f.mux.connectAux(m=>other.push(m));peer.message({id:0,method:'initialize'});peer.message({id:1,method:'bridge/subscribe',params:{threadId:'child'}});f.reply({thread:{id:'child'}});
 f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(spawn());const n=f.received.length;f.mux.backend(approval(9,'child'));assert.equal(f.received.length,n);assert.equal(other.at(-1).id,9);
 for(const options of [{maxChildRecords:1},{maxChildMetadataBytes:1}]){
 const limited=fixture(options);limited.ready();limited.subscribe();limited.mux.backend(started('a','turn'));limited.mux.backend(started('child','ct'));assert.doesNotThrow(()=>limited.mux.backend(spawn()));const count=limited.received.length;limited.mux.backend(approval(9,'child'));assert.equal(limited.received.length,count);assert.equal(limited.desktop.at(-1).id,9);
 }
});
test('ordinary completed history cannot consume active descendant capacity',()=>{
 for(const options of [{},{maxChildRecords:8,maxChildMetadataBytes:3000}]){
  const f=fixture(options);f.ready();
  const history=(offset)=>{for(let i=offset;i<offset+350;i++){
   f.mux.backend(started('unselected',`ordinary-${i}`));f.mux.backend(spawn('unselected',`ordinary-${i}`,`unused-${i}`,`proof-${i}`));
   f.mux.backend({method:'turn/completed',params:{threadId:'unselected',turn:{id:`ordinary-${i}`}}});
  }};
  history(0);f.subscribe();f.mux.backend(started('a','turn'));f.mux.backend(started('child','ct'));f.mux.backend(spawn());
  history(350);const request={...approval(),params:{threadId:'child',turnId:'ct',command:'echo'}};f.mux.backend(request);assert.deepEqual(f.received.at(-1),request);
  const n=f.received.length;f.mux.backend(started('unselected','ordinary-699'));f.mux.backend(spawn('unselected','ordinary-699','secret','stale'));f.mux.backend(approval(10,'secret'));assert.equal(f.received.length,n);
 }
});
test('late subscription replays full preview before pending request and receives resolution',()=>{
 const f=fixture();f.ready();const item=itemEvent(),request=fileApproval();f.mux.backend(item);f.mux.backend(request);const n=f.received.length;f.subscribe();
 assert.deepEqual(f.received.slice(n),[{id:100,result:{threadId:'a'}},item,request]);
 const resolved={method:'serverRequest/resolved',params:{requestId:9}};f.mux.backend(resolved);assert.deepEqual(f.received.at(-1),resolved);
});
test('late subscription replays pending questions but never answered or unrelated requests',()=>{
 const f=fixture();f.ready();const q={id:8,method:'item/tool/requestUserInput',params:{threadId:'a',turnId:'turn',questions:[{id:'q'}]}};
 f.mux.backend(q);f.mux.backend(approval(9,'b'));f.mux.backend(approval(10));
 f.peer.message({id:100,method:'bridge/subscribe',params:{threadId:'a'}});const validationId=f.native.at(-1).id;f.mux.primary({id:10,result:{decision:'accept'}});const n=f.received.length;f.mux.backend({id:validationId,result:{thread:{id:'a'}}});
 assert.deepEqual(f.received.slice(n),[{id:100,result:{threadId:'a'}},q]);
 f.peer.message({id:8,result:{answers:{q:{answers:['value']}}}});assert.equal(f.native.at(-1).id,8);
});
test('preview cache count and bytes are bounded and completed scopes are retired',()=>{
 for(const options of [{maxCachedItems:1},{maxCachedItemBytes:Buffer.byteLength(JSON.stringify(itemEvent()))+1}]){
  const f=fixture(options);f.ready();f.mux.backend(itemEvent());f.mux.backend(itemEvent('next'));f.mux.backend(fileApproval());f.mux.backend(fileApproval(10,'next'));
  const n=f.received.length;f.subscribe();const messages=f.received.slice(n);assert.equal(messages.filter(m=>m.method==='item/started').length,1);assert.equal(messages.find(m=>m.method==='item/started').params.item.id,'next');
 }
 for(const ending of [{method:'turn/completed',params:{threadId:'a',turn:{id:'turn'}}},{method:'thread/closed',params:{threadId:'a'}}]){
  const f=fixture();f.ready();f.mux.backend(itemEvent());f.mux.backend(ending);f.mux.backend(fileApproval());const n=f.received.length;f.subscribe();assert.equal(f.received.slice(n).some(m=>m.method==='item/started'),false);
 }
 const f=fixture({maxCachedItemBytes:1});f.ready();f.mux.backend(itemEvent());f.mux.backend(fileApproval());const n=f.received.length;f.subscribe();assert.equal(f.received.slice(n).some(m=>m.method==='item/started'),false);
});

test('shared settings are observed, scoped, filtered and mutable only while idle',()=>{
 const f=fixture();f.ready();f.subscribe();
 f.peer.message({id:201,method:'bridge/getSettings',params:{threadId:'a'}});assert.deepEqual(f.received.at(-1).result,{threadSettings:null});
 f.mux.primary({id:202,method:'thread/resume',params:{threadId:'a'}});f.reply({thread:{id:'a'},model:'gpt-test',reasoningEffort:'high',approvalPolicy:'on-request',sandbox:{type:'readOnly'},secret:'hidden'});
 f.peer.message({id:203,method:'bridge/getSettings',params:{threadId:'a'}});assert.equal(f.received.at(-1).result.threadSettings.model,'gpt-test');assert.equal(f.received.at(-1).result.threadSettings.effort,'high');assert.equal(f.received.at(-1).result.threadSettings.secret,undefined);
 const params={threadId:'a',effort:'low'};f.peer.message({id:204,method:'thread/settings/update',params});assert.deepEqual(f.native.at(-1).params,params);f.reply({});
 const event={method:'thread/settings/updated',params:{threadId:'a',threadSettings:{model:'gpt-test',effort:'low'}}};f.mux.backend(event);assert.deepEqual(f.desktop.at(-1),event);assert.deepEqual(f.received.at(-1),event);
 for(const bad of [{threadId:'b',effort:'low'},{threadId:'a',effort:'bogus'},{threadId:'a',model:'x'.repeat(257)},{threadId:'a',cwd:'/evil'},{threadId:'a',approvalPolicy:'never'},{threadId:'a',sandboxPolicy:{type:'workspaceWrite',networkAccess:true},approvalPolicy:'on-request'},{threadId:'a'}]){const n=f.native.length;f.peer.message({id:205,method:'thread/settings/update',params:bad});assert.equal(f.native.length,n);assert.ok(f.received.at(-1).error)}
 f.mux.backend({method:'turn/started',params:{threadId:'a',turn:{id:'busy'}}});const n=f.native.length;f.peer.message({id:206,method:'thread/settings/update',params});assert.equal(f.native.length,n);assert.ok(f.received.at(-1).error);
});

test('settings refuse an already active root at subscription and allow only exact permission pairs',()=>{
 const f=fixture();f.ready();f.peer.message({id:1,method:'bridge/subscribe',params:{threadId:'a'}});f.reply({thread:{id:'a',status:{type:'active'}}});
 const update=()=>f.peer.message({id:2,method:'thread/settings/update',params:{threadId:'a',sandboxPolicy:{type:'readOnly'},approvalPolicy:'on-request'}});
 let n=f.native.length;update();assert.equal(f.native.length,n);assert.ok(f.received.at(-1).error);
 f.mux.backend({method:'thread/status/changed',params:{threadId:'a',status:{type:'idle'}}});update();assert.equal(f.native.at(-1).method,'thread/settings/update');f.reply({});
 for(const sandboxPolicy of [{type:'workspaceWrite',networkAccess:false},{type:'dangerFullAccess'}]){f.peer.message({id:3,method:'thread/settings/update',params:{threadId:'a',sandboxPolicy,approvalPolicy:sandboxPolicy.type==='dangerFullAccess'?'never':'on-request'}});assert.equal(f.native.at(-1).params.sandboxPolicy.type,sandboxPolicy.type);f.reply({})}
});

test('settings cache is bounded, read-only, and never learns unacknowledged requests',()=>{
 const f=fixture({maxSubscriptions:1});f.ready();
 for(const id of ['a','b']){f.mux.primary({id,method:'thread/start',params:{}});f.reply({thread:{id},model:id,reasoningEffort:'medium'})}
 f.subscribe('a');const n=f.native.length;f.peer.message({id:11,method:'bridge/getSettings',params:{threadId:'a'}});assert.equal(f.received.at(-1).result.threadSettings,null);assert.equal(f.native.length,n);
 f.peer.message({id:12,method:'bridge/getSettings',params:{threadId:'b'}});assert.ok(f.received.at(-1).error);
 f.peer.message({id:13,method:'thread/settings/update',params:{threadId:'a',effort:'low'}});f.mux.backend({id:f.native.at(-1).id,error:{code:-32601,message:'unsupported'}});f.peer.message({id:14,method:'bridge/getSettings',params:{threadId:'a'}});assert.equal(f.received.at(-1).result.threadSettings,null);
 const before=f.native.length;f.peer.message({id:15,method:'thread/settings/update',params:{threadId:'a',model:'x',sandboxPolicy:{type:'dangerFullAccess'},approvalPolicy:'never'}});assert.equal(f.native.length,before);
});

test('advertised extended reasoning levels can cross the settings boundary',()=>{
 const f=fixture();f.ready();f.subscribe();for(const effort of ['max','ultra']){f.peer.message({id:44,method:'thread/settings/update',params:{threadId:'a',effort}});assert.equal(f.native.at(-1).params.effort,effort);f.reply({})}
});

test('primary post-handshake success attests readiness when desktop omits initialized',()=>{
 const f=fixture();f.mux.primary({id:1,method:'initialize'});f.reply({userAgent:'native'});
 f.peer.message({id:2,method:'initialize'});assert.equal(f.received.at(-1).error.code,-32001);
 f.mux.primary({id:3,method:'thread/list',params:{}});const failed=f.native.at(-1).id;
 f.mux.backend({id:failed,error:{code:-32001,message:'not initialized'}});f.peer.message({id:4,method:'initialize'});assert.equal(f.received.at(-1).error.code,-32001);
 f.mux.primary({id:5,method:'thread/list',params:{}});f.reply({data:[]});
 f.peer.message({id:6,method:'initialize'});assert.deepEqual(f.received.at(-1).result,{userAgent:'native'});
 assert.equal(f.native.some(m=>m.method==='initialized'),false,'does not invent desktop notifications');
});

test('pre-handshake, failed-handshake and unmatched responses cannot attest readiness',()=>{
 const f=fixture();f.mux.primary({id:1,method:'thread/list'});const early=f.native.at(-1).id;
 f.mux.primary({id:2,method:'initialize'});f.mux.backend({id:f.native.at(-1).id,error:{code:1,message:'bad handshake'}});
 f.mux.primary({id:3,method:'thread/list'});f.reply({data:[]});f.peer.message({id:4,method:'initialize'});assert.ok(f.received.at(-1).error);
 f.mux.primary({id:5,method:'initialize'});f.reply({userAgent:'native'});
 f.mux.backend({id:early,result:{data:[]}});f.mux.backend({id:'unmatched',result:{}});
 f.peer.message({id:6,method:'initialize'});assert.ok(f.received.at(-1).error);
 f.mux.primary({id:7,method:'thread/list'});f.mux.backend({id:f.native.at(-1).id});f.peer.message({id:8,method:'initialize'});assert.ok(f.received.at(-1).error);
});

test('canonical built-in permission profiles preserve provenance and reject arbitrary policy routing',()=>{
 const f=fixture();f.ready();f.subscribe();
 for(const permissions of [':read-only',':workspace',':danger-full-access']){const params={threadId:'a',permissions,approvalPolicy:permissions===':danger-full-access'?'never':'on-request',approvalsReviewer:'user'};f.peer.message({id:71,method:'thread/settings/update',params});assert.deepEqual(f.native.at(-1).params,params);f.reply({})}
 for(const bad of [{permissions:'custom',approvalPolicy:'on-request',approvalsReviewer:'user'},{permissions:':workspace',approvalPolicy:'never',approvalsReviewer:'user'},{permissions:':workspace',approvalPolicy:'on-request',approvalsReviewer:'auto_review'},{permissions:':read-only',approvalPolicy:'on-request'},{permissions:':read-only',approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'readOnly'}},{permissions:':read-only',approvalPolicy:'on-request',approvalsReviewer:'user',effort:'low'},{approvalsReviewer:'user',effort:'low'}]){const n=f.native.length;f.peer.message({id:72,method:'thread/settings/update',params:{threadId:'a',...bad}});assert.equal(f.native.length,n);assert.ok(f.received.at(-1).error)}
 f.mux.backend({method:'thread/settings/updated',params:{threadId:'a',threadSettings:{activePermissionProfile:{id:':read-only',extends:null,secret:'hidden'},approvalsReviewer:'user'}}});f.peer.message({id:73,method:'bridge/getSettings',params:{threadId:'a'}});assert.deepEqual(f.received.at(-1).result.threadSettings,{activePermissionProfile:{id:':read-only',extends:null},approvalsReviewer:'user'});
});
