import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { registerMcp } from '../host/mcp.mjs'
import { PluginTransition } from '../host/plugin-transition.mjs'

async function fixture(t) {
  let route
  const calls=[]
  const host={live:new Map([['session-a',{active:{id:'turn'}}],['session-b',{active:null}]]),
    provisioning:new Map([['session-pending','C:/project']]),
    tools:new Map([['wechat_send_text',{name:'wechat_send_text',description:'Send text',parameters:{type:'object',properties:{text:{type:'string'}},required:['text']}}]]),
    callTool:async(alias,name,args)=>{calls.push({alias,name,args});if(args.fail)throw Error('private-token');return 'sent'}}
  const services=new Map([
    ['connection',{requestRejection:req=>req.headers.authorization==='Bearer test-only-token'?undefined:401}],
    ['webServer',{register:r=>{route=r;return ()=>{route=null}}}],
  ])
  const ctx={get:key=>services.get(key)}
  const dispose=registerMcp(ctx,host,{})
  const server=http.createServer((req,res)=>route.handler(req,res))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{dispose();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
  const url='http://127.0.0.1:'+server.address().port
  const post=(body,alias='session-a',headers={})=>fetch(url+'/mcp/'+alias,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer test-only-token',...headers},body:typeof body==='string'?body:JSON.stringify(body)})
  return {host,calls,services,post,url,route}
}

test('stateless initialize negotiates version and provisioning can list tools',async t=>{
  const {post,route}=await fixture(t)
  assert.equal(route.path,'/mcp')
  const r=await post({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}},'session-pending')
  const body=await r.json();assert.equal(r.status,200);assert.equal(body.result.protocolVersion,'2025-03-26')
  assert.deepEqual(body.result.capabilities,{tools:{listChanged:false}})
  const listed=await (await post({jsonrpc:'2.0',id:2,method:'tools/list'},'session-pending')).json()
  assert.equal(listed.result.tools[0].name,'wechat_send_text');assert.equal(listed.result.tools[0].inputSchema.type,'object')
})

test('MCP waits for plugin readiness then invokes an action exactly once',{timeout:3000},async t=>{
 const {host,post,calls}=await fixture(t);host.pluginTransition=new PluginTransition();host.waitPluginReady=signal=>host.pluginTransition.wait(signal);
 const end=host.pluginTransition.begin();let entered;const waiting=new Promise(r=>entered=r),original=host.waitPluginReady;
 host.waitPluginReady=signal=>{entered();return original(signal)};
 const pending=post({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'wechat_send_text',arguments:{text:'one'}}});
 await waiting;assert.equal(calls.length,0);await end();assert.equal((await(await pending).json()).result.isError,false);assert.equal(calls.length,1);
});

test('calls route exclusively through active URL alias',async t=>{
  const {post,calls}=await fixture(t)
  const body=await (await post({jsonrpc:'2.0',id:'call',method:'tools/call',params:{name:'wechat_send_text',arguments:{text:'hello'}}})).json()
  assert.deepEqual(body.result,{content:[{type:'text',text:'sent'}],isError:false})
  assert.equal(calls[0].alias,'session-a')
  for(const alias of ['session-b','session-pending']){
    const result=await(await post({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'wechat_send_text',arguments:{text:'bad'}}},alias)).json()
    assert.equal(result.result.isError,true)
  }
  assert.equal(calls.length,1)
})

test('authentication and unknown sessions fail before listing private tools',async t=>{
  const {post,services}=await fixture(t)
  assert.equal((await post({jsonrpc:'2.0',id:1,method:'tools/list'},'session-a',{Authorization:'Bearer wrong'})).status,401)
  assert.equal((await post({jsonrpc:'2.0',id:1,method:'tools/list'},'absent')).status,404)
  services.delete('connection')
  assert.equal((await post({jsonrpc:'2.0',id:1,method:'tools/list'})).status,503)
})

test('batch, oversized bodies, bad JSON, unknown methods and tools are rejected',async t=>{
  const {post,calls}=await fixture(t)
  assert.equal((await post([{jsonrpc:'2.0',id:1,method:'ping'}])).status,400)
  assert.equal((await post('x'.repeat(65537))).status,413)
  assert.equal((await post('{')).status,400)
  const unknown=await(await post({jsonrpc:'2.0',id:3,method:'unknown'})).json();assert.equal(unknown.error.code,-32601)
  const tool=await(await post({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'unknown',arguments:{}}})).json();assert.equal(tool.error.code,-32602)
  assert.equal(calls.length,0)
})

test('notifications return 202, GET is unsupported, tool failures are sanitized',async t=>{
  const {post,url}=await fixture(t)
  assert.equal((await post({jsonrpc:'2.0',method:'notifications/initialized'})).status,202)
  assert.equal((await fetch(url+'/mcp/session-a',{headers:{Authorization:'Bearer test-only-token'}})).status,405)
  const body=await(await post({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'wechat_send_text',arguments:{fail:true}}})).json()
  assert.equal(body.result.isError,true);assert.ok(!JSON.stringify(body).includes('private-token'))
})
