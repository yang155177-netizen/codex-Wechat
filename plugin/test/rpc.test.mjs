import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { CodexRpc, childEnvironment } from '../host/rpc.mjs'

const PRELUDE = `const rl=require('node:readline').createInterface({input:process.stdin});
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
rl.on('line', async line=>{const r=JSON.parse(line);
if(r.method==='initialize'){send({id:r.id,result:{userAgent:'fake'}});return}
if(r.method==='initialized')return;
`
function fake(script, options={}) {
  let captured
  const rpc=new CodexRpc({executable:process.execPath,cwd:process.cwd(),...options,
    spawnImpl:(exe,args,opts)=>{captured={exe,args,opts};return spawn(process.execPath,['-e',PRELUDE+script+'\n});'],opts)}})
  return {rpc,captured:()=>captured}
}

test('handshake and out-of-order request correlation',async t=>{
  const {rpc,captured}=fake("if(r.method==='echo')setTimeout(()=>send({id:r.id,result:r.params}),r.params.delay)")
  t.after(()=>rpc.close()); await rpc.start()
  const result=await Promise.all([rpc.request('echo',{delay:30,n:1}),rpc.request('echo',{delay:0,n:2})])
  assert.equal(result[0].n,1); assert.equal(result[1].n,2)
  assert.equal(captured().opts.shell,false); assert.equal(captured().opts.windowsHide,true)
  assert.deepEqual(captured().args.slice(0,2),['app-server','--stdio'])
  assert.ok(captured().args.includes('approval_policy="on-request"'))
})

test('server callback does not block notifications and unknown requests get errors',async t=>{
  const {rpc}=fake(`if(r.method==='go'){
send({id:80,method:'question',params:{question:'hello'}});
send({method:'progress',params:{value:1}});
send({id:81,method:'unknown',params:{}});
send({id:r.id,result:{}})}
if(r.id===80 && r.result)send({method:'answered',params:r.result});
if(r.id===81 && r.error)send({method:'denied',params:r.error});`)
  t.after(()=>rpc.close()); let release; const held=new Promise(resolve=>{release=resolve})
  const seen=[]; rpc.onNotification(event=>seen.push(event.method))
  rpc.onRequest(async(method)=>{if(method!=='question')throw new Error('unsupported');await held;return {answer:'yes'}})
  await rpc.start(); await rpc.request('go',{})
  await new Promise(resolve=>setTimeout(resolve,30))
  assert.ok(seen.includes('progress')); assert.ok(seen.includes('denied')); assert.ok(!seen.includes('answered'))
  release(); await new Promise(resolve=>setTimeout(resolve,30)); assert.ok(seen.includes('answered'))
})

test('unregistered server request is rejected without automatic approval',async t=>{
  const {rpc}=fake("if(r.method==='go'){send({id:8,method:'item/commandExecution/requestApproval',params:{}});global.saved=r.id}if(r.id===8)send({id:global.saved,result:r})")
  t.after(()=>rpc.close()); await rpc.start(); const reply=await rpc.request('go',{})
  assert.equal(reply.error.code,-32601); assert.equal(reply.result,undefined)
})

test('timeout and abort settle pending without replay',async t=>{
  const {rpc}=fake(''); t.after(()=>rpc.close()); await rpc.start()
  await assert.rejects(rpc.request('wait',{}, {timeoutMs:20}),/timed out/i)
  const controller=new AbortController(); const pending=rpc.request('wait',{}, {signal:controller.signal})
  controller.abort(); await assert.rejects(pending,/abort/i)
})

test('EOF rejects outstanding requests',async t=>{
  const {rpc}=fake("if(r.method==='exit')process.exit(0)");t.after(()=>rpc.close());await rpc.start()
  await assert.rejects(rpc.request('exit',{}),/closed|exit/i)
})

test('oversized unterminated line terminates connection',async t=>{
  const {rpc}=fake("if(r.method==='huge')process.stdout.write('x'.repeat(2*1024*1024+1))")
  t.after(()=>rpc.close());await rpc.start();await assert.rejects(rpc.request('huge',{}),/line|limit/i)
})

test('malformed JSON terminates connection',async t=>{
  const {rpc}=fake("if(r.method==='bad')process.stdout.write('invalid\\n')")
  t.after(()=>rpc.close());await rpc.start();await assert.rejects(rpc.request('bad',{}),/JSON|protocol/i)
})

test('child environment excludes bridge credentials',async t=>{
  process.env.DSH_WECHAT_BOT_TOKEN='do-not-inherit'; process.env.STEERWX_SECRET='do-not-inherit'
  t.after(()=>{delete process.env.DSH_WECHAT_BOT_TOKEN;delete process.env.STEERWX_SECRET})
  const {rpc,captured}=fake('');t.after(()=>rpc.close());await rpc.start()
  assert.equal(captured().opts.env.DSH_WECHAT_BOT_TOKEN,undefined)
  assert.equal(captured().opts.env.STEERWX_SECRET,undefined)
})

test('late replies after timeout are discarded and connection remains usable',async t=>{
  const {rpc}=fake("if(r.method==='slow')setTimeout(()=>send({id:r.id,result:{late:true}}),40);if(r.method==='echo')send({id:r.id,result:r.params})")
  t.after(()=>rpc.close());await rpc.start()
  await assert.rejects(rpc.request('slow',{}, {timeoutMs:10}),/timed out/)
  await new Promise(resolve=>setTimeout(resolve,70))
  assert.deepEqual(await rpc.request('echo',{alive:true}),{alive:true})
})

test('pending requests are bounded and close rejects every outstanding request',async t=>{
  const {rpc}=fake('');t.after(()=>rpc.close());await rpc.start()
  const pending=Array.from({length:256},()=>rpc.request('hold',{}).catch(error=>error))
  await assert.rejects(rpc.request('overflow',{}),/pending request limit/)
  await rpc.close()
  assert.ok((await Promise.all(pending)).every(error=>error instanceof Error))
})

test('signed server ids are answered and closed connections cannot restart',async t=>{
  const {rpc}=fake("if(r.method==='go'){global.saved=r.id;send({id:-1,method:'unknown',params:{}})}if(r.id===-1)send({id:global.saved,result:r})")
  t.after(()=>rpc.close());await rpc.start()
  assert.equal((await rpc.request('go',{})).id,-1)
  await rpc.close();await assert.rejects(rpc.start(),/closed/i)
})

test('unexpected exit notifies failure observers once and supports disposal',async t=>{
  const {rpc}=fake("if(r.method==='exit')process.exit(7)");t.after(()=>rpc.close())
  const failures=[];const closures=[];let removed=0
  rpc.onFailure(error=>failures.push(error));rpc.onClose(error=>closures.push(error))
  const dispose=rpc.onFailure(()=>{removed++});dispose()
  await rpc.start();await assert.rejects(rpc.request('exit',{}))
  await rpc.close()
  assert.equal(failures.length,1);assert.equal(closures.length,1);assert.equal(removed,0)
  assert.ok(failures[0] instanceof Error);assert.equal(failures[0],closures[0])
})

test('deliberate close does not report an unexpected failure',async t=>{
  const {rpc}=fake('');t.after(()=>rpc.close());let count=0
  rpc.onFailure(()=>count++);rpc.onClose(()=>count++)
  await rpc.start();await rpc.close();assert.equal(count,0)
})

test('child strips Codex runtime identity and selects only explicit Codex home',()=>{
  const values={CODEX_THREAD_ID:'parent-thread',CODEX_INTERNAL_ORIGINATOR_OVERRIDE:'desktop',
    CODEX_SANDBOX_NETWORK_DISABLED:'1',CODEX_HOME:'parent-home',CODEX_API_KEY:'runtime-token',OPENAI_API_KEY:'native-api-key'}
  const original=new Map(Object.keys(values).map(key=>[key,process.env[key]]))
  try {
    Object.assign(process.env,values)
    const env=childEnvironment(process.cwd())
    for(const key of Object.keys(values).filter(key=>key.startsWith('CODEX_')&&key!=='CODEX_HOME'))assert.equal(env[key],undefined)
    assert.equal(env.CODEX_HOME,process.cwd());assert.equal(env.OPENAI_API_KEY,'native-api-key')
    assert.equal(childEnvironment().CODEX_HOME,undefined)
  } finally {
    for(const [key,value] of original){if(value===undefined)delete process.env[key];else process.env[key]=value}
  }
})

test('HTTP fallback is explicit and does not pretend to override built-in provider',async t=>{
  const defaultRpc=fake('');t.after(()=>defaultRpc.rpc.close());await defaultRpc.rpc.start()
  assert.ok(!defaultRpc.captured().args.some(arg=>arg.startsWith('model_provider=')))
  const httpRpc=fake('',{httpOnly:true});t.after(()=>httpRpc.rpc.close());await httpRpc.rpc.start()
  assert.ok(httpRpc.captured().args.includes('model_provider="wechat_http"'))
  assert.ok(httpRpc.captured().args.includes('model_providers.wechat_http.supports_websockets=false'))
  assert.ok(!httpRpc.captured().args.some(arg=>arg.startsWith('model_providers.openai.')))
})

test('async notification failure is contained and reported once',async t=>{
  const {rpc}=fake("if(r.method==='go')send({method:'progress',params:{}})");t.after(()=>rpc.close())
  let failures=0;rpc.onFailure(()=>failures++)
  rpc.onNotification(async()=>{throw Error('private callback details')})
  await rpc.start()
  await assert.rejects(rpc.request('go',{}, {timeoutMs:200}),/notification handler failed/)
  assert.equal(failures,1)
})

test('writer conflicts are classified without exposing native diagnostics',async t=>{
  const {rpc}=fake("send({id:r.id,error:{code:-32600,message:r.params.msg}})")
  t.after(()=>rpc.close());await rpc.start()
  for (const [msg,locked] of [['thread fixture-42 already has an active writer',true],['private failure fixture-42',false]]) {
    await assert.rejects(rpc.request('example',{msg}),error=>{
      assert.equal(error.code,-32600)
      assert.equal(error.reason==='ACTIVE_WRITER',locked)
      assert.doesNotMatch(error.message+JSON.stringify(error),/fixture-42|private failure/)
      return true
    })
  }
})

test('RPC rejections give a safe action and numeric code for the failed stage',async t=>{
  const {rpc}=fake("send({id:r.id,error:{code:-32602,message:'private native failure fixture-99'}})")
  t.after(()=>rpc.close());await rpc.start()
  for(const [method,label] of [['thread/read','读取聊天'],['thread/start','创建聊天'],['thread/resume','恢复聊天'],['bridge/subscribe','订阅聊天']]){
    await assert.rejects(rpc.request(method,{}),error=>{
      assert.ok(error.message.includes(label))
      assert.ok(error.message.includes('-32602'))
      assert.doesNotMatch(error.message,/fixture-99|private|RPC/)
      return true
    })
  }
})
